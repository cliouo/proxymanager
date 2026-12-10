import { backendProfiles, bindBackendTarget } from "@/lib/backend";
import type {
  Request,
  Response,
  SpeedtestForDomain,
  SpeedtestEntry,
} from "@/lib/messages";
import {
  BackendError,
  backendAnchors,
  backendCreateRule,
  backendCreateRulesBatch,
  backendDeleteRule,
  backendHealth,
  backendListRulesByAnchor,
  backendPolicies,
} from "@/lib/backend";
import { clashDelay, clashPing, clashReload } from "@/lib/clash";
import { DomainTracker, runWithConcurrency } from "@/lib/domain-tracker";
import {
  getSettings,
  SETTINGS_STORAGE_KEY,
  type Settings,
} from "@/lib/settings";
import {
  cleanupOrphanUserAgentRuleOnStartup,
  refreshSubscriptionLocally,
  registerSubscriptionRefreshLifecycleCleanup,
  SubscriptionRefreshPhaseError,
} from "@/lib/subscription-refresh";
import {
  ACTIVATION_TTL_MS,
  BridgeSafeError,
  assertBridgeSenderOrigin,
  projectBridgeResult,
  type BridgeSafeErrorCode,
  type BridgeSender,
} from "@/lib/subscription-bridge";

const SPEEDTEST_TARGET_CONCURRENCY = 5;
const SUBSCRIPTION_BRIDGE_SCRIPT_ID = "proxymanager-subscription-bridge";

interface RefreshActivation {
  subscriptionId: string;
  pageOrigin: string;
  tabId: number;
  expiresAt: number;
}

const refreshActivations = new Map<string, RefreshActivation>();

function removeTabActivations(tabId: number): void {
  for (const [token, activation] of refreshActivations) {
    if (activation.tabId === tabId) refreshActivations.delete(token);
  }
}

function issueRefreshActivation(
  subscriptionId: string,
  pageOrigin: string,
  tabId: number,
): string {
  removeTabActivations(tabId);
  const token = crypto.randomUUID();
  refreshActivations.set(token, {
    subscriptionId,
    pageOrigin,
    tabId,
    expiresAt: Date.now() + ACTIVATION_TTL_MS,
  });
  return token;
}

function consumeRefreshActivation(
  token: string,
  subscriptionId: string,
  pageOrigin: string,
  tabId: number,
): boolean {
  const activation = refreshActivations.get(token);
  refreshActivations.delete(token);
  return Boolean(
    activation &&
    activation.subscriptionId === subscriptionId &&
    activation.pageOrigin === pageOrigin &&
    activation.tabId === tabId &&
    Date.now() <= activation.expiresAt,
  );
}

function isBridgeRequest(req: Request): boolean {
  return (
    req.type === "subscriptionBridgeStatus" ||
    req.type === "issueSubscriptionRefreshActivation" ||
    req.type === "refreshSubscriptionLocally"
  );
}

function safeBridgeError(error: unknown): BridgeSafeErrorCode {
  if (error instanceof SubscriptionRefreshPhaseError) {
    return error.phase === "definite-pre-upload"
      ? "fetch-failed"
      : "upload-failed";
  }
  if (error instanceof BridgeSafeError) return error.code;
  if (error instanceof BackendError && error.status === 412)
    return "concurrent-update";
  return "outcome-ambiguous";
}

/**
 * Dynamically register the subscription-bridge content script ONLY for the
 * configured backend origin (eliminating static `<all_urls>` document_start
 * injection across every webpage).
 */
async function syncSubscriptionBridgeRegistration(): Promise<void> {
  const scripting = browser.scripting;
  if (!scripting?.registerContentScripts || !scripting?.unregisterContentScripts) {
    return;
  }
  try {
    await scripting
      .unregisterContentScripts({ ids: [SUBSCRIPTION_BRIDGE_SCRIPT_ID] })
      .catch(() => undefined);
    const settings = await getSettings();
    if (!settings.backendUrl || !settings.adminKey) return;
    const origin = new URL(settings.backendUrl).origin;
    await scripting.registerContentScripts([
      {
        id: SUBSCRIPTION_BRIDGE_SCRIPT_ID,
        js: ["content-scripts/subscription-bridge.js"],
        matches: [`${origin}/*`],
        runAt: "document_start",
        persistAcrossSessions: true,
      },
    ]);
  } catch {
    // Non-fatal if scripting registration is unavailable or backendUrl invalid.
  }
}

const domainTracker = new DomainTracker({
  storage: browser.storage?.session ?? null,
});

export default defineBackground(() => {
  // Hydrate persisted tab domains & clean any orphaned DNR session rule from
  // a prior crashed SW instance.
  void domainTracker.hydrate();
  void cleanupOrphanUserAgentRuleOnStartup();
  void syncSubscriptionBridgeRegistration();

  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      domainTracker.recordRequest(details.tabId, details.url);
      return undefined;
    },
    { urls: ["<all_urls>"] },
    [],
  );

  browser.webNavigation?.onCommitted?.addListener?.((details) => {
    if (details.frameId === 0) domainTracker.clearTab(details.tabId);
  });

  browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === "loading" && changeInfo.url) {
      domainTracker.clearTab(tabId);
    }
  });

  browser.tabs.onRemoved.addListener((tabId: number) => {
    domainTracker.clearTab(tabId);
    removeTabActivations(tabId);
  });

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && SETTINGS_STORAGE_KEY in changes) {
      void syncSubscriptionBridgeRegistration();
    }
  });

  registerSubscriptionRefreshLifecycleCleanup(
    (listener) =>
      browser.runtime.onStartup.addListener(() => {
        listener();
        void syncSubscriptionBridgeRegistration();
      }),
    (listener) =>
      browser.runtime.onInstalled.addListener(() => {
        listener();
        void syncSubscriptionBridgeRegistration();
      }),
    () => refreshActivations.clear(),
  );

  browser.runtime.onMessage.addListener(
    async (message: unknown, sender): Promise<Response> => {
      const request = message as Request;
      try {
        const data = await handle(request, sender);
        return { ok: true, data };
      } catch (error) {
        return {
          ok: false,
          error: isBridgeRequest(request)
            ? safeBridgeError(error)
            : error instanceof Error
              ? error.message
              : String(error),
        };
      }
    },
  );
});

async function resolveSettings(override?: Settings): Promise<Settings> {
  return override ?? (await getSettings());
}

async function handle(req: Request, sender?: BridgeSender): Promise<unknown> {
  switch (req.type) {
    case "listDomains":
      return domainTracker.listDomains(req.tabId);
    case "listUrlsForDomain":
      return domainTracker.listUrlsForDomain(req.tabId, req.domain);
    case "clearDomains": {
      domainTracker.clearTab(req.tabId);
      await domainTracker.flush();
      return null;
    }
    case "getProfiles":
      return backendProfiles(await resolveSettings(req.settings));
    case "getPolicies": {
      const settings = bindBackendTarget(
        await resolveSettings(req.settings),
        req.target,
      );
      return backendPolicies(settings);
    }
    case "getAnchors": {
      const settings = bindBackendTarget(
        await resolveSettings(req.settings),
        req.target,
      );
      return backendAnchors(settings);
    }
    case "speedtestBatch": {
      const settings = await getSettings();
      return runWithConcurrency(
        req.targets,
        SPEEDTEST_TARGET_CONCURRENCY,
        (target) => runOneSpeedtest(settings, target.label, target.url, req.groups),
      );
    }
    case "createRule": {
      const settings = bindBackendTarget(await getSettings(), req.target);
      return backendCreateRule(settings, {
        anchor: req.anchor,
        type: req.ruleType,
        value: req.value,
        policy: req.policy,
        source: "speedtest",
        note: req.note,
      });
    }
    case "reloadClash": {
      const settings = await getSettings();
      await clashReload(settings);
      return null;
    }
    case "pingBackend":
      return backendHealth(await resolveSettings(req.settings));
    case "pingClash":
      return clashPing(await resolveSettings(req.settings));
    case "subscriptionBridgeStatus": {
      const settings = await getSettings();
      if (!settings.backendUrl || !settings.adminKey || !sender) {
        throw new BridgeSafeError("origin-mismatch");
      }
      assertBridgeSenderOrigin(
        settings,
        req.pageOrigin,
        sender,
        browser.runtime.id,
      );
      return { ready: true };
    }
    case "issueSubscriptionRefreshActivation": {
      const settings = await getSettings();
      if (!settings.backendUrl || !settings.adminKey) {
        throw new BridgeSafeError("extension-not-configured");
      }
      if (
        !sender ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          req.subscriptionId,
        )
      ) {
        throw new BridgeSafeError("invalid-request");
      }
      assertBridgeSenderOrigin(
        settings,
        req.pageOrigin,
        sender,
        browser.runtime.id,
      );
      const tabId = sender.tab?.id;
      if (!Number.isInteger(tabId))
        throw new BridgeSafeError("origin-mismatch");
      return {
        activation: issueRefreshActivation(
          req.subscriptionId,
          req.pageOrigin,
          tabId as number,
        ),
      };
    }
    case "refreshSubscriptionLocally": {
      const settings = await getSettings();
      if (!settings.backendUrl || !settings.adminKey) {
        throw new BridgeSafeError("extension-not-configured");
      }
      if (
        !sender ||
        typeof req.activation !== "string" ||
        req.activation.length > 128
      ) {
        throw new BridgeSafeError("invalid-request");
      }
      assertBridgeSenderOrigin(
        settings,
        req.pageOrigin,
        sender,
        browser.runtime.id,
      );
      const tabId = sender.tab?.id;
      if (
        !Number.isInteger(tabId) ||
        !consumeRefreshActivation(
          req.activation,
          req.subscriptionId,
          req.pageOrigin,
          tabId as number,
        )
      ) {
        throw new BridgeSafeError("activation-required");
      }
      return projectBridgeResult(
        "refresh",
        await refreshSubscriptionLocally(settings, req.subscriptionId),
      );
    }
    case "listRulesByAnchor": {
      const settings = bindBackendTarget(await getSettings(), req.target);
      return backendListRulesByAnchor(settings, req.anchor);
    }
    case "deleteRule": {
      const settings = bindBackendTarget(await getSettings(), req.target);
      await backendDeleteRule(settings, req.ruleId);
      return null;
    }
    case "createRulesBatch": {
      const settings = bindBackendTarget(await getSettings(), req.target);
      return backendCreateRulesBatch(
        settings,
        req.rules.map((rule) => ({
          anchor: rule.anchor,
          type: rule.ruleType,
          value: rule.value,
          policy: rule.policy,
          source: "speedtest",
          note: rule.note,
        })),
      );
    }
  }
}

async function runOneSpeedtest(
  settings: Settings,
  label: string,
  probedUrl: string,
  groups: string[],
): Promise<SpeedtestForDomain> {
  const entries: SpeedtestEntry[] = await Promise.all(
    groups.map(async (group) => {
      try {
        const delayMs = await clashDelay(
          settings,
          group,
          probedUrl,
          settings.speedtestTimeoutMs,
        );
        return { group, delayMs };
      } catch (err) {
        return {
          group,
          delayMs: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );

  const reachable = entries.filter((e) => e.delayMs !== null && e.delayMs > 0);
  reachable.sort((a, b) => (a.delayMs ?? 0) - (b.delayMs ?? 0));
  return { domain: label, probedUrl, entries, best: reachable[0] };
}

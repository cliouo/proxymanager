import { browser } from 'wxt/browser';
import { isUuid, isValidUrl } from './validation';

export interface Settings {
  /** ProxyManager backend origin, e.g. https://proxymanager.vercel.app */
  backendUrl: string;
  profileId: string;
  profileName: string;
  /** ADMIN_KEY bearer token */
  adminKey: string;
  /** Clash External Controller URL, e.g. http://localhost:9090 */
  clashUrl: string;
  /** Clash controller secret (Authorization: Bearer …) — optional */
  clashSecret: string;
  /** proxy-group names to compare during speedtest */
  candidateGroups: string[];
  /** default anchor for written rules */
  defaultAnchor: string;
  /** default rule type for write */
  defaultRuleType: 'DOMAIN' | 'DOMAIN-SUFFIX';
  /** Per-probe timeout in ms — applied to each (domain × group) delay test */
  speedtestTimeoutMs: number;
  /**
   * After a successful rule write, automatically PUT /configs?force=true so
   * the new rule takes effect without a separate user action. Reload failures
   * are surfaced but don't mark the write itself as failed.
   */
  autoReloadClash: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  backendUrl: '',
  profileId: '',
  profileName: '',
  adminKey: '',
  clashUrl: 'http://localhost:9090',
  clashSecret: '',
  candidateGroups: [],
  defaultAnchor: 'manual',
  defaultRuleType: 'DOMAIN-SUFFIX',
  speedtestTimeoutMs: 5000,
  autoReloadClash: true,
};

export function parseSettings(raw: unknown): Settings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = { ...DEFAULT_SETTINGS, ...(raw as Record<string, unknown>) };

  const backendUrl = candidate.backendUrl;
  if (typeof backendUrl !== 'string' || (backendUrl !== '' && !isValidUrl(backendUrl))) {
    return null;
  }
  const profileId = candidate.profileId;
  if (typeof profileId !== 'string' || (profileId !== '' && !isUuid(profileId))) {
    return null;
  }
  if (typeof candidate.profileName !== 'string') return null;
  if (typeof candidate.adminKey !== 'string') return null;

  const clashUrl = candidate.clashUrl;
  if (typeof clashUrl !== 'string' || (clashUrl !== '' && !isValidUrl(clashUrl))) {
    return null;
  }
  if (typeof candidate.clashSecret !== 'string') return null;
  if (
    !Array.isArray(candidate.candidateGroups) ||
    !candidate.candidateGroups.every((item) => typeof item === 'string')
  ) {
    return null;
  }
  if (typeof candidate.defaultAnchor !== 'string') return null;
  if (candidate.defaultRuleType !== 'DOMAIN' && candidate.defaultRuleType !== 'DOMAIN-SUFFIX') {
    return null;
  }
  if (
    typeof candidate.speedtestTimeoutMs !== 'number' ||
    !Number.isInteger(candidate.speedtestTimeoutMs) ||
    candidate.speedtestTimeoutMs <= 0
  ) {
    return null;
  }
  if (typeof candidate.autoReloadClash !== 'boolean') return null;

  return {
    backendUrl,
    profileId,
    profileName: candidate.profileName,
    adminKey: candidate.adminKey,
    clashUrl,
    clashSecret: candidate.clashSecret,
    candidateGroups: [...candidate.candidateGroups],
    defaultAnchor: candidate.defaultAnchor,
    defaultRuleType: candidate.defaultRuleType,
    speedtestTimeoutMs: candidate.speedtestTimeoutMs,
    autoReloadClash: candidate.autoReloadClash,
  };
}

export function settingsEqual(a: Settings, b: Settings): boolean {
  return (
    a.backendUrl === b.backendUrl &&
    a.profileId === b.profileId &&
    a.profileName === b.profileName &&
    a.adminKey === b.adminKey &&
    a.clashUrl === b.clashUrl &&
    a.clashSecret === b.clashSecret &&
    a.defaultAnchor === b.defaultAnchor &&
    a.defaultRuleType === b.defaultRuleType &&
    a.speedtestTimeoutMs === b.speedtestTimeoutMs &&
    a.autoReloadClash === b.autoReloadClash &&
    a.candidateGroups.length === b.candidateGroups.length &&
    a.candidateGroups.every((group, idx) => group === b.candidateGroups[idx])
  );
}

export const SETTINGS_STORAGE_KEY = 'proxymanager.settings';

export async function getSettings(): Promise<Settings> {
  const result = await browser.storage.local.get(SETTINGS_STORAGE_KEY);
  const raw = result[SETTINGS_STORAGE_KEY];
  if (!raw) return DEFAULT_SETTINGS;
  return parseSettings(raw) ?? DEFAULT_SETTINGS;
}

export async function saveSettings(settings: Settings): Promise<void> {
  await browser.storage.local.set({ [SETTINGS_STORAGE_KEY]: settings });
}

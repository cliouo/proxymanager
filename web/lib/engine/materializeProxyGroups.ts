import { parse, stringify } from 'yaml';
import { validateFinalRenderedConfig } from '@/lib/engine/resolve';
import { ProblemDetailsError } from '@/lib/http/problem';
import { adapterTypeName, resolveGroupMembers } from '@/lib/proxies/groupMembers';

type YamlMap = Record<string, unknown>;

function isYamlMap(value: unknown): value is YamlMap {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringMembers(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/**
 * Expands Mihomo's dynamic `include-all-proxies` groups into explicit members.
 *
 * Some clients, including Shadowrocket, retain the group type but do not
 * populate its members.  This is a delivery-only transformation: the stored
 * profile keeps its dynamic filters and each download is matched against the
 * current injected proxy list. Managed groups already arrive expanded by the
 * render engine; this stays as an idempotent layer for what remains dynamic.
 */
export function materializeDynamicProxyGroups(content: string): string {
  const groupNames: string[] = [];
  try {
    const document = parse(content);
    if (
      !isYamlMap(document) ||
      (document.proxies !== undefined && !Array.isArray(document.proxies)) ||
      !Array.isArray(document['proxy-groups'])
    ) {
      validateFinalRenderedConfig(content);
      return content;
    }

    const proxies = (document.proxies ?? []) as unknown[];
    const nodeNames = proxies.flatMap((proxy) =>
      isYamlMap(proxy) && typeof proxy.name === 'string' ? [proxy.name] : [],
    );
    const memberTypes = new Map<string, string>();
    for (const member of [...proxies, ...document['proxy-groups']]) {
      if (isYamlMap(member) && typeof member.name === 'string' && typeof member.type === 'string') {
        memberTypes.set(member.name, adapterTypeName(member.type));
      }
    }
    let changed = false;
    const hasProviders =
      isYamlMap(document['proxy-providers']) && Object.keys(document['proxy-providers']).length > 0;

    for (const group of document['proxy-groups']) {
      if (!isYamlMap(group)) continue;
      if (group['include-all-proxies'] !== true && group['include-all'] !== true) continue;
      groupNames.push(typeof group.name === 'string' ? group.name : '(unnamed)');
      if (
        stringMembers(group.use).length > 0 ||
        (hasProviders && (group['include-all'] === true || group['include-all-providers'] === true))
      )
        continue;

      const optionalString = (field: string) =>
        typeof group[field] === 'string' ? (group[field] as string) : undefined;
      const { members, emptied } = resolveGroupMembers({
        group: {
          proxies: stringMembers(group.proxies),
          filter: optionalString('filter'),
          'exclude-filter': optionalString('exclude-filter'),
          'exclude-type': optionalString('exclude-type'),
          'empty-fallback': optionalString('empty-fallback'),
        },
        source: 'auto',
        nodeNames,
        adapterTypes: memberTypes,
      });
      // Left dynamic, the final validator rejects the missing empty-fallback.
      if (emptied && optionalString('empty-fallback') === undefined) continue;
      group.proxies = members;
      delete group['include-all-proxies'];
      delete group['include-all'];
      delete group['empty-fallback'];
      delete group.filter;
      delete group['exclude-filter'];
      delete group['exclude-type'];
      changed = true;
    }

    const output = changed ? stringify(document) : content;
    validateFinalRenderedConfig(output);
    return output;
  } catch {
    throw ProblemDetailsError.unprocessable(
      `无法展开策略组 ${groupNames.join('、') || '(unnamed)'}：展开后的配置未通过最终校验。`,
    );
  }
}

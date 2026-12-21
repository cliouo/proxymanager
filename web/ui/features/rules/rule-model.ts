import type { Rule, RuleType } from '@/ui/data/types';

/* ─── rule type metadata ─────────────────────────────────────────────── */

export interface RuleTypeMeta {
  label: string;
  hint: string;
  placeholder: string;
  family: 'domain' | 'ip' | 'set' | 'geo' | 'port' | 'process' | 'logic' | 'other' | 'match';
  options?: boolean;
}

export const RULE_TYPES: Record<RuleType, RuleTypeMeta> = {
  'DOMAIN-SUFFIX': { label: '域名后缀', hint: '匹配这个域名和它的所有子域名', placeholder: 'google.com', family: 'domain' },
  DOMAIN: { label: '完整域名', hint: '只匹配这一个域名，不含子域名', placeholder: 'www.google.com', family: 'domain' },
  'DOMAIN-KEYWORD': { label: '域名关键字', hint: '域名里包含这段文字就匹配', placeholder: 'google', family: 'domain' },
  'DOMAIN-REGEX': { label: '域名正则', hint: '用正则表达式匹配域名（不区分大小写）', placeholder: '^.*\\.example\\.com$', family: 'domain' },
  'RULE-SET': { label: '规则集', hint: '引用规则集里的一整批规则', placeholder: '选择规则集', family: 'set', options: true },
  GEOSITE: { label: '站点分类', hint: 'GeoSite 数据库里的站点分类，如 cn、google', placeholder: 'cn', family: 'geo' },
  GEOIP: { label: 'IP 归属地', hint: '目标 IP 所在国家或地区代码，如 CN', placeholder: 'CN', family: 'geo', options: true },
  'IP-CIDR': { label: 'IPv4 段', hint: '目标 IP 落在这个网段内', placeholder: '192.168.0.0/16', family: 'ip', options: true },
  'IP-CIDR6': { label: 'IPv6 段', hint: '目标 IPv6 落在这个网段内', placeholder: '2001:db8::/32', family: 'ip', options: true },
  'IP-ASN': { label: 'ASN', hint: '目标 IP 所属的自治系统编号', placeholder: '13335', family: 'ip', options: true },
  'SRC-IP-CIDR': { label: '来源 IP 段', hint: '发起连接的设备 IP 在这个网段内', placeholder: '192.168.1.0/24', family: 'ip' },
  'DST-PORT': { label: '目标端口', hint: '目标端口，可用 80/443 或 1000-2000', placeholder: '443', family: 'port' },
  'SRC-PORT': { label: '来源端口', hint: '来源端口', placeholder: '7890', family: 'port' },
  'PROCESS-NAME': { label: '进程名', hint: '发起连接的程序名（桌面端）', placeholder: 'Telegram', family: 'process' },
  'PROCESS-PATH': { label: '进程路径', hint: '发起连接的程序完整路径', placeholder: '/Applications/Telegram.app/…', family: 'process' },
  NETWORK: { label: '网络协议', hint: 'TCP 或 UDP', placeholder: 'UDP', family: 'other' },
  AND: {
    label: '逻辑与',
    hint: '括号内的所有子条件同时命中，如 ((NETWORK,UDP),(DST-PORT,3478))',
    placeholder: '((NETWORK,UDP),(DST-PORT,3478))',
    family: 'logic',
  },
  OR: {
    label: '逻辑或',
    hint: '括号内的任意子条件命中即可，如 ((DST-PORT,80),(DST-PORT,443))',
    placeholder: '((DST-PORT,80),(DST-PORT,443))',
    family: 'logic',
  },
  NOT: {
    label: '逻辑非',
    hint: '单个子条件不命中时匹配，如 ((DOMAIN-SUFFIX,cn))',
    placeholder: '((DOMAIN-SUFFIX,cn))',
    family: 'logic',
  },
  MATCH: { label: '兜底', hint: '前面都没命中时的去向，必须是最后一条', placeholder: '', family: 'match' },
};

export const RULE_TYPE_ORDER = Object.keys(RULE_TYPES) as RuleType[];

/* ─── smart input → rule type ────────────────────────────────────────── */

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{2,63}$/i;
const LOGIC_TYPES = new Set<string>(['AND', 'OR', 'NOT']);
const VALID_RULE_OPTIONS = new Set(['no-resolve', 'src']);
const YAML_HEADER_RE = /^(?:rules|payload)\s*:\s*$/i;
const MAX_LOGIC_EVAL_DEPTH = 16;

export interface Detected {
  type: RuleType;
  value: string;
  policy?: string;
  options?: string[];
  note?: string;
}

/** Split pasted text into candidate rule lines, skipping blank lines, comments, and `rules:` / `payload:` headers. */
export function extractPastedRuleLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && !YAML_HEADER_RE.test(line));
}

function stripYamlListPrefix(raw: string): string {
  let value = raw.trim();
  if (/^-\s+/.test(value)) value = value.replace(/^-\s+/, '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

function parseLogicPayloadAndPolicy(rest: string): { value: string; policy?: string } {
  let depth = 0;
  let balancedClose = -1;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i];
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return { value: rest };
      if (depth === 0) balancedClose = i;
    }
  }
  if (depth === 0 && balancedClose >= 0 && balancedClose < rest.length - 1) {
    const trailing = rest.slice(balancedClose + 1).trim();
    if (trailing.startsWith(',')) {
      const candidatePolicy = trailing.slice(1).trim();
      if (candidatePolicy && !candidatePolicy.includes(',')) {
        return {
          value: rest.slice(0, balancedClose + 1).trim(),
          policy: candidatePolicy,
        };
      }
    }
  }
  return { value: rest };
}

function parseExplicitRuleLine(value: string): Detected | null {
  const firstComma = value.indexOf(',');
  if (firstComma <= 0) return null;
  const head = value.slice(0, firstComma).trim().toUpperCase();
  if (!(RULE_TYPE_ORDER as string[]).includes(head)) return null;

  const type = head as RuleType;
  const rest = value.slice(firstComma + 1).trim();
  if (type === 'MATCH') {
    const policy = rest.split(',')[0]?.trim();
    return { type: 'MATCH', value: '', ...(policy ? { policy } : {}) };
  }
  if (!rest) return null;

  if (LOGIC_TYPES.has(type)) {
    const { value: payload, policy } = parseLogicPayloadAndPolicy(rest);
    if (!payload) return null;
    return { type, value: payload, ...(policy ? { policy } : {}) };
  }

  if (type === 'DOMAIN-REGEX') {
    const parts = rest.split(',');
    const last = parts[parts.length - 1]?.trim() ?? '';
    if (parts.length >= 2 && last !== '' && !/[\\^$*+?()[\]{}|]/.test(last)) {
      const payload = parts.slice(0, -1).join(',').trim();
      if (payload) return { type, value: payload, policy: last };
    }
    return { type, value: rest };
  }

  const parts = rest.split(',').map((p) => p.trim());
  const payload = parts[0] ?? '';
  if (!payload) return null;

  const tail = parts.slice(1).filter(Boolean);
  const supportsOptions = Boolean(RULE_TYPES[type].options);
  if (supportsOptions && tail.length > 0 && tail.every((t) => VALID_RULE_OPTIONS.has(t.toLowerCase()))) {
    const options = [...new Set(tail.map((t) => t.toLowerCase()))];
    return { type, value: payload, options };
  }

  const policy = tail[0];
  const options = supportsOptions
    ? [...new Set(tail.slice(1).map((t) => t.toLowerCase()).filter((t) => VALID_RULE_OPTIONS.has(t)))]
    : [];
  return {
    type,
    value: payload,
    ...(policy ? { policy } : {}),
    ...(options.length > 0 ? { options } : {}),
  };
}

/** Guess the rule type for a pasted value (domain, URL, IP, CIDR, port, geosite:xx, or full YAML/Mihomo rule line). */
export function detectRule(raw: string): Detected | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#') || YAML_HEADER_RE.test(trimmed)) return null;

  let value = stripYamlListPrefix(trimmed).replace(/[,，]+$/, '').trim();
  if (!value) return null;

  const explicit = parseExplicitRuleLine(value);
  if (explicit) return explicit;

  const lower = value.toLowerCase();
  if (lower.startsWith('geosite:')) return { type: 'GEOSITE', value: value.slice(8) };
  if (lower.startsWith('geoip:')) return { type: 'GEOIP', value: value.slice(6).toUpperCase() };
  if (/^https?:\/\//i.test(value)) {
    try {
      const host = new URL(value).hostname.replace(/^www\./, '');
      return { type: 'DOMAIN-SUFFIX', value: host, note: '已从网址提取域名' };
    } catch {
      /* fall through */
    }
  }
  if (value.includes('/')) {
    const [ip, bits] = value.split('/');
    if (IPV4.test(ip) && /^\d{1,2}$/.test(bits) && Number(bits) <= 32) return { type: 'IP-CIDR', value };
    if (ip.includes(':') && /^\d{1,3}$/.test(bits) && Number(bits) <= 128) return { type: 'IP-CIDR6', value };
  }
  if (IPV4.test(value)) return { type: 'IP-CIDR', value: `${value}/32`, note: '单个 IP 按 /32 处理' };
  if (/^[0-9a-f:]+$/i.test(value) && value.includes(':') && value.split(':').length > 2) {
    return { type: 'IP-CIDR6', value: `${value}/128`, note: '单个 IP 按 /128 处理' };
  }
  if (/^:?\d{1,5}(?:[-/]\d{1,5})*$/.test(value)) return { type: 'DST-PORT', value: value.replace(/^:/, '') };
  if (/^(?:\*|\+)\./.test(value)) {
    value = value.slice(2);
    return { type: 'DOMAIN-SUFFIX', value };
  }
  if (DOMAIN_RE.test(value)) return { type: 'DOMAIN-SUFFIX', value: value.replace(/^www\./i, '') };
  if (/^[a-z0-9_-]+$/i.test(value)) return { type: 'DOMAIN-KEYWORD', value };
  if (/\.exe$/i.test(value)) return { type: 'PROCESS-NAME', value };
  return { type: 'DOMAIN-KEYWORD', value };
}

/* ─── ordering ───────────────────────────────────────────────────────── */

export const isActiveMatch = (rule: Pick<Rule, 'type' | 'enabled'>) => rule.type === 'MATCH' && rule.enabled !== false;

export function sortWithinAnchor(rules: Rule[]): Rule[] {
  return [...rules].sort((a, b) => {
    const ta = isActiveMatch(a);
    const tb = isActiveMatch(b);
    if (ta !== tb) return ta ? 1 : -1;
    return a.rank - b.rank || a.id.localeCompare(b.id);
  });
}

export interface AnchorSection {
  anchor: string;
  known: boolean;
  rules: Rule[];
}

/** Rules in the order Mihomo evaluates them: anchors as they appear in the base, then rank. */
export function sectionize(rules: Rule[], anchors: string[]): AnchorSection[] {
  const byAnchor = new Map<string, Rule[]>();
  for (const rule of rules) {
    const list = byAnchor.get(rule.anchor) ?? [];
    list.push(rule);
    byAnchor.set(rule.anchor, list);
  }
  const sections: AnchorSection[] = anchors.map((anchor) => ({
    anchor,
    known: true,
    rules: sortWithinAnchor(byAnchor.get(anchor) ?? []),
  }));
  for (const [anchor, list] of byAnchor) {
    if (!anchors.includes(anchor)) sections.push({ anchor, known: false, rules: sortWithinAnchor(list) });
  }
  return sections;
}

export function ruleText(rule: Pick<Rule, 'type' | 'value' | 'policy' | 'options'>): string {
  if (rule.type === 'MATCH') return `MATCH,${rule.policy}`;
  return [rule.type, rule.value, rule.policy, ...(rule.options ?? [])].join(',');
}

/* ─── client-side logic helpers & rule-set reference discovery ────────── */

function splitLogicChildren(payload: string): string[] {
  if (!payload.startsWith('(') || !payload.endsWith(')')) return [];
  const stack: number[] = [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < payload.length; index += 1) {
    if (payload[index] === '(') {
      stack.push(index);
    } else if (payload[index] === ')') {
      const start = stack.pop();
      if (start === undefined) return [];
      ranges.push({ start, end: index });
    }
  }
  if (stack.length > 0) return [];
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const selected: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    if (range.start === 0 && range.end === payload.length - 1) continue;
    if (selected.some((parent) => parent.start < range.start && parent.end > range.end)) continue;
    selected.push(range);
  }
  return selected.map((range) => payload.slice(range.start + 1, range.end));
}

function parseNestedCondition(raw: string): { type: string; value: string; options: string[] } | null {
  const firstComma = raw.indexOf(',');
  if (firstComma <= 0) return null;
  const type = raw.slice(0, firstComma).trim().toUpperCase();
  const rest = raw.slice(firstComma + 1).trim();
  if (!rest) return null;
  if (LOGIC_TYPES.has(type) || type === 'DOMAIN-REGEX') {
    return { type, value: rest, options: [] };
  }
  const [value, ...options] = rest.split(',').map((p) => p.trim());
  if (!value) return null;
  return { type, value, options: options.filter(Boolean) };
}

/** Collect RULE-SET names referenced directly or inside AND / OR / NOT conditions. */
export function ruleSetRefsOfRule(rule: Pick<Rule, 'type' | 'value'>, depth = 0): string[] {
  if (depth > MAX_LOGIC_EVAL_DEPTH) return [];
  if (rule.type === 'RULE-SET') return rule.value ? [rule.value] : [];
  if (!LOGIC_TYPES.has(rule.type)) return [];
  const refs = new Set<string>();
  for (const child of splitLogicChildren(rule.value.trim())) {
    const parsed = parseNestedCondition(child);
    if (!parsed) continue;
    if (parsed.type === 'RULE-SET') {
      refs.add(parsed.value);
    } else if (LOGIC_TYPES.has(parsed.type)) {
      for (const nested of ruleSetRefsOfRule({ type: parsed.type as RuleType, value: parsed.value }, depth + 1)) {
        refs.add(nested);
      }
    }
  }
  return [...refs];
}

/* ─── client-side matching for the route tester ──────────────────────── */

function ipv4ToInt(ip: string): number | null {
  if (!IPV4.test(ip)) return null;
  return ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

export function ipv4InCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const target = ipv4ToInt(ip);
  const start = ipv4ToInt(base);
  if (target === null || start === null) return false;
  const bits = Number(bitsRaw ?? 32);
  if (bits === 0) return true;
  const mask = bits >= 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
  return (target & mask) === (start & mask);
}

export type MatchVerdict = 'match' | 'no' | 'unknown';

export interface Probe {
  host: string | null;
  ip: string | null;
}

export function parseProbe(input: string): Probe | null {
  let value = input.trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname;
    } catch {
      return null;
    }
  }
  value = value.replace(/\/.*$/, '').replace(/:\d+$/, '').toLowerCase();
  if (IPV4.test(value)) return { host: null, ip: value };
  return { host: value, ip: null };
}

/** Domain-list entries as used by rule-set files: `+.x`, `.x`, `*.x`, `x`. */
export function domainEntryMatches(entry: string, host: string): boolean {
  const e = entry.trim().toLowerCase();
  if (!e || e.startsWith('#')) return false;
  if (e.startsWith('+.') || e.startsWith('.')) {
    const base = e.replace(/^\+?\./, '');
    return host === base || host.endsWith(`.${base}`);
  }
  if (e.startsWith('*.')) {
    const base = e.slice(2);
    return host.endsWith(`.${base}`) && host.split('.').length === base.split('.').length + 1;
  }
  return host === e;
}

export function evaluateRule(
  rule: { type: string; value: string },
  probe: Probe,
  ruleSetVerdict?: (name: string) => MatchVerdict,
  depth = 0,
): MatchVerdict {
  const value = rule.value.trim();
  const host = probe.host;
  switch (rule.type) {
    case 'MATCH':
      return 'match';
    case 'DOMAIN':
      return host ? (host === value.toLowerCase() ? 'match' : 'no') : 'no';
    case 'DOMAIN-SUFFIX': {
      if (!host) return 'no';
      const v = value.toLowerCase();
      return host === v || host.endsWith(`.${v}`) ? 'match' : 'no';
    }
    case 'DOMAIN-KEYWORD':
      return host ? (host.includes(value.toLowerCase()) ? 'match' : 'no') : 'no';
    case 'DOMAIN-REGEX':
      if (!host) return 'no';
      try {
        return new RegExp(value, 'i').test(host) ? 'match' : 'no';
      } catch {
        return 'unknown';
      }
    case 'IP-CIDR':
      // A domain is resolved by Mihomo unless no-resolve is set — the result depends on DNS.
      if (probe.ip) return ipv4InCidr(probe.ip, value) ? 'match' : 'no';
      return 'unknown';
    case 'IP-CIDR6':
    case 'IP-ASN':
    case 'GEOIP':
      return probe.ip && rule.type === 'IP-CIDR6' ? 'no' : 'unknown';
    case 'RULE-SET':
      return ruleSetVerdict ? ruleSetVerdict(value) : 'unknown';
    case 'GEOSITE':
      return host ? 'unknown' : 'no';
    case 'AND':
    case 'OR':
    case 'NOT': {
      if (depth >= MAX_LOGIC_EVAL_DEPTH) return 'unknown';
      const children = splitLogicChildren(value);
      if (children.length === 0) return 'unknown';
      if (rule.type === 'NOT') {
        if (children.length !== 1) return 'unknown';
        const parsed = parseNestedCondition(children[0]);
        if (!parsed) return 'unknown';
        const verdict = evaluateWithOptions(parsed, probe, ruleSetVerdict, depth + 1);
        return verdict === 'match' ? 'no' : verdict === 'no' ? 'match' : 'unknown';
      }
      let hasUnknown = false;
      for (const child of children) {
        const parsed = parseNestedCondition(child);
        const verdict = parsed ? evaluateWithOptions(parsed, probe, ruleSetVerdict, depth + 1) : 'unknown';
        if (rule.type === 'AND' && verdict === 'no') return 'no';
        if (rule.type === 'OR' && verdict === 'match') return 'match';
        if (verdict === 'unknown') hasUnknown = true;
      }
      if (hasUnknown) return 'unknown';
      return rule.type === 'AND' ? 'match' : 'no';
    }
    case 'SRC-IP-CIDR':
    case 'SRC-PORT':
    case 'DST-PORT':
    case 'PROCESS-NAME':
    case 'PROCESS-PATH':
    case 'NETWORK':
      return 'unknown';
    default:
      return 'unknown';
  }
}

/** IP rules with no-resolve never trigger DNS for a domain → they cannot match a domain probe. */
export function evaluateWithOptions(
  rule: { type: string; value: string; options?: string[] },
  probe: Probe,
  ruleSetVerdict?: (name: string) => MatchVerdict,
  depth = 0,
): MatchVerdict {
  const noResolve = rule.options?.includes('no-resolve');
  if (probe.host && noResolve && ['IP-CIDR', 'IP-CIDR6', 'IP-ASN', 'GEOIP'].includes(rule.type)) return 'no';
  return evaluateRule(rule, probe, ruleSetVerdict, depth);
}

export type ParsedRuleSet =
  | {
      behavior: 'domain';
      exact: Set<string>;
      suffix: Set<string>;
      wildcard: Set<string>;
    }
  | {
      behavior: 'ipcidr';
      cidrs: Array<{ startMasked: number; mask: number }>;
    }
  | {
      behavior: 'classical';
      entries: Array<{ type: string; value: string; options: string[] }>;
    };

/** Pre-parse a hosted rule-set body once so repeated probes run in O(1)/O(labels) without re-splitting text. */
export function parseRuleSetContent(content: string, behavior: string | undefined): ParsedRuleSet {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^-\s*/, '').replace(/^['"]|['"]$/g, ''))
    .filter((l) => l && !l.startsWith('#') && l !== 'payload:');

  if (behavior === 'domain') {
    const exact = new Set<string>();
    const suffix = new Set<string>();
    const wildcard = new Set<string>();
    for (const raw of lines) {
      const e = raw.trim().toLowerCase();
      if (!e || e.startsWith('#')) continue;
      if (e.startsWith('+.') || e.startsWith('.')) {
        suffix.add(e.replace(/^\+?\./, ''));
      } else if (e.startsWith('*.')) {
        wildcard.add(e.slice(2));
      } else {
        exact.add(e);
      }
    }
    return { behavior: 'domain', exact, suffix, wildcard };
  }

  if (behavior === 'ipcidr') {
    const cidrs: Array<{ startMasked: number; mask: number }> = [];
    for (const line of lines) {
      if (!line.includes('.')) continue;
      const [base, bitsRaw] = line.split('/');
      const start = ipv4ToInt(base);
      if (start === null) continue;
      const bits = Number(bitsRaw ?? 32);
      const mask = bits === 0 ? 0 : bits >= 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
      cidrs.push({ startMasked: (start & mask) >>> 0, mask });
    }
    return { behavior: 'ipcidr', cidrs };
  }

  const entries: Array<{ type: string; value: string; options: string[] }> = [];
  for (const line of lines) {
    const parsed = parseNestedCondition(line);
    if (!parsed) continue;
    entries.push(parsed);
  }
  return { behavior: 'classical', entries };
}

/** Evaluate a pre-parsed rule-set against a probe. */
export function evaluateParsedRuleSet(parsed: ParsedRuleSet, probe: Probe): MatchVerdict {
  if (parsed.behavior === 'domain') {
    if (!probe.host) return 'no';
    const host = probe.host;
    if (parsed.exact.has(host) || parsed.suffix.has(host)) return 'match';
    const firstDot = host.indexOf('.');
    if (firstDot >= 0) {
      const parent = host.slice(firstDot + 1);
      if (parsed.wildcard.has(parent) || parsed.suffix.has(parent)) return 'match';
      let dot = parent.indexOf('.');
      while (dot >= 0) {
        const sub = parent.slice(dot + 1);
        if (parsed.suffix.has(sub)) return 'match';
        dot = parent.indexOf('.', dot + 1);
      }
    }
    return 'no';
  }

  if (parsed.behavior === 'ipcidr') {
    if (!probe.ip) return parsed.cidrs.length > 0 ? 'unknown' : 'no';
    const target = ipv4ToInt(probe.ip);
    if (target === null) return 'no';
    for (const cidr of parsed.cidrs) {
      if (((target & cidr.mask) >>> 0) === cidr.startMasked) return 'match';
    }
    return 'no';
  }

  let unknown = false;
  for (const entry of parsed.entries) {
    const verdict = evaluateWithOptions(entry, probe);
    if (verdict === 'match') return 'match';
    if (verdict === 'unknown') unknown = true;
  }
  return unknown ? 'unknown' : 'no';
}

/** Evaluate a hosted rule-set body against a probe (domain / classical / ipcidr). */
export function evaluateRuleSetContent(content: string, behavior: string | undefined, probe: Probe): MatchVerdict {
  return evaluateParsedRuleSet(parseRuleSetContent(content, behavior), probe);
}

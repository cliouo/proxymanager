import { ipLiteralFamily } from '@/lib/net/ipLiteral';
import { compileGoRegex } from '@/lib/proxies/filterMatch';

export const FIXED_RULE_TYPES = new Set([
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'DOMAIN-KEYWORD',
  'DOMAIN-REGEX',
  'DOMAIN-WILDCARD',
  'GEOSITE',
  'GEOIP',
  'SRC-GEOIP',
  'IP-ASN',
  'SRC-IP-ASN',
  'IP-CIDR',
  'IP-CIDR6',
  'SRC-IP-CIDR',
  'IP-SUFFIX',
  'SRC-IP-SUFFIX',
  'SRC-PORT',
  'DST-PORT',
  'IN-PORT',
  'DSCP',
  'PROCESS-NAME',
  'PROCESS-PATH',
  'PROCESS-NAME-REGEX',
  'PROCESS-PATH-REGEX',
  'PROCESS-NAME-WILDCARD',
  'PROCESS-PATH-WILDCARD',
  'NETWORK',
  'UID',
  'IN-TYPE',
  'IN-USER',
  'IN-NAME',
  'REMATCH-NAME',
  'SUB-RULE',
  'AND',
  'OR',
  'NOT',
  'RULE-SET',
  'MATCH',
]);

export const RULE_TYPES_WITH_COMMA_PAYLOAD = new Set([
  'NOT',
  'OR',
  'AND',
  'SUB-RULE',
  'DOMAIN-REGEX',
  'PROCESS-NAME-REGEX',
  'PROCESS-PATH-REGEX',
]);

export const FINAL_RULE_LOGIC_TYPES = new Set(['NOT', 'OR', 'AND']);

const FINAL_RULE_PARAM_TYPES = new Set([
  'GEOIP',
  'IP-ASN',
  'IP-CIDR',
  'IP-CIDR6',
  'IP-SUFFIX',
  'RULE-SET',
]);
const FINAL_RULE_REGEX_TYPES = new Set([
  'DOMAIN-REGEX',
  'PROCESS-NAME-REGEX',
  'PROCESS-PATH-REGEX',
]);
const FINAL_RULE_IP_PREFIX_TYPES = new Set([
  'IP-CIDR',
  'IP-CIDR6',
  'SRC-IP-CIDR',
  'IP-SUFFIX',
  'SRC-IP-SUFFIX',
]);
const FINAL_RULE_PORT_TYPES = new Set(['SRC-PORT', 'DST-PORT', 'IN-PORT']);
const FINAL_RULE_IN_TYPES = new Set([
  'HTTP',
  'HTTPS',
  'SOCKS4',
  'SOCKS5',
  'SOCKS',
  'SHADOWSOCKS',
  'SNELL',
  'VMESS',
  'VLESS',
  'REDIR',
  'TPROXY',
  'TROJAN',
  'TUNNEL',
  'TUN',
  'TUIC',
  'HYSTERIA2',
  'ANYTLS',
  'MIERU',
  'SUDOKU',
  'TRUSTTUNNEL',
  'INNER',
]);
const MAX_FINAL_RULE_LENGTH = 8_192;
const MAX_FINAL_LOGIC_DEPTH = 16;

export interface ParsedFinalRule {
  type: string;
  payload: string;
  target: string;
  params: string[];
}

/** Parse exactly like fixed Mihomo's ParseRulePayload, then reject every
 * silent-ignore/coercion surface with a portable closed grammar. */
export function parseAndValidateFinalRule(
  raw: string,
  nested = false,
  depth = 0,
  ruleSetRefs: Set<string> = new Set<string>(),
): ParsedFinalRule {
  if (
    raw.length === 0 ||
    raw.length > MAX_FINAL_RULE_LENGTH ||
    /[\u0000-\u001f\u007f]/u.test(raw)
  ) {
    throw new Error('Full config render rejected: a final rule is malformed.');
  }
  if (depth > MAX_FINAL_LOGIC_DEPTH) {
    throw new Error('Full config render rejected: a final logic rule is too deeply nested.');
  }

  // fixed Mihomo's ParseRulePayload uses strings.Trim(part, " "), not
  // TrimSpace. Preserve NBSP and every other Unicode whitespace byte so a
  // visually spoofed policy cannot be normalized into an allowed target.
  const rawFields = raw.split(',');
  const fields = rawFields.map(trimFinalRuleAsciiSpaces);
  const type = fields[0]?.toUpperCase() ?? '';
  if (!FIXED_RULE_TYPES.has(type)) {
    throw new Error('Full config render rejected: a final rule type is unsupported.');
  }
  if (nested && (type === 'MATCH' || type === 'SUB-RULE')) {
    throw new Error('Full config render rejected: a final logic rule contains a forbidden type.');
  }

  if (type === 'MATCH') {
    if (fields.length !== 2 || fields[1] === '') {
      throw new Error('Full config render rejected: a final MATCH rule is malformed.');
    }
    return { type, payload: '', target: fields[1], params: [] };
  }

  let payload = '';
  let target = '';
  let params: string[] = [];
  if (RULE_TYPES_WITH_COMMA_PAYLOAD.has(type)) {
    if (nested) {
      payload = fields.slice(1).join(',');
    } else {
      if (fields.length < 3) {
        throw new Error('Full config render rejected: a final rule is malformed.');
      }
      target = fields[fields.length - 1];
      payload = fields.slice(1, -1).join(',');
    }
  } else {
    payload = fields[1] ?? '';
    if (nested) {
      params = fields.slice(2);
    } else {
      target = fields[2] ?? '';
      params = fields.slice(3);
    }
  }
  if (payload === '' || (!nested && target === '')) {
    throw new Error('Full config render rejected: a final rule is malformed.');
  }
  if (RULE_TYPES_WITH_COMMA_PAYLOAD.has(type)) {
    const rawPayload = (nested ? rawFields.slice(1) : rawFields.slice(1, -1)).join(',');
    if (rawPayload !== payload) {
      throw new Error(
        'Full config render rejected: a final comma-bearing rule payload would be changed by fixed field trimming.',
      );
    }
  }

  if (type === 'RULE-SET') ruleSetRefs.add(payload);
  validateFinalRuleParams(type, params);
  validateFinalRulePayload(type, payload, depth, ruleSetRefs);
  return { type, payload, target, params };
}

function trimFinalRuleAsciiSpaces(value: string): string {
  return value.replace(/^ +| +$/gu, '');
}

function validateFinalRuleParams(type: string, params: string[]): void {
  if (!FINAL_RULE_PARAM_TYPES.has(type)) {
    if (params.length > 0) {
      throw new Error('Full config render rejected: a final rule has unsupported parameters.');
    }
    return;
  }
  if (
    params.some((param) => param !== 'src' && param !== 'no-resolve') ||
    new Set(params).size !== params.length
  ) {
    throw new Error('Full config render rejected: a final rule has invalid parameters.');
  }
}

function validateFinalRulePayload(
  type: string,
  payload: string,
  depth: number,
  ruleSetRefs: Set<string>,
): void {
  if (payload.trim() === '' || /[\u0000-\u001f\u007f]/u.test(payload)) {
    throw new Error('Full config render rejected: a final rule payload is invalid.');
  }
  if (FINAL_RULE_REGEX_TYPES.has(type)) {
    if (/\\u\{|\(\?>|\(\?\(/u.test(payload)) {
      throw new Error('Full config render rejected: a final rule regex is not portable.');
    }
    try {
      // Fixed NewDomainRegex/NewProcess always enables regexp2 IgnoreCase.
      // Analyse the same folded branches or an apparently safe case-sensitive
      // pattern can become exponential at runtime (for example `(a|A)+$`).
      compileGoRegex(payload, 'i');
    } catch {
      throw new Error('Full config render rejected: a final rule regex is unsafe or invalid.');
    }
    return;
  }
  if (FINAL_RULE_IP_PREFIX_TYPES.has(type)) {
    validateFinalIpPrefix(payload);
    return;
  }
  if (type === 'IP-ASN' || type === 'SRC-IP-ASN') {
    if (!/^[1-9]\d{0,9}$/u.test(payload) || Number(payload) > 0xffff_ffff) {
      throw new Error('Full config render rejected: a final IP-ASN rule is invalid.');
    }
    return;
  }
  if (FINAL_RULE_PORT_TYPES.has(type)) {
    validateFinalUnsignedRanges(payload, 65_535, false, 'port');
    return;
  }
  if (type === 'DSCP') {
    validateFinalUnsignedRanges(payload, 63, true, 'DSCP');
    return;
  }
  if (type === 'UID') {
    throw new Error('Full config render rejected: UID rules are not portable across fixed builds.');
  }
  if (type === 'NETWORK') {
    if (payload.toUpperCase() !== 'TCP' && payload.toUpperCase() !== 'UDP') {
      throw new Error('Full config render rejected: a final NETWORK rule is invalid.');
    }
    return;
  }
  if (type === 'IN-TYPE') {
    const tokens = payload.split('/').map((token) => token.trim().toUpperCase());
    if (
      tokens.length === 0 ||
      tokens.some((token) => token === '' || !FINAL_RULE_IN_TYPES.has(token)) ||
      new Set(tokens).size !== tokens.length
    ) {
      throw new Error('Full config render rejected: a final IN-TYPE rule is invalid.');
    }
    return;
  }
  if (type === 'IN-USER' || type === 'IN-NAME' || type === 'REMATCH-NAME') {
    const tokens = payload.split('/');
    if (tokens.some((token) => token.trim() === '')) {
      throw new Error('Full config render rejected: a final inbound literal rule is invalid.');
    }
    return;
  }
  if (FINAL_RULE_LOGIC_TYPES.has(type)) {
    validateFinalLogicPayload(payload, type, depth + 1, ruleSetRefs);
    return;
  }
  if (type === 'SUB-RULE') {
    validateFinalSubRulePredicate(payload, depth + 1, ruleSetRefs);
  }
}

function validateFinalIpPrefix(payload: string): void {
  const match = /^([^/]+)\/((?:0|[1-9]\d{0,2}))$/u.exec(payload);
  if (!match || match[1].includes('%')) {
    throw new Error('Full config render rejected: a final IP prefix rule is invalid.');
  }
  const family = ipLiteralFamily(match[1]);
  const bits = Number(match[2]);
  if (family === 0 || bits > (family === 4 ? 32 : 128)) {
    throw new Error('Full config render rejected: a final IP prefix rule is invalid.');
  }
}

function validateFinalUnsignedRanges(
  payload: string,
  maximum: number,
  allowWildcard: boolean,
  label: string,
): void {
  if (allowWildcard && payload === '*') return;
  const segments = payload.split('/');
  if (segments.length === 0 || segments.length > 28 || segments.some((segment) => segment === '')) {
    throw new Error(`Full config render rejected: a final ${label} range is invalid.`);
  }
  for (const segment of segments) {
    const match = /^(\d+)(?:-(\d+))?$/u.exec(segment);
    if (!match || Number(match[1]) > maximum || Number(match[2] ?? match[1]) > maximum) {
      throw new Error(`Full config render rejected: a final ${label} range is invalid.`);
    }
  }
}

function validateFinalLogicPayload(
  payload: string,
  type: string,
  depth: number,
  ruleSetRefs: Set<string>,
): void {
  const children = extractFinalLogicChildren(payload);
  if ((type === 'NOT' && children.length !== 1) || (type !== 'NOT' && children.length === 0)) {
    throw new Error('Full config render rejected: a final logic rule has invalid arity.');
  }
  for (const child of children) parseAndValidateFinalRule(child, true, depth, ruleSetRefs);
}

function validateFinalSubRulePredicate(
  payload: string,
  depth: number,
  ruleSetRefs: Set<string>,
): void {
  if (!payload.startsWith('(') || !payload.endsWith(')')) {
    throw new Error('Full config render rejected: a final SUB-RULE predicate is malformed.');
  }
  const children = extractFinalLogicChildren(`(${payload})`);
  if (children.length !== 1 || children[0] !== payload.slice(1, -1)) {
    throw new Error('Full config render rejected: a final SUB-RULE predicate is malformed.');
  }
  parseAndValidateFinalRule(children[0], true, depth, ruleSetRefs);
}

export function extractFinalLogicChildren(payload: string): string[] {
  if (!payload.startsWith('(') || !payload.endsWith(')')) {
    throw new Error('Full config render rejected: a final logic rule payload is malformed.');
  }
  const stack: number[] = [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (let index = 0; index < payload.length; index += 1) {
    const character = payload[index];
    if (character === '(') {
      stack.push(index);
    } else if (character === ')') {
      const start = stack.pop();
      if (start === undefined) {
        throw new Error('Full config render rejected: a final logic rule is unbalanced.');
      }
      ranges.push({ start, end: index });
    }
  }
  if (stack.length > 0) {
    throw new Error('Full config render rejected: a final logic rule is unbalanced.');
  }

  // Mirror fixed rules/logic.findSubRuleRange: skip a whole-payload wrapper,
  // then keep each outermost remaining range. This accepts both
  // `((A),(B))` and the source-supported sibling form `(A),(B)`.
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  const selected: Array<{ start: number; end: number }> = [];
  for (const range of ranges) {
    if (range.start === 0 && range.end === payload.length - 1) continue;
    if (selected.some((parent) => parent.start < range.start && parent.end > range.end)) continue;
    selected.push(range);
  }

  // fixed currently ignores text between child ranges. Keep the product's
  // conservative closed grammar, but permit both comma-separated layouts.
  const covered = new Uint8Array(payload.length);
  const wholeWrapper = ranges.some(
    (range) => range.start === 0 && range.end === payload.length - 1,
  );
  if (wholeWrapper) {
    covered[0] = 1;
    covered[payload.length - 1] = 1;
  }
  for (const range of selected) covered.fill(1, range.start, range.end + 1);
  let outside = '';
  for (let index = 0; index < payload.length; index += 1) {
    if (covered[index] === 0) outside += payload[index];
  }
  if (!/^[\s,|&!]*$/u.test(outside)) {
    throw new Error('Full config render rejected: a final logic rule payload is malformed.');
  }
  return selected.map((range) => payload.slice(range.start + 1, range.end));
}

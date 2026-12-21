const LOGIC_RULE_TYPES = new Set(['AND', 'OR', 'NOT']);
const MAX_REFERENCE_LOGIC_DEPTH = 16;

export function ruleMayReferenceRuleSet(type: string | undefined): boolean {
  if (!type) return false;
  const upper = type.toUpperCase();
  return upper === 'RULE-SET' || LOGIC_RULE_TYPES.has(upper);
}

/**
 * Collect RULE-SET payloads from the actual fixed-Mihomo rule tree. Text
 * scanning is unsafe here: a DOMAIN-REGEX may contain `RULE-SET,foo` as literal
 * regex text, while a real provider name may itself contain parentheses.
 */
export function collectRuleSetReferencesFromRuleLine(raw: string, refs: Set<string>): void {
  collectRuleSetReferences(raw, refs, false, 0);
}

export function collectRuleSetReferencesFromManagedRule(
  rule: { type: string; value?: string },
  refs: Set<string>,
): void {
  const type = rule.type.toUpperCase();
  const value = rule.value ?? '';
  if (type === 'RULE-SET') {
    if (value !== '') refs.add(value);
    return;
  }
  if (!LOGIC_RULE_TYPES.has(type) || value === '') return;
  for (const child of outermostLogicChildren(value)) {
    collectRuleSetReferences(child, refs, true, 1);
  }
}

export function managedRuleSetReferences(rule: { type: string; value?: string }): string[] {
  const refs = new Set<string>();
  collectRuleSetReferencesFromManagedRule(rule, refs);
  return [...refs];
}

export function rewriteRuleSetReferenceInManagedRule(
  rule: { type: string; value: string },
  oldName: string,
  newName: string,
): { value: string; changed: boolean } {
  const type = rule.type.toUpperCase();
  if (type === 'RULE-SET') {
    if (rule.value === oldName) return { value: newName, changed: true };
    return { value: rule.value, changed: false };
  }
  if (LOGIC_RULE_TYPES.has(type)) {
    return rewriteRuleSetInLogicPayload(rule.value, oldName, newName, 1);
  }
  return { value: rule.value, changed: false };
}

function collectRuleSetReferences(
  raw: string,
  refs: Set<string>,
  nested: boolean,
  depth: number,
): void {
  if (depth > MAX_REFERENCE_LOGIC_DEPTH) return;
  const fields = raw.split(',').map(trimAsciiSpaces);
  const type = fields[0]?.toUpperCase() ?? '';
  if (type === 'RULE-SET') {
    const name = fields[1] ?? '';
    if (name !== '') refs.add(name);
    return;
  }
  if (!LOGIC_RULE_TYPES.has(type) && type !== 'SUB-RULE') return;

  const payload = nested ? fields.slice(1).join(',') : fields.slice(1, -1).join(',');
  if (payload === '') return;
  const expression = type === 'SUB-RULE' ? `(${payload})` : payload;
  for (const child of outermostLogicChildren(expression)) {
    collectRuleSetReferences(child, refs, true, depth + 1);
  }
}

function rewriteRuleSetInLogicPayload(
  payload: string,
  oldName: string,
  newName: string,
  depth: number,
): { value: string; changed: boolean } {
  if (depth > MAX_REFERENCE_LOGIC_DEPTH) return { value: payload, changed: false };
  const ranges = outermostLogicChildRanges(payload);
  if (ranges.length === 0) return { value: payload, changed: false };
  let cursor = 0;
  let out = '';
  let changed = false;
  for (const range of ranges) {
    out += payload.slice(cursor, range.start + 1);
    const child = payload.slice(range.start + 1, range.end);
    const rewritten = rewriteRuleSetInNestedChild(child, oldName, newName, depth + 1);
    if (rewritten.changed) changed = true;
    out += rewritten.value;
    cursor = range.end;
  }
  out += payload.slice(cursor);
  return { value: changed ? out : payload, changed };
}

function rewriteRuleSetInNestedChild(
  child: string,
  oldName: string,
  newName: string,
  depth: number,
): { value: string; changed: boolean } {
  const firstComma = child.indexOf(',');
  if (firstComma === -1) return { value: child, changed: false };
  const type = trimAsciiSpaces(child.slice(0, firstComma)).toUpperCase();
  if (type === 'RULE-SET') {
    const rawFields = child.split(',');
    if (rawFields.length < 2) return { value: child, changed: false };
    const nameField = rawFields[1];
    if (trimAsciiSpaces(nameField) !== oldName) return { value: child, changed: false };
    const leading = nameField.match(/^ */u)?.[0] ?? '';
    const trailing = nameField.match(/ *$/u)?.[0] ?? '';
    rawFields[1] = `${leading}${newName}${trailing}`;
    return { value: rawFields.join(','), changed: true };
  }
  if (LOGIC_RULE_TYPES.has(type)) {
    const subPayload = child.slice(firstComma + 1);
    const leading = subPayload.match(/^ */u)?.[0] ?? '';
    const trailing = subPayload.match(/ *$/u)?.[0] ?? '';
    const inner = trimAsciiSpaces(subPayload);
    const rewritten = rewriteRuleSetInLogicPayload(inner, oldName, newName, depth);
    if (!rewritten.changed) return { value: child, changed: false };
    return {
      value: `${child.slice(0, firstComma + 1)}${leading}${rewritten.value}${trailing}`,
      changed: true,
    };
  }
  return { value: child, changed: false };
}

function trimAsciiSpaces(value: string): string {
  return value.replace(/^ +| +$/gu, '');
}

/** Mirror fixed rules/logic.findSubRuleRange for reference discovery. */
function outermostLogicChildRanges(payload: string): Array<{ start: number; end: number }> {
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
  return selected;
}

function outermostLogicChildren(payload: string): string[] {
  return outermostLogicChildRanges(payload).map((range) => payload.slice(range.start + 1, range.end));
}

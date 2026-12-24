/**
 * 设备补丁引擎 —— 纯函数，无 I/O。
 *
 * 补丁语义是严格的 RFC 7386 JSON Merge Patch，作用对象是**最终渲染产物**
 * （YAML parse 出来的顶层对象，锚点已被渲染器解析掉，没有 YAML 玄学）：
 *
 *   - 对象递归深合并；
 *   - 数组与标量整段替换；
 *   - `null` 删除该键。
 *
 * 刻意不做的两件事：按索引 patch 列表（上游一变索引就漂移，必炸），以及按 key
 * 合并列表（需要逐区块的 schema 知识，等于把 mihomo 的模型抄一遍）。
 *
 * **正确性不靠合并引擎聪明，靠产物全量校验** —— patch 之后的完整文档要过
 * `parseBaseDocument`（结构）与 `validateFinalRenderedConfig`（跨区块引用），
 * 这两个都是既有校验入口，本文件不新写任何配置规则。
 */

import { Document, isMap, isNode, parseDocument, stringify } from 'yaml';
import { ConfigValidationError } from '@/lib/config/errors';
import {
  emitDeviceFeaturesOnDocument,
  hasEnabledDeviceFeatures,
} from '@/lib/engine/deviceFeatures';
import { parseBaseDocument } from '@/lib/engine/parser';
import {
  getCachedValidatedSharedConfigMetadata,
  recordValidatedSharedConfigMetadata,
  validateContextualRuleSetReferences,
  validateFinalRenderedConfig,
  validateFinalRenderedConfigWithMetadata,
  type ValidatedSharedConfigMetadata,
} from '@/lib/engine/resolve';
import { DeviceFeaturesSchema, MAX_BASE_PATCH_BYTES, MAX_BASE_PATCH_DEPTH, type DeviceFeatures } from '@/schemas/device';

/**
 * 由共享层管理的区块 —— 补丁里出现即拒。
 *
 * 这些区块是「配置文件」这一层的产物（节点来自订阅源、策略组与规则各有自己的
 * 管理页），设备级差异如果能改它们，等价于偷偷复制了一份配置文件而不告诉用户，
 * 且共享层的任何改动都会与之打架。真需要按设备不同的策略组 → 克隆 profile。
 *
 * `proxy-providers` 与 `proxies` 同理：它是**另一个节点来源入口**，设备补丁若能写
 * 它，这台设备就能拉到共享层完全不知情的节点 —— 节点来源只能由配置文件的绑定决定。
 */
export const MANAGED_PATCH_KEYS = [
  'proxies',
  'proxy-groups',
  'proxy-providers',
  'rules',
  'rule-providers',
] as const;

/**
 * 值需要掩码的键（大小写不敏感，嵌套层级同样命中）。
 *
 * 掩码只作用于**审计快照与 UI 回显**，落库的补丁保存原值 —— 否则 `***` 会被当成
 * 真值写进设备配置。沿用 tailscale 场景对 auth-key 的既有先例。
 */
export const SENSITIVE_PATCH_KEYS = [
  'secret',
  'auth-key',
  'authentication',
  'password',
  'private-key',
  'token',
] as const;

/** 掩码后的占位值。 */
export const REDACTED = '***';

const MANAGED_KEY_SET = new Set<string>(MANAGED_PATCH_KEYS);
const SENSITIVE_KEY_SET = new Set<string>(SENSITIVE_PATCH_KEYS);

export type PatchObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PatchObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_SET.has(key.toLowerCase());
}

/* ─── RFC 7386 ──────────────────────────────────────────────────────── */

/**
 * 严格 RFC 7386 合并。`target` 不被修改（返回新对象）。
 *
 * `patch` 里的 `null` 删除对应键；对象递归；其余（数组/标量）整体替换。
 */
export function applyDevicePatch(target: PatchObject, patch: PatchObject): PatchObject {
  const out: PatchObject = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key];
      continue;
    }
    if (isPlainObject(value)) {
      const current = out[key];
      // RFC 7386: 目标侧不是对象（标量/数组/缺失）时，先视作空对象再合并 ——
      // 补丁里的对象永远是「深合并」意图，不会退化成整体替换。
      out[key] = applyDevicePatch(isPlainObject(current) ? current : {}, value);
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** 补丁触及的顶层键（含用 `null` 删除的那些）—— UI 的「N 项差异」与徽章用。 */
export function patchedTopLevelKeys(patch: PatchObject): string[] {
  return Object.keys(patch);
}

/* ─── 敏感键掩码 ────────────────────────────────────────────────────── */

/**
 * 递归掩码敏感键的值，用于审计 before/after 快照与前端回显。
 * 数组内的对象同样处理；非对象值原样保留。
 */
export function redactSensitive<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: PatchObject = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = isSensitiveKey(key) ? REDACTED : redactSensitive(v);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * 补丁里是否出现过敏感键（任意层级）。
 *
 * 命中即**不注册 inverse**：审计快照是掩码过的，用它「撤销」会把 `***` 当真值
 * 写回去 —— 与 tailscale `update-auth-key` 无 inverse 的既有决策同源。
 */
export function touchesSensitiveKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => touchesSensitiveKeys(item));
  if (isPlainObject(value)) {
    return Object.entries(value).some(([key, v]) => isSensitiveKey(key) || touchesSensitiveKeys(v));
  }
  return false;
}

/* ─── 静态校验（apply 之前，422 短路） ──────────────────────────────── */

function patchIssue(code: string, message: string, path: string): ConfigValidationError {
  return new ConfigValidationError({
    code,
    message,
    section: 'devices',
    path,
    resource: 'device-patch',
  });
}

/**
 * 容器嵌套深度：顶层对象算第 1 层，标量不占层。
 * `{a: 1}` → 1；`{a: {b: 1}}` → 2；`{a: [[1]]}` → 3。
 */
function measureDepth(value: unknown): number {
  if (Array.isArray(value)) {
    let max = 0;
    for (const item of value) max = Math.max(max, measureDepth(item));
    return 1 + max;
  }
  if (isPlainObject(value)) {
    let max = 0;
    for (const v of Object.values(value)) max = Math.max(max, measureDepth(v));
    return 1 + max;
  }
  return 0;
}

/**
 * §3.2 的 1–3 条：形状、管控键黑名单、尺寸与深度上限。
 * 第 4 条（patch 后的文档过 base 结构校验）在 {@link renderDevicePatchedYaml} 里，
 * 因为它需要合并后的完整文档。
 */
export function assertValidDevicePatch(
  patch: unknown,
  deviceLabel: string,
): asserts patch is PatchObject {
  if (!isPlainObject(patch)) {
    throw patchIssue(
      'device_patch_not_object',
      `设备「${deviceLabel}」的补丁必须是一个键值对象。`,
      'base_patch',
    );
  }

  for (const key of Object.keys(patch)) {
    if (MANAGED_KEY_SET.has(key)) {
      throw patchIssue(
        'device_patch_managed_key',
        `设备「${deviceLabel}」的补丁不能写 "${key}" —— 节点、策略组、规则、规则集由共享层统一管理；` +
          `确实需要按设备不同，请另建一份配置文件。`,
        `base_patch.${key}`,
      );
    }
  }

  // 序列化尺寸用 JSON 度量：这正是落库形态（Redis hash field 存 JSON）。
  let serialised: string;
  try {
    serialised = JSON.stringify(patch);
  } catch {
    throw patchIssue(
      'device_patch_not_serialisable',
      `设备「${deviceLabel}」的补丁无法序列化（可能含循环引用）。`,
      'base_patch',
    );
  }
  if (serialised === undefined) {
    throw patchIssue(
      'device_patch_not_serialisable',
      `设备「${deviceLabel}」的补丁无法序列化。`,
      'base_patch',
    );
  }
  const bytes = Buffer.byteLength(serialised, 'utf8');
  if (bytes > MAX_BASE_PATCH_BYTES) {
    throw patchIssue(
      'device_patch_too_large',
      `设备「${deviceLabel}」的补丁过大（${bytes} 字节，上限 ${MAX_BASE_PATCH_BYTES}）。`,
      'base_patch',
    );
  }

  const depth = measureDepth(patch);
  if (depth > MAX_BASE_PATCH_DEPTH) {
    throw patchIssue(
      'device_patch_too_deep',
      `设备「${deviceLabel}」的补丁嵌套过深（${depth} 层，上限 ${MAX_BASE_PATCH_DEPTH}）。`,
      'base_patch',
    );
  }
}

/* ─── 合并到 YAML 产物 ──────────────────────────────────────────────── */

/**
 * 把补丁合并进**已渲染的 YAML 文本**，返回设备的最终 YAML。
 *
 * 走 yaml 的 Document AST 而不是「parse → 合并 → 整体 stringify」，是为了让**没被
 * 补丁碰到的部分逐字节保持原样**（注释、键序、引号风格全部不动）。这不是洁癖：
 *   - §7.2 的生效预览是共享渲染 vs 设备渲染的 diff，整体重排会让 diff 里全是噪音，
 *     真正的差异反而看不见；
 *   - mihomo 配置里的注释是用户自己写的说明，重排即丢失。
 *
 * 合并语义仍是 {@link applyDevicePatch} 那一套 —— 顶层每个键各自算出合并后的值，
 * 再写回文档；`null` 直接删键。
 */
function applyPatchEntriesToDocument(
  doc: Document,
  entries: Iterable<[string, unknown]>,
): void {
  for (const [key, value] of entries) {
    if (value === null) {
      doc.delete(key);
      continue;
    }
    if (isPlainObject(value)) {
      const existingNode = doc.get(key, true);
      const current = isNode(existingNode) ? existingNode.toJS(doc) : existingNode;
      doc.set(key, applyDevicePatch(isPlainObject(current) ? current : {}, value));
      continue;
    }
    doc.set(key, value);
  }
}

export function renderDevicePatchedYaml(
  sharedYaml: string,
  patch: PatchObject,
  preParsedSharedDoc?: ReturnType<typeof parseDocument>,
): string {
  const doc = preParsedSharedDoc ? preParsedSharedDoc.clone() : parseDocument(sharedYaml);
  if (doc.errors.length > 0) {
    throw patchIssue(
      'device_patch_shared_unparsable',
      '共享渲染产物不是合法 YAML，无法叠加设备补丁。',
      '$',
    );
  }

  applyPatchEntriesToDocument(doc, Object.entries(patch));

  return doc.toString();
}

/**
 * 把一份渲染产物里的敏感值就地掩码，返回新的 YAML 文本。
 *
 * 只给**预览**用：预览是纯展示面，不该把 secret / auth-key 这些真值再搬一遍到
 * 一个新接口上。真正下发的 `/api/sub/...` 当然是原值 —— 那是配置本身。
 *
 * 代价明说：共享侧与设备侧同一个敏感键都会变成 `***`，于是 diff 里看不出「这台
 * 设备改了 secret」。这是可接受的 —— 差异卡片层已经用「***（已设置）」表达了
 * 「这台设备覆盖了它」，diff 只是用来看结构性差异的。
 */
export function redactRenderedYaml(content: string): string {
  const doc = parseDocument(content);
  if (doc.errors.length > 0) return content;
  const root = doc.toJS() as unknown;
  if (!isPlainObject(root)) return content;
  return stringify(redactSensitive(root));
}

/* ─── Order-Independent Top-Level YAML Section Splitting ────────────── */

export type TopLevelSegmentKind = 'unmanaged' | 'managed' | 'sub-rules';

export interface TopLevelYamlSegment {
  kind: TopLevelSegmentKind;
  /** Top-level keys owned by this segment in source order. */
  keys: string[];
  /** Exact source slice from `sharedYaml`. */
  raw: string;
}

export interface SplitSharedYamlResult {
  segments: TopLevelYamlSegment[];
  /** Trailing comments/blank lines after the last top-level section, if any. */
  trailingTrivia: string;
  /** Maps every top-level key in `sharedYaml` to its owning segment index. */
  keyToSegmentIndex: ReadonlyMap<string, number>;
  /** True if `sharedYaml` contains at least one managed or `sub-rules` section. */
  hasManagedOrSubRules: boolean;
}

const TOP_LEVEL_PLAIN_KEY_RE = /^([A-Za-z_][A-Za-z0-9_.-]*):(?:[ \t](.*)|$)/;
const TOP_LEVEL_DOUBLE_QUOTED_KEY_RE = /^"([A-Za-z0-9_.-]+)":(?:[ \t](.*)|$)/;
const TOP_LEVEL_SINGLE_QUOTED_KEY_RE = /^'([A-Za-z0-9_.-]+)':(?:[ \t](.*)|$)/;
const YAML_PLAIN_KEYWORD_KEYS = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off']);
const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-]?[1-9]|[1-9][+-]|[+-])?(?:[ \t]+(?:#.*)?)?$/;
const BLANK_OR_COMMENT_RE = /^[ \t]*(?:#.*)?$/;

type LineScanOutcome = 'ok' | 'block-scalar' | 'unsafe';

/**
 * Scan one YAML content slice (either the inline value after a top-level key
 * or an indented line after its leading spaces) to detect constructs that
 * require full YAML AST parsing rather than section-level splitting:
 *   - YAML anchors (`&name`), aliases (`*name`), explicit tags (`!tag`, `!!merge`)
 *   - Merge keys (`<<:`)
 *   - Unclosed quotes (`'`, `"`) or multiline flow collections (`[...]`, `{...}`)
 *   - Ambiguous `- key: |` block scalars sharing a line with a sequence dash
 *
 * Conservative (fail-closed): any uncertain construct returns `'unsafe'`,
 * causing `splitSharedYamlSections` to return `null` and fall back to the
 * full `buildDeviceConfigFull` pipeline.
 */
function scanLineForUnsafeYaml(text: string, isTopLevelValue: boolean): LineScanOutcome {
  let quote: "'" | '"' | null = null;
  let flowDepth = 0;
  let atNodeStart = true;
  let sawBlockSeqDash = false;
  let sawBlockMappingColon = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 1;
        } else {
          quote = null;
          atNodeStart = false;
        }
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '\\') {
        i += 1;
        if (i >= text.length) return 'unsafe';
      } else if (ch === '"') {
        quote = null;
        atNodeStart = false;
      }
      continue;
    }

    // Comment starts at `#` when preceded by start-of-slice or whitespace.
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      break;
    }

    if (ch === ' ' || ch === '\t') {
      continue;
    }

    if (atNodeStart) {
      // Anchors, aliases, and explicit YAML tags (`!`, `!!merge`, `!<...>`)
      // always fall back to the full YAML AST pipeline.
      if (ch === '&' || ch === '*' || ch === '!') {
        return 'unsafe';
      }

      // Merge key `<<:` (block or flow mapping).
      if (ch === '<' && text[i + 1] === '<') {
        let k = i + 2;
        while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k += 1;
        if (
          text[k] === ':' &&
          (k + 1 === text.length ||
            text[k + 1] === ' ' ||
            text[k + 1] === '\t' ||
            flowDepth > 0)
        ) {
          return 'unsafe';
        }
      }

      // Opening quoted scalar.
      if (ch === "'" || ch === '"') {
        quote = ch;
        atNodeStart = false;
        continue;
      }

      // Block sequence indicator (`- ` or lone `-`) in block context.
      if (
        !isTopLevelValue &&
        flowDepth === 0 &&
        ch === '-' &&
        (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')
      ) {
        sawBlockSeqDash = true;
        atNodeStart = true;
        continue;
      }

      // Explicit mapping key indicator (`? `) in block context -> fallback.
      if (
        flowDepth === 0 &&
        ch === '?' &&
        (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')
      ) {
        return 'unsafe';
      }

      // Block scalar header (`|`, `>`, `|-`, `|+`, `|2`, etc.).
      if (flowDepth === 0 && (ch === '|' || ch === '>')) {
        if (!BLOCK_SCALAR_HEADER_RE.test(text.slice(i))) {
          return 'unsafe';
        }
        // `- key: |` on a single line shifts the mapping key's parent column
        // past the line's leading indent; fall back cleanly rather than guess.
        if (sawBlockSeqDash && sawBlockMappingColon) {
          return 'unsafe';
        }
        return 'block-scalar';
      }

      // Opening flow collection (`[` or `{`).
      if (ch === '[' || ch === '{') {
        flowDepth += 1;
        atNodeStart = true;
        continue;
      }
    }

    if (flowDepth > 0) {
      if (ch === '[' || ch === '{') {
        flowDepth += 1;
        atNodeStart = true;
        continue;
      }
      if (ch === ']' || ch === '}') {
        flowDepth -= 1;
        atNodeStart = false;
        continue;
      }
      if (ch === ',' || ch === ':') {
        atNodeStart = true;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        atNodeStart = false;
        continue;
      }
      atNodeStart = false;
      continue;
    }

    // Block context mapping colon (`: ` or `:\t` or `:` at EOL) begins a new value.
    if (
      ch === ':' &&
      (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')
    ) {
      sawBlockMappingColon = true;
      atNodeStart = true;
      continue;
    }

    atNodeStart = false;
  }

  if (quote !== null || flowDepth !== 0) {
    return 'unsafe';
  }
  return 'ok';
}

function matchTopLevelKeyLine(line: string): { key: string; rest: string } | null {
  const plain = TOP_LEVEL_PLAIN_KEY_RE.exec(line);
  if (plain) {
    if (YAML_PLAIN_KEYWORD_KEYS.has(plain[1].toLowerCase())) return null;
    return { key: plain[1], rest: plain[2] ?? '' };
  }
  const dbl = TOP_LEVEL_DOUBLE_QUOTED_KEY_RE.exec(line);
  if (dbl) return { key: dbl[1], rest: dbl[2] ?? '' };
  const sgl = TOP_LEVEL_SINGLE_QUOTED_KEY_RE.exec(line);
  if (sgl) return { key: sgl[1], rest: sgl[2] ?? '' };
  return null;
}

const MAX_SPLIT_CACHE_ENTRIES = 4;
const splitCacheRing: Array<{ yaml: string; result: SplitSharedYamlResult | null }> = [];

/**
 * Split a rendered YAML mapping into ordered contiguous top-level segments
 * in O(lines) without running full `yaml.parseDocument` on thousands of
 * managed proxies/rules.
 *
 * Adjacent non-managed keys are coalesced into single `'unmanaged'` segments
 * while preserving exact section order (including non-managed keys appearing
 * after `proxies`/`proxy-groups`/`rules`/`rule-providers`).
 *
 * Returns `null` whenever any anchor, alias, merge key, directive, document
 * marker, flow root, multiline flow/quote, duplicate top-level key, CRLF, or
 * unrecognized syntax is detected — signalling the caller to fall back to the
 * full YAML AST pipeline.
 */
export function splitSharedYamlSections(sharedYaml: string): SplitSharedYamlResult | null {
  for (let i = splitCacheRing.length - 1; i >= 0; i -= 1) {
    if (splitCacheRing[i].yaml === sharedYaml) {
      return splitCacheRing[i].result;
    }
  }
  const result = computeSplitSharedYamlSections(sharedYaml);
  if (splitCacheRing.length >= MAX_SPLIT_CACHE_ENTRIES) {
    splitCacheRing.shift();
  }
  splitCacheRing.push({ yaml: sharedYaml, result });
  return result;
}

function computeSplitSharedYamlSections(sharedYaml: string): SplitSharedYamlResult | null {
  if (sharedYaml.length === 0 || sharedYaml.includes('\r')) return null;

  interface RawSection {
    key: string;
    kind: TopLevelSegmentKind;
    startOffset: number;
    endOffset: number;
  }

  interface ActiveSection {
    key: string;
    kind: TopLevelSegmentKind;
    startOffset: number;
    lastContentEndOffset: number;
    canHaveZeroIndentSeq: boolean;
    inZeroIndentSeq: boolean;
  }

  const rawSections: RawSection[] = [];
  const seenKeys = new Set<string>();
  let blockScalarParentIndent: number | null = null;
  let pendingTriviaStartOffset: number | null = null;
  let current: ActiveSection | null = null;

  let pos = 0;
  const totalLen = sharedYaml.length;

  while (pos < totalLen) {
    const nlIdx = sharedYaml.indexOf('\n', pos);
    const lineEnd = nlIdx === -1 ? totalLen : nlIdx;
    const nextPos = nlIdx === -1 ? totalLen : nlIdx + 1;
    const line = sharedYaml.slice(pos, lineEnd);

    // 1. Inside an active block scalar (`|` / `>`): content lines more indented
    //    than the parent key (and blank lines) belong verbatim to `current`.
    if (blockScalarParentIndent !== null) {
      let spaces = 0;
      while (spaces < line.length && line[spaces] === ' ') spaces += 1;
      if (spaces === line.length) {
        // Purely whitespace/blank line stays inside the block scalar.
        current!.lastContentEndOffset = nextPos;
        pos = nextPos;
        continue;
      }
      if (line[spaces] === '\t') {
        // Tabs in blank line or indentation -> conservative fallback.
        if (line.trim() === '') {
          current!.lastContentEndOffset = nextPos;
          pos = nextPos;
          continue;
        }
        return null;
      }
      if (spaces > blockScalarParentIndent) {
        current!.lastContentEndOffset = nextPos;
        pos = nextPos;
        continue;
      }
      // Indentation dropped back to or below parent -> block scalar ended.
      blockScalarParentIndent = null;
    }

    // 2. Blank lines and comment-only lines go into pending trivia until we see
    //    whether the next content line continues `current` or starts a new key.
    let indent = 0;
    while (indent < line.length && line[indent] === ' ') indent += 1;
    if (indent === line.length || line[indent] === '#') {
      if (pendingTriviaStartOffset === null) pendingTriviaStartOffset = pos;
      pos = nextPos;
      continue;
    }
    if (line[indent] === '\t') {
      if (line.trim() === '') {
        if (pendingTriviaStartOffset === null) pendingTriviaStartOffset = pos;
        pos = nextPos;
        continue;
      }
      return null;
    }

    // 3. Column-0 content line.
    if (indent === 0) {
      // Zero-indent block sequence directly under a block mapping key (valid YAML 1.2).
      if (
        line[0] === '-' &&
        (line.length === 1 || line[1] === ' ' || line[1] === '\t')
      ) {
        if (current === null || !current.canHaveZeroIndentSeq) {
          return null;
        }
        const scan = scanLineForUnsafeYaml(line, false);
        if (scan === 'unsafe') return null;
        pendingTriviaStartOffset = null;
        current.inZeroIndentSeq = true;
        current.lastContentEndOffset = nextPos;
        if (scan === 'block-scalar') blockScalarParentIndent = 0;
        pos = nextPos;
        continue;
      }

      // Reject document markers (`---` / `...`), directives (`%`), flow roots,
      // anchors/aliases/tags at column 0, and explicit keys (`?`).
      if (
        line === '---' ||
        line.startsWith('--- ') ||
        line.startsWith('---\t') ||
        line === '...' ||
        line.startsWith('... ') ||
        line.startsWith('...\t')
      ) {
        return null;
      }

      const matched = matchTopLevelKeyLine(line);
      if (!matched) return null;

      const { key, rest } = matched;
      if (seenKeys.has(key)) return null;
      seenKeys.add(key);

      const scan = scanLineForUnsafeYaml(rest, true);
      if (scan === 'unsafe') return null;

      if (current !== null) {
        rawSections.push({
          key: current.key,
          kind: current.kind,
          startOffset: current.startOffset,
          endOffset: current.lastContentEndOffset,
        });
      }

      const startOffset = pendingTriviaStartOffset ?? pos;
      pendingTriviaStartOffset = null;
      const kind: TopLevelSegmentKind = MANAGED_KEY_SET.has(key)
        ? 'managed'
        : key === 'sub-rules'
          ? 'sub-rules'
          : 'unmanaged';

      current = {
        key,
        kind,
        startOffset,
        lastContentEndOffset: nextPos,
        canHaveZeroIndentSeq: scan !== 'block-scalar' && BLANK_OR_COMMENT_RE.test(rest),
        inZeroIndentSeq: false,
      };
      if (scan === 'block-scalar') blockScalarParentIndent = 0;
      pos = nextPos;
      continue;
    }

    // 4. Indented content line (`indent > 0`).
    if (current === null) return null;
    const scan = scanLineForUnsafeYaml(line.slice(indent), false);
    if (scan === 'unsafe') return null;

    pendingTriviaStartOffset = null;
    current.lastContentEndOffset = nextPos;
    if (!current.inZeroIndentSeq) {
      current.canHaveZeroIndentSeq = false;
    }
    if (scan === 'block-scalar') {
      blockScalarParentIndent = indent;
    }
    pos = nextPos;
  }

  if (current !== null) {
    rawSections.push({
      key: current.key,
      kind: current.kind,
      startOffset: current.startOffset,
      endOffset: current.lastContentEndOffset,
    });
  }

  if (rawSections.length === 0) return null;

  const trailingTrivia =
    pendingTriviaStartOffset !== null ? sharedYaml.slice(pendingTriviaStartOffset) : '';

  // Coalesce adjacent `'unmanaged'` sections into single segments so comments
  // and blank lines between adjacent non-managed keys stay in one AST.
  const segments: TopLevelYamlSegment[] = [];
  const segmentStartOffsets: number[] = [];
  const keyToSegmentIndex = new Map<string, number>();
  let hasManagedOrSubRules = false;

  for (const sec of rawSections) {
    if (sec.kind !== 'unmanaged') {
      hasManagedOrSubRules = true;
    }
    const lastIdx = segments.length - 1;
    const prev = lastIdx >= 0 ? segments[lastIdx] : undefined;
    if (sec.kind === 'unmanaged' && prev && prev.kind === 'unmanaged') {
      prev.raw = sharedYaml.slice(segmentStartOffsets[lastIdx], sec.endOffset);
      prev.keys.push(sec.key);
      keyToSegmentIndex.set(sec.key, lastIdx);
    } else {
      const idx = segments.length;
      segments.push({
        kind: sec.kind,
        keys: [sec.key],
        raw: sharedYaml.slice(sec.startOffset, sec.endOffset),
      });
      segmentStartOffsets.push(sec.startOffset);
      keyToSegmentIndex.set(sec.key, idx);
    }
  }

  return {
    segments,
    trailingTrivia,
    keyToSegmentIndex,
    hasManagedOrSubRules,
  };
}

const EMPTY_SHARED_METADATA: ValidatedSharedConfigMetadata = {
  ruleProviderBehaviors: new Map(),
  ruleProviderNames: new Set(),
  proxyNames: new Set(),
  groupNames: new Set(),
  providerNames: new Set(),
};

function appendYamlFragment(base: string, fragment: string): string {
  if (fragment === '') return base;
  if (base === '') return fragment;
  if (!base.endsWith('\n') && !fragment.startsWith('\n')) {
    return `${base}\n${fragment}`;
  }
  return `${base}${fragment}`;
}

function buildManagedAndSubRulesYaml(split: SplitSharedYamlResult): string {
  let out = '';
  for (const seg of split.segments) {
    if (seg.kind !== 'unmanaged') {
      out = appendYamlFragment(out, seg.raw);
    }
  }
  return out;
}

function serializeNewKeysBlock(entries: ReadonlyArray<[string, unknown]>): string {
  const doc = new Document({});
  for (const [key, value] of entries) {
    doc.set(key, value);
  }
  return doc.toString();
}

function validatePatchedHeader(
  allPatchedUnmanagedYaml: string,
  metadata: ValidatedSharedConfigMetadata,
  deviceLabel: string,
): void {
  if (allPatchedUnmanagedYaml.trim() === '') {
    return;
  }

  let parsedHeaderDoc: ReturnType<typeof parseBaseDocument>;
  try {
    parsedHeaderDoc = parseBaseDocument(allPatchedUnmanagedYaml);
  } catch (error) {
    throw patchIssue(
      error instanceof ConfigValidationError ? error.issue.code : 'device_patch_structure_invalid',
      `设备「${deviceLabel}」的补丁使配置结构非法：${
        error instanceof Error ? error.message : '未知结构错误'
      }`,
      error instanceof ConfigValidationError ? error.issue.path : 'base_patch',
    );
  }

  try {
    const headerRoot = parsedHeaderDoc.toJSON() as Record<string, unknown>;
    validateContextualRuleSetReferences(headerRoot, metadata.ruleProviderBehaviors);
  } catch (error) {
    throw patchIssue(
      'device_patch_final_invalid',
      `设备「${deviceLabel}」的补丁使最终配置校验失败：${
        error instanceof Error ? error.message : '未知校验错误'
      }`,
      'base_patch',
    );
  }
}

/**
 * Header-only fast path for `buildDeviceConfig`.
 *
 * Returns the patched, fully validated YAML string when eligible, or `null`
 * whenever a guardrail requires falling back to `buildDeviceConfigFull`.
 */
function tryBuildDeviceConfigHeaderOnly(
  sharedYaml: string,
  patch: PatchObject,
  deviceLabel: string,
  features: DeviceFeatures,
  options?: BuildDeviceConfigOptions,
): string | null {
  // Guardrail B5(b): Tailscale mutates managed sections (proxies, proxy-groups,
  // rules) and may satisfy cross-section sub-rule references → full pipeline.
  if (hasEnabledDeviceFeatures(features)) {
    return null;
  }

  // Guardrail B5(b): `sub-rules` is not in MANAGED_PATCH_KEYS and participates
  // in cross-section rule/policy/rule-set/DAG validation → full pipeline.
  if (Object.hasOwn(patch, 'sub-rules')) {
    return null;
  }

  // `mesh.tailscale.enable` controls whether `TAILSCALE` is valid in rules and
  // reserved across proxies/proxy-groups → full pipeline whenever patched.
  if (Object.hasOwn(patch, 'mesh')) {
    return null;
  }

  // Guardrail B5(a)-(b): order-independent O(lines) split; returns `null` on
  // anchors/aliases/merge keys/tags/multiline flow or quotes/duplicates/etc.
  const split = splitSharedYamlSections(sharedYaml);
  if (split === null) {
    return null;
  }

  // Obtain validated managed-section metadata (either injected, cached by
  // `validateFinalRenderedConfig` / previous device, or validated once now).
  let metadata = options?.sharedMetadata ?? getCachedValidatedSharedConfigMetadata(sharedYaml);
  if (!metadata) {
    // Cold validation strips unmanaged keys (including `mesh`), which would
    // evaluate `TAILSCALE` without the shared `mesh.tailscale.enable` flag.
    if (split.keyToSegmentIndex.has('mesh')) {
      return null;
    }
    const managedYaml = buildManagedAndSubRulesYaml(split);
    if (managedYaml === '') {
      metadata = EMPTY_SHARED_METADATA;
    } else {
      try {
        const managedDoc = parseBaseDocument(managedYaml);
        metadata = validateFinalRenderedConfigWithMetadata(managedYaml, managedDoc);
      } catch {
        // Managed sections or untouched sub-rules failed validation: fall back
        // to the full pipeline without caching so exact error precedence,
        // code, message, and path match legacy `buildDeviceConfigFull` 100%.
        return null;
      }
      recordValidatedSharedConfigMetadata(sharedYaml, metadata);
    }
  }

  const patchEntries = Object.entries(patch);

  // Fast empty-patch path: preserve `sharedYaml` byte-for-byte while still
  // validating the unmanaged header structure & contextual rule-set refs.
  if (patchEntries.length === 0) {
    let allUnmanaged = '';
    for (const seg of split.segments) {
      if (seg.kind === 'unmanaged') {
        allUnmanaged = appendYamlFragment(allUnmanaged, seg.raw);
      }
    }
    validatePatchedHeader(allUnmanaged, metadata, deviceLabel);
    return sharedYaml;
  }

  // Route each patch key either to its existing unmanaged segment (zero
  // duplicate keys, original order preserved) or to new trailing keys.
  const perSegmentEntries = new Map<number, Array<[string, unknown]>>();
  const newKeysEntries: Array<[string, unknown]> = [];

  for (const [key, value] of patchEntries) {
    const segIdx = split.keyToSegmentIndex.get(key);
    if (segIdx !== undefined) {
      const seg = split.segments[segIdx];
      if (seg.kind !== 'unmanaged') {
        // Defensive guard (assertValidDevicePatch + sub-rules check already
        // prevent this, but fail-closed to full pipeline if ever reached).
        return null;
      }
      const list = perSegmentEntries.get(segIdx);
      if (list) list.push([key, value]);
      else perSegmentEntries.set(segIdx, [[key, value]]);
    } else if (value !== null) {
      newKeysEntries.push([key, value]);
    }
  }

  const renderedSegments: string[] = new Array(split.segments.length);
  let allPatchedUnmanagedYaml = '';

  for (let i = 0; i < split.segments.length; i += 1) {
    const seg = split.segments[i];
    if (seg.kind !== 'unmanaged') {
      renderedSegments[i] = seg.raw;
      continue;
    }

    const entries = perSegmentEntries.get(i);
    if (!entries) {
      renderedSegments[i] = seg.raw;
      allPatchedUnmanagedYaml = appendYamlFragment(allPatchedUnmanagedYaml, seg.raw);
      continue;
    }

    const segDoc = parseDocument(seg.raw);
    if (segDoc.errors.length > 0) {
      return null;
    }
    applyPatchEntriesToDocument(segDoc, entries);

    if (isMap(segDoc.contents) && segDoc.contents.items.length === 0) {
      // Deleting every key in a segment would otherwise stringify as `{}\n`,
      // which cannot be concatenated with sibling block-mapping sections.
      renderedSegments[i] = '';
    } else {
      const renderedSeg = segDoc.toString();
      renderedSegments[i] = renderedSeg;
      allPatchedUnmanagedYaml = appendYamlFragment(allPatchedUnmanagedYaml, renderedSeg);
    }
  }

  const newKeysYaml = newKeysEntries.length > 0 ? serializeNewKeysBlock(newKeysEntries) : '';
  if (newKeysYaml !== '') {
    allPatchedUnmanagedYaml = appendYamlFragment(allPatchedUnmanagedYaml, newKeysYaml);
  }

  // If every single key in a header-only document was deleted, delegate to the
  // full pipeline so empty-mapping (`{}\n`) serialization & validation match.
  if (allPatchedUnmanagedYaml.trim() === '' && !split.hasManagedOrSubRules) {
    return null;
  }

  // Gate 2 (`parseBaseDocument`) + Gate 3 (`validateContextualRuleSetReferences`)
  // on the complete patched unmanaged header document.
  validatePatchedHeader(allPatchedUnmanagedYaml, metadata, deviceLabel);

  // Reassemble segments in exact original order, placing newly added keys
  // after the last section and before trailing EOF trivia.
  let out = '';
  for (const part of renderedSegments) {
    if (part === '') continue;
    out = appendYamlFragment(out, part);
  }
  if (newKeysYaml !== '') {
    out = appendYamlFragment(out, newKeysYaml);
  }
  if (split.trailingTrivia !== '') {
    out = appendYamlFragment(out, split.trailingTrivia);
  }
  return out;
}

/**
 * 设备渲染的**唯一**入口：静态校验 → 合并 → 结构校验 → 全量最终校验。
 *
 * 三道校验全部复用既有入口，本层不写新规则：
 *   1. {@link assertValidDevicePatch} —— 形状 / 管控键 / 尺寸深度（§3.2 1-3）；
 *   2. `parseBaseDocument` —— `/api/v1/base` 保存走的同一套结构校验：顶层必须是
 *      映射、禁 `<<` 合并键、各区块的 seq/map 形状（§3.2 4）；
 *   3. `validateFinalRenderedConfig` —— resolveConfig 对最终产物跑的 mihomo 全量
 *      校验：组类型/重名/DAG/规则策略目标（§3.3）。
 *
 * preflight 与设备渲染都调它，所以「设备产物合法」在整个系统里只有一个定义。
 */
export interface BuildDeviceConfigOptions {
  /** Pre-parsed shared YAML Document cloned per device to avoid repeated parsing. */
  sharedDoc?: ReturnType<typeof parseDocument>;
  /**
   * Optional pre-validated shared config metadata (e.g. from
   * `validateFinalRenderedConfigWithMetadata`). Allows the header-only fast
   * path to validate patched headers against shared rule-provider behaviors
   * without re-parsing untouched managed sections.
   */
  sharedMetadata?: ValidatedSharedConfigMetadata;
}

/**
 * Full-document reference implementation of `buildDeviceConfig`.
 *
 * Used automatically whenever header-only patching guardrails require a full
 * YAML AST pass (Tailscale features enabled, `sub-rules` patched, YAML
 * anchors/aliases/merge keys/exotic syntax, or invalid managed sections), and
 * exported for parity verification tests.
 */
export function buildDeviceConfigFull(
  sharedYaml: string,
  patch: unknown,
  deviceLabel: string,
  features: DeviceFeatures = DeviceFeaturesSchema.parse({}),
  options?: BuildDeviceConfigOptions,
): string {
  assertValidDevicePatch(patch, deviceLabel);

  const hasFeatures = hasEnabledDeviceFeatures(features);
  const patchEntries = Object.entries(patch);

  let withFeatures: string;
  if (patchEntries.length === 0 && !hasFeatures) {
    // Still verify sharedYaml parses cleanly before parseBaseDocument so
    // `device_patch_shared_unparsable` precedence matches `renderDevicePatchedYaml`.
    const doc = options?.sharedDoc ? options.sharedDoc : parseDocument(sharedYaml);
    if (doc.errors.length > 0) {
      throw patchIssue(
        'device_patch_shared_unparsable',
        '共享渲染产物不是合法 YAML，无法叠加设备补丁。',
        '$',
      );
    }
    withFeatures = sharedYaml;
  } else {
    const doc = options?.sharedDoc ? options.sharedDoc.clone() : parseDocument(sharedYaml);
    if (doc.errors.length > 0) {
      throw patchIssue(
        'device_patch_shared_unparsable',
        '共享渲染产物不是合法 YAML，无法叠加设备补丁。',
        '$',
      );
    }
    applyPatchEntriesToDocument(doc, patchEntries);
    if (hasFeatures) {
      emitDeviceFeaturesOnDocument(doc, features, deviceLabel);
    }
    withFeatures = doc.toString();
  }

  // parseBaseDocument 抛的 BaseParseError 本身就是 ConfigValidationError，但它的
  // 措辞是「base 怎么了」—— 设备场景要点名是哪台设备，否则用户在共享层保存被拦时
  // 完全不知道该去改哪台设备的补丁。
  let parsedDoc: ReturnType<typeof parseBaseDocument>;
  try {
    parsedDoc = parseBaseDocument(withFeatures);
  } catch (error) {
    throw patchIssue(
      error instanceof ConfigValidationError ? error.issue.code : 'device_patch_structure_invalid',
      `设备「${deviceLabel}」的补丁使配置结构非法：${
        error instanceof Error ? error.message : '未知结构错误'
      }`,
      error instanceof ConfigValidationError ? error.issue.path : 'base_patch',
    );
  }

  try {
    validateFinalRenderedConfig(withFeatures, parsedDoc);
  } catch (error) {
    throw patchIssue(
      'device_patch_final_invalid',
      `设备「${deviceLabel}」的补丁使最终配置校验失败：${
        error instanceof Error ? error.message : '未知校验错误'
      }`,
      'base_patch',
    );
  }

  return withFeatures;
}

export function buildDeviceConfig(
  sharedYaml: string,
  patch: unknown,
  deviceLabel: string,
  features: DeviceFeatures = DeviceFeaturesSchema.parse({}),
  options?: BuildDeviceConfigOptions,
): string {
  assertValidDevicePatch(patch, deviceLabel);

  const fastResult = tryBuildDeviceConfigHeaderOnly(
    sharedYaml,
    patch,
    deviceLabel,
    features,
    options,
  );
  if (fastResult !== null) {
    return fastResult;
  }

  return buildDeviceConfigFull(sharedYaml, patch, deviceLabel, features, options);
}

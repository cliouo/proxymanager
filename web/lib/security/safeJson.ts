import { types } from 'node:util';

/** Fixed internal error: persistence inputs must be inert JSON data. */
export const UNSAFE_JSON_VALUE_ERROR = '待持久化数据不是安全的 JSON 数据。';

const OMIT = Symbol('safe-json-omit');

const HIDDEN_TO_JSON_DESC: PropertyDescriptor = Object.assign(Object.create(null), {
  value: undefined,
  writable: true,
  enumerable: false,
  configurable: true,
});

const SHARED_DATA_DESC: PropertyDescriptor = Object.assign(Object.create(null), {
  value: undefined,
  writable: true,
  enumerable: true,
  configurable: true,
});

function dataValue(descriptor: PropertyDescriptor): unknown {
  if (Object.hasOwn(descriptor, 'get') || Object.hasOwn(descriptor, 'set')) {
    throw new Error(UNSAFE_JSON_VALUE_ERROR);
  }
  if (!Object.hasOwn(descriptor, 'value')) throw new Error(UNSAFE_JSON_VALUE_ERROR);
  return descriptor.value;
}

function isHardenedToJsonMarker(key: string, descriptor: PropertyDescriptor): boolean {
  return (
    key === 'toJSON' &&
    descriptor.enumerable === false &&
    Object.hasOwn(descriptor, 'value') &&
    !Object.hasOwn(descriptor, 'get') &&
    !Object.hasOwn(descriptor, 'set') &&
    descriptor.value === undefined
  );
}

/**
 * Verify that an array owns no extra non-index properties (except the
 * hardened non-enumerable `toJSON: undefined` marker) and no accessors.
 * When `ownNames.length === foundIndices + 1`, only `'length'` and the
 * already-verified index slots exist, so no extra scan or regex is needed.
 */
function assertNoUnexpectedArrayProps(
  value: unknown[],
  length: number,
  foundIndices: number,
): void {
  const ownNames = Object.getOwnPropertyNames(value);
  if (ownNames.length === foundIndices + 1) return;
  for (let idx = 0; idx < ownNames.length; idx += 1) {
    const key = ownNames[idx];
    if (key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) throw new Error(UNSAFE_JSON_VALUE_ERROR);
    if (isHardenedToJsonMarker(key, descriptor)) continue;
    dataValue(descriptor); // reject accessors even when non-enumerable
    if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length) {
      throw new Error(UNSAFE_JSON_VALUE_ERROR);
    }
  }
}

function assertCleanArrayHeader(value: unknown[]): number {
  if (Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Error(UNSAFE_JSON_VALUE_ERROR);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new Error(UNSAFE_JSON_VALUE_ERROR);
  }
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length = lengthDescriptor ? dataValue(lengthDescriptor) : undefined;
  if (!Number.isSafeInteger(length) || (length as number) < 0) {
    throw new Error(UNSAFE_JSON_VALUE_ERROR);
  }
  return length as number;
}

function cloneJsonData(value: unknown, stack: WeakSet<object>, arraySlot: boolean): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === undefined) return arraySlot ? null : OMIT;
  if (typeof value !== 'object') throw new Error(UNSAFE_JSON_VALUE_ERROR);
  if (types.isProxy(value)) throw new Error(UNSAFE_JSON_VALUE_ERROR);
  if (stack.has(value)) throw new Error(UNSAFE_JSON_VALUE_ERROR);
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const length = assertCleanArrayHeader(value);
      const out: unknown[] = new Array(length);
      // Shadow inherited Array/Object prototype hooks before serialization.
      Object.defineProperty(out, 'toJSON', HIDDEN_TO_JSON_DESC);
      let foundIndices = 0;
      for (let i = 0; i < length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        let cloned: unknown;
        if (descriptor) {
          foundIndices += 1;
          cloned = cloneJsonData(dataValue(descriptor), stack, true);
        } else {
          cloned = null; // JSON array holes serialize as null.
        }
        SHARED_DATA_DESC.value = cloned;
        Object.defineProperty(out, i, SHARED_DATA_DESC);
      }
      SHARED_DATA_DESC.value = undefined;
      assertNoUnexpectedArrayProps(value, length, foundIndices);
      return out;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(UNSAFE_JSON_VALUE_ERROR);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(UNSAFE_JSON_VALUE_ERROR);
    }
    const out = Object.create(null) as Record<string, unknown>;
    const ownNames = Object.getOwnPropertyNames(value);
    for (let i = 0; i < ownNames.length; i += 1) {
      const key = ownNames[i];
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || descriptor.enumerable !== true) {
        throw new Error(UNSAFE_JSON_VALUE_ERROR);
      }
      const cloned = cloneJsonData(dataValue(descriptor), stack, false);
      // `out` has null prototype, so direct property assignment cannot observe
      // any inherited setter or `__proto__` mutator.
      if (cloned !== OMIT) out[key] = cloned;
    }
    return out;
  } finally {
    stack.delete(value);
  }
}

function serializeJsonData(value: unknown, stack: WeakSet<object>, arraySlot: boolean): string | typeof OMIT {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (kind === 'undefined') return arraySlot ? 'null' : OMIT;
  if (kind !== 'object') throw new Error(UNSAFE_JSON_VALUE_ERROR);
  const obj = value as object;
  if (types.isProxy(obj)) throw new Error(UNSAFE_JSON_VALUE_ERROR);
  if (stack.has(obj)) throw new Error(UNSAFE_JSON_VALUE_ERROR);
  stack.add(obj);
  try {
    if (Array.isArray(obj)) {
      const length = assertCleanArrayHeader(obj);
      let foundIndices = 0;
      const parts = new Array<string>(length);
      for (let i = 0; i < length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(obj, i);
        if (descriptor) {
          foundIndices += 1;
          parts[i] = serializeJsonData(dataValue(descriptor), stack, true) as string;
        } else {
          parts[i] = 'null';
        }
      }
      assertNoUnexpectedArrayProps(obj, length, foundIndices);
      return `[${parts.join(',')}]`;
    }

    const prototype = Object.getPrototypeOf(obj);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(UNSAFE_JSON_VALUE_ERROR);
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw new Error(UNSAFE_JSON_VALUE_ERROR);
    }
    const ownNames = Object.getOwnPropertyNames(obj);
    let out = '{';
    let first = true;
    for (let i = 0; i < ownNames.length; i += 1) {
      const key = ownNames[i];
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      if (!descriptor || descriptor.enumerable !== true) {
        throw new Error(UNSAFE_JSON_VALUE_ERROR);
      }
      const serialized = serializeJsonData(dataValue(descriptor), stack, false);
      if (serialized === OMIT) continue;
      if (!first) out += ',';
      else first = false;
      out += `${JSON.stringify(key)}:${serialized}`;
    }
    return `${out}}`;
  } finally {
    stack.delete(obj);
  }
}

/** Clone inert JSON data without observing inherited hooks or accessors. */
export function safeJsonClone<T>(value: T): T {
  const cloned = cloneJsonData(value, new WeakSet(), false);
  if (cloned === OMIT) throw new Error(UNSAFE_JSON_VALUE_ERROR);
  return cloned as T;
}

/** Deterministic JSON serialization without observing inherited hooks or accessors. */
export function safeJsonStringify(value: unknown): string {
  const serialized = serializeJsonData(value, new WeakSet(), false);
  if (serialized === OMIT) throw new Error(UNSAFE_JSON_VALUE_ERROR);
  return serialized;
}

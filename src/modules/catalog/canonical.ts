import { createHash } from 'node:crypto';
import { CatalogValidationError } from './errors.js';

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalValue(
  value: unknown,
  field: string,
  stack: WeakSet<object>,
): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new CatalogValidationError(field);
    return JSON.stringify(value);
  }
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (typeof value !== 'object') throw new CatalogValidationError(field);
  if (stack.has(value)) throw new CatalogValidationError(field);
  stack.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) throw new CatalogValidationError(field);
        items.push(canonicalValue(value[index], field, stack));
      }
      return `[${items.join(',')}]`;
    }
    if (!isPlainObject(value)) throw new CatalogValidationError(field);
    const entries: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      entries.push(
        `${JSON.stringify(key)}:${canonicalValue(item, field, stack)}`,
      );
    }
    return `{${entries.join(',')}}`;
  } finally {
    stack.delete(value);
  }
}

export function canonicalJson(value: unknown, field: string): string {
  return canonicalValue(value, field, new WeakSet());
}

export function fingerprintOf(value: unknown, field: string): string {
  return createHash('sha256').update(canonicalJson(value, field)).digest('hex');
}

export function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) deepFreeze(item);
    return Object.freeze(value);
  }
  return value;
}

const sha256Pattern = /^[a-f0-9]{64}$/;

export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && sha256Pattern.test(value);
}

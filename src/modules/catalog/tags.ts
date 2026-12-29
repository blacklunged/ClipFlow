import { isPlainObject } from './canonical.js';
import { CatalogValidationError } from './errors.js';

// Tags answer "what is this material". Provenance is part of the value so the
// same namespace/value produced by an operator, a model or a rule stays
// distinguishable instead of being silently merged.
export type TagSource = 'operator' | 'model' | 'rule' | 'import';

export const TAG_SOURCES: readonly TagSource[] = [
  'operator',
  'model',
  'rule',
  'import',
];

export interface Tag {
  readonly namespace: string;
  readonly value: string;
  readonly source: TagSource;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly confidence: number | null;
}

export interface TagFilter {
  readonly namespace: string;
  readonly value?: string;
}

const namespacePattern = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function fail(field: string): never {
  throw new CatalogValidationError(field);
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) return fail(field);
  return value;
}

export function normalizeTagNamespace(value: unknown): string {
  const raw = text(value, 'namespace');
  const normalized = raw.trim().toLowerCase();
  if (!namespacePattern.test(normalized)) return fail('namespace');
  return normalized;
}

export function normalizeTagValue(value: unknown): string {
  const raw = text(value, 'value');
  const normalized = raw.trim().replace(/\s+/g, ' ');
  if (normalized.length > 128 || hasControlCharacters(normalized))
    return fail('value');
  return normalized;
}

function parseSource(value: unknown): TagSource {
  if (typeof value !== 'string' || !TAG_SOURCES.includes(value as TagSource))
    return fail('source');
  return value as TagSource;
}

function parseConfidence(value: unknown, source: TagSource): number | null {
  if (value === undefined || value === null) {
    if (source === 'model') return fail('confidence');
    return null;
  }
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  )
    return fail('confidence');
  if (source !== 'model' && source !== 'rule') return fail('confidence');
  return value;
}

function parseIsoTimestamp(value: unknown): string {
  const raw = text(value, 'createdAt');
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return fail('createdAt');
  return new Date(parsed).toISOString();
}

export function parseTag(input: unknown): Tag {
  if (!isPlainObject(input)) return fail('tag');
  const namespace = normalizeTagNamespace(input.namespace);
  const value = normalizeTagValue(input.value);
  const source = parseSource(input.source);
  const createdBy = text(input.createdBy, 'createdBy');
  const createdAt = parseIsoTimestamp(input.createdAt);
  const confidence = parseConfidence(input.confidence, source);
  return Object.freeze({
    namespace,
    value,
    source,
    createdBy,
    createdAt,
    confidence,
  });
}

// Identity is namespace/value only. Source and confidence describe provenance,
// so re-applying the same tag stays idempotent across operators and models.
export function tagIdentityKey(tag: Pick<Tag, 'namespace' | 'value'>): string {
  return `${normalizeTagNamespace(tag.namespace)}:${normalizeTagValue(tag.value)}`;
}

export interface TagDedupeResult {
  readonly tags: readonly Tag[];
  readonly reused: boolean;
}

export function dedupeTags(
  existing: readonly Tag[],
  incoming: readonly Tag[],
): TagDedupeResult {
  const byKey = new Map<string, Tag>();
  for (const tag of [...existing, ...incoming]) {
    const key = tagIdentityKey(tag);
    if (!byKey.has(key)) byKey.set(key, tag);
  }
  const tags = Object.freeze([...byKey.values()]);
  const reused =
    tags.length === existing.length &&
    incoming.length > 0 &&
    incoming.every((tag) =>
      existing.some((item) => tagIdentityKey(item) === tagIdentityKey(tag)),
    );
  return { tags, reused };
}

export function matchesTagFilter(
  tags: readonly Tag[],
  filter: TagFilter,
): boolean {
  const namespace = normalizeTagNamespace(filter.namespace);
  const value =
    filter.value === undefined ? null : normalizeTagValue(filter.value);
  return tags.some(
    (tag) =>
      normalizeTagNamespace(tag.namespace) === namespace &&
      (value === null || normalizeTagValue(tag.value) === value),
  );
}

// An automatic suggestion (model/rule/import) never starts a costly run on its
// own. Only an explicit operator action is allowed to trigger expensive work.
export function mayTriggerExpensiveRun(tag: Pick<Tag, 'source'>): boolean {
  return tag.source === 'operator';
}

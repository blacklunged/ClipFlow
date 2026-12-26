import { createHash } from 'node:crypto';

export const TRANSCRIPT_CACHE_KEY_VERSION = 'transcript-cache-key-v1';

export interface TranscriptTimeRange {
  readonly startMs: number;
  readonly endMs: number;
}

export interface TranscriptAsrParameterMap {
  readonly [key: string]: TranscriptAsrParameterValue;
}

export type TranscriptAsrParameterValue =
  | string
  | number
  | boolean
  | null
  | readonly TranscriptAsrParameterValue[]
  | TranscriptAsrParameterMap;

export interface TranscriptAsrIdentity {
  readonly provider: string;
  readonly endpoint: string;
  readonly model: string;
  /** Provider request parameters that can change the returned transcript. */
  readonly options: Readonly<Record<string, TranscriptAsrParameterValue>>;
}

export interface TranscriptCacheIdentity {
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  /** Stable reference to the complete source audio track, not a scene excerpt. */
  readonly audioRef: string;
  readonly trackIndex: number;
  readonly streamIndex: number;
  readonly language: string;
  readonly contractVersion: string;
  readonly normalizationVersion: string;
  readonly asr: TranscriptAsrIdentity;
}

export type TranscriptAsrResultState = 'complete' | 'partial' | 'empty';

export interface TranscriptCacheRecord {
  readonly id: string;
  readonly cacheKey: string;
  /** Absolute source intervals whose audio has already been processed. */
  readonly coverage: readonly TranscriptTimeRange[];
  readonly resultState: TranscriptAsrResultState;
}

export interface TranscriptCoverageLookupInput {
  readonly identity: TranscriptCacheIdentity;
  readonly intervals: readonly TranscriptTimeRange[];
  readonly records: readonly TranscriptCacheRecord[];
}

export interface TranscriptCoverageLookupResult {
  readonly cacheKey: string;
  readonly cacheHit: boolean;
  readonly requestedIntervals: readonly TranscriptTimeRange[];
  readonly coveredIntervals: readonly TranscriptTimeRange[];
  readonly missingIntervals: readonly TranscriptTimeRange[];
  readonly matchingRecords: readonly TranscriptCacheRecord[];
}

export type TranscriptCoverageErrorCode =
  | 'INVALID_CACHE_IDENTITY'
  | 'INVALID_COVERAGE_REQUEST'
  | 'INVALID_CACHE_RECORD';

export class TranscriptCoverageError extends Error {
  readonly name = 'TranscriptCoverageError';

  constructor(
    readonly code: TranscriptCoverageErrorCode,
    readonly field?: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(code);
  }
}

interface ValidatedIdentity {
  readonly sourceArtifactId: string;
  readonly sourceSha256: string;
  readonly audioRef: string;
  readonly trackIndex: number;
  readonly streamIndex: number;
  readonly language: string;
  readonly contractVersion: string;
  readonly normalizationVersion: string;
  readonly asr: {
    readonly provider: string;
    readonly endpoint: string;
    readonly model: string;
    readonly options: Readonly<Record<string, TranscriptAsrParameterValue>>;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isParameterMap(value: unknown): value is TranscriptAsrParameterMap {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(
  code: TranscriptCoverageErrorCode,
  field: string,
  details?: Readonly<Record<string, unknown>>,
): never {
  throw new TranscriptCoverageError(code, field, details);
}

function identityField(field: string, prefix: string): string {
  return prefix ? `${prefix}.${field}` : field;
}

function requiredString(value: unknown, field: string, prefix: string): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    invalid('INVALID_CACHE_IDENTITY', identityField(field, prefix));
  return value;
}

const dangerousCredentialSegments = new Set([
  'auth',
  'authorization',
  'authentication',
  'credential',
  'credentials',
  'key',
  'passwd',
  'password',
  'secret',
  'token',
]);

const dangerousCredentialCompounds = new Set([
  'apikey',
  'authkey',
  'accesskey',
  'privatekey',
  'secretkey',
  'clientsecret',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
]);

function credentialKeySegments(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((segment) => segment.length > 0);
}

function isDangerousCredentialKey(key: string): boolean {
  const segments = credentialKeySegments(key);
  if (segments.some((segment) => dangerousCredentialSegments.has(segment)))
    return true;
  return dangerousCredentialCompounds.has(segments.join(''));
}

function rejectSensitiveQueryParameters(value: string, field: string): void {
  const queryStart = value.indexOf('?');
  if (queryStart === -1) return;
  const queryEnd = value.indexOf('#', queryStart + 1);
  const query = value.slice(
    queryStart + 1,
    queryEnd === -1 ? undefined : queryEnd,
  );
  for (const part of query.split(/[&;]/)) {
    if (part.length === 0) continue;
    const rawKey = part.split('=', 1)[0] ?? '';
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replaceAll('+', ' '));
    } catch {
      // Invalid percent encoding remains part of the opaque value.
    }
    if (isDangerousCredentialKey(key)) invalid('INVALID_CACHE_IDENTITY', field);
  }
}

function rejectCredentialLikeValue(value: string, field: string): void {
  if (/(?:^|[\s:="'`])(?:bearer|basic|token)\s+\S+/i.test(value))
    invalid('INVALID_CACHE_IDENTITY', field);
  const assignments = /(?<![a-z0-9_.-])["'`]?([a-z0-9_.-]+)["'`]?\s*[=:]/gi;
  for (const match of value.matchAll(assignments)) {
    if (match[1] && isDangerousCredentialKey(match[1]))
      invalid('INVALID_CACHE_IDENTITY', field);
  }
  if (value.includes('://')) {
    let url: URL | undefined;
    try {
      url = new URL(value);
    } catch {
      // Non-URL references are opaque and need no URL parsing.
    }
    if (url && (url.username.length > 0 || url.password.length > 0))
      invalid('INVALID_CACHE_IDENTITY', field);
  }
  rejectSensitiveQueryParameters(value, field);
}

function credentialSafeString(
  value: unknown,
  field: string,
  prefix: string,
): string {
  const result = requiredString(value, field, prefix);
  rejectCredentialLikeValue(result, identityField(field, prefix));
  return result;
}

function endpoint(value: unknown, provider: string, prefix: string): string {
  const field = identityField('asr.endpoint', prefix);
  const result = credentialSafeString(value, 'asr.endpoint', prefix);
  if (provider === 'clipyyy' && result === 'clipyyy.transcribe') return result;
  try {
    const url = new URL(result);
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      invalid('INVALID_CACHE_IDENTITY', field);
  } catch {
    invalid('INVALID_CACHE_IDENTITY', field);
  }
  return result;
}

function sourceSha256(value: unknown, prefix: string): string {
  const sha256 = requiredString(value, 'sourceSha256', prefix);
  if (!/^[a-f0-9]{64}$/.test(sha256))
    invalid('INVALID_CACHE_IDENTITY', identityField('sourceSha256', prefix));
  return sha256;
}

function trackIndex(
  value: unknown,
  field: 'trackIndex' | 'streamIndex',
  prefix: string,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    invalid('INVALID_CACHE_IDENTITY', identityField(field, prefix));
  return value;
}

function canonicalParameter(
  value: unknown,
  field: string,
  seen: WeakSet<object>,
): TranscriptAsrParameterValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      invalid('INVALID_CACHE_IDENTITY', field, { reason: 'non_finite' });
    if (Number.isInteger(value) && !Number.isSafeInteger(value))
      invalid('INVALID_CACHE_IDENTITY', field, { reason: 'unsafe_integer' });
    return value;
  }
  if (typeof value !== 'object')
    invalid('INVALID_CACHE_IDENTITY', field, { reason: 'unsupported_value' });
  if (seen.has(value))
    invalid('INVALID_CACHE_IDENTITY', field, { reason: 'circular_value' });

  seen.add(value);
  try {
    if (Array.isArray(value))
      return value.map((item, index) =>
        canonicalParameter(item, `${field}.${index}`, seen),
      );

    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null)
      invalid('INVALID_CACHE_IDENTITY', field, {
        reason: 'unsupported_object',
      });
    const entries: Array<[string, TranscriptAsrParameterValue]> = [];
    for (const key of Object.keys(value).sort()) {
      if (key.length === 0)
        invalid('INVALID_CACHE_IDENTITY', `${field}.${key}`, {
          reason: 'empty_key',
        });
      entries.push([
        key,
        canonicalParameter(
          (value as Record<string, unknown>)[key],
          `${field}.${key}`,
          seen,
        ),
      ]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

function canonicalOptions(
  value: unknown,
  prefix: string,
): Readonly<Record<string, TranscriptAsrParameterValue>> {
  const field = identityField('asr.options', prefix);
  if (!isRecord(value)) invalid('INVALID_CACHE_IDENTITY', field);
  const normalized = canonicalParameter(value, field, new WeakSet<object>());
  if (!isParameterMap(normalized)) invalid('INVALID_CACHE_IDENTITY', field);
  return normalized;
}

function rejectSensitiveOptions(value: unknown, field: string): void {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries())
      rejectSensitiveOptions(item, `${field}.${index}`);
    return;
  }
  if (typeof value === 'string') {
    rejectCredentialLikeValue(value, field);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (isDangerousCredentialKey(key))
      invalid('INVALID_CACHE_IDENTITY', `${field}.${key}`);
    rejectSensitiveOptions(item, `${field}.${key}`);
  }
}

function validateIdentity(value: unknown, prefix: string): ValidatedIdentity {
  if (!isRecord(value)) invalid('INVALID_CACHE_IDENTITY', prefix || 'identity');
  const asrValue = value.asr;
  const asrField = identityField('asr', prefix);
  if (!isRecord(asrValue)) invalid('INVALID_CACHE_IDENTITY', asrField);
  const options = canonicalOptions(asrValue.options, prefix);
  rejectSensitiveOptions(options, identityField('asr.options', prefix));

  const provider = credentialSafeString(
    asrValue.provider,
    'asr.provider',
    prefix,
  );
  return {
    sourceArtifactId: credentialSafeString(
      value.sourceArtifactId,
      'sourceArtifactId',
      prefix,
    ),
    sourceSha256: sourceSha256(value.sourceSha256, prefix),
    audioRef: credentialSafeString(value.audioRef, 'audioRef', prefix),
    trackIndex: trackIndex(value.trackIndex, 'trackIndex', prefix),
    streamIndex: trackIndex(value.streamIndex, 'streamIndex', prefix),
    language: credentialSafeString(value.language, 'language', prefix),
    contractVersion: credentialSafeString(
      value.contractVersion,
      'contractVersion',
      prefix,
    ),
    normalizationVersion: credentialSafeString(
      value.normalizationVersion,
      'normalizationVersion',
      prefix,
    ),
    asr: {
      provider,
      endpoint: endpoint(asrValue.endpoint, provider, prefix),
      model: credentialSafeString(asrValue.model, 'asr.model', prefix),
      options,
    },
  };
}

function cacheKeyFor(identity: ValidatedIdentity): string {
  const payload = {
    cacheKeyVersion: TRANSCRIPT_CACHE_KEY_VERSION,
    source: {
      artifactId: identity.sourceArtifactId,
      sha256: identity.sourceSha256,
    },
    audio: {
      ref: identity.audioRef,
      trackIndex: identity.trackIndex,
      streamIndex: identity.streamIndex,
    },
    language: identity.language,
    versions: {
      contract: identity.contractVersion,
      normalization: identity.normalizationVersion,
    },
    asr: identity.asr,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function buildTranscriptCacheKey(
  input: TranscriptCacheIdentity,
): string {
  return cacheKeyFor(validateIdentity(input, ''));
}

function validateTimeRange(
  value: unknown,
  field: string,
  code: TranscriptCoverageErrorCode,
): TranscriptTimeRange {
  if (!isRecord(value)) invalid(code, field);
  const { startMs, endMs } = value;
  if (
    typeof startMs !== 'number' ||
    !Number.isSafeInteger(startMs) ||
    startMs < 0
  )
    invalid(code, `${field}.startMs`, { value: startMs });
  if (typeof endMs !== 'number' || !Number.isSafeInteger(endMs) || endMs < 0)
    invalid(code, `${field}.endMs`, { value: endMs });
  if (endMs <= startMs)
    invalid(code, field, { startMs, endMs, reason: 'empty_interval' });
  return { startMs, endMs };
}

function validateRequestIntervals(value: unknown): TranscriptTimeRange[] {
  if (!Array.isArray(value)) invalid('INVALID_COVERAGE_REQUEST', 'intervals');
  return value.map((range, index) =>
    validateTimeRange(range, `intervals.${index}`, 'INVALID_COVERAGE_REQUEST'),
  );
}

function validateResultState(
  value: unknown,
  field: string,
): TranscriptAsrResultState {
  if (value !== 'complete' && value !== 'partial' && value !== 'empty')
    invalid('INVALID_CACHE_RECORD', field, { value });
  return value;
}

function validateRecords(value: unknown): TranscriptCacheRecord[] {
  if (!Array.isArray(value)) invalid('INVALID_CACHE_RECORD', 'records');
  return value.map((item, index) => {
    const field = `records.${index}`;
    if (!isRecord(item)) invalid('INVALID_CACHE_RECORD', field);
    if (typeof item.id !== 'string' || item.id.trim().length === 0)
      invalid('INVALID_CACHE_RECORD', `${field}.id`);
    if (typeof item.cacheKey !== 'string' || item.cacheKey.trim().length === 0)
      invalid('INVALID_CACHE_RECORD', `${field}.cacheKey`);
    if (!Array.isArray(item.coverage))
      invalid('INVALID_CACHE_RECORD', `${field}.coverage`);
    const coverage = item.coverage.map((range, coverageIndex) =>
      validateTimeRange(
        range,
        `${field}.coverage.${coverageIndex}`,
        'INVALID_CACHE_RECORD',
      ),
    );
    return {
      id: item.id,
      cacheKey: item.cacheKey,
      coverage,
      resultState: validateResultState(
        item.resultState,
        `${field}.resultState`,
      ),
    };
  });
}

function mergeIntervals(
  intervals: readonly TranscriptTimeRange[],
): TranscriptTimeRange[] {
  const sorted = [...intervals].sort(
    (left, right) => left.startMs - right.startMs || left.endMs - right.endMs,
  );
  const merged: Array<{ startMs: number; endMs: number }> = [];
  for (const interval of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || interval.startMs > previous.endMs) {
      merged.push({ ...interval });
      continue;
    }
    if (interval.endMs > previous.endMs) previous.endMs = interval.endMs;
  }
  return merged;
}

function intersectIntervals(
  left: readonly TranscriptTimeRange[],
  right: readonly TranscriptTimeRange[],
): TranscriptTimeRange[] {
  const result: TranscriptTimeRange[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftRange = left[leftIndex];
    const rightRange = right[rightIndex];
    if (!leftRange || !rightRange) break;
    const startMs = Math.max(leftRange.startMs, rightRange.startMs);
    const endMs = Math.min(leftRange.endMs, rightRange.endMs);
    if (startMs < endMs) result.push({ startMs, endMs });
    if (leftRange.endMs <= rightRange.endMs) leftIndex += 1;
    else rightIndex += 1;
  }
  return result;
}

function subtractIntervals(
  requested: readonly TranscriptTimeRange[],
  covered: readonly TranscriptTimeRange[],
): TranscriptTimeRange[] {
  const missing: TranscriptTimeRange[] = [];
  for (const request of requested) {
    let cursorMs = request.startMs;
    for (const coverage of covered) {
      if (coverage.endMs <= cursorMs) continue;
      if (coverage.startMs >= request.endMs) break;
      if (coverage.startMs > cursorMs)
        missing.push({
          startMs: cursorMs,
          endMs: Math.min(coverage.startMs, request.endMs),
        });
      cursorMs = Math.max(cursorMs, coverage.endMs);
      if (cursorMs >= request.endMs) break;
    }
    if (cursorMs < request.endMs)
      missing.push({ startMs: cursorMs, endMs: request.endMs });
  }
  return missing;
}

function compareRecords(
  left: TranscriptCacheRecord,
  right: TranscriptCacheRecord,
): number {
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

export function lookupTranscriptCoverage(
  input: TranscriptCoverageLookupInput,
): TranscriptCoverageLookupResult {
  if (!isRecord(input)) invalid('INVALID_COVERAGE_REQUEST', 'input');
  const identity = validateIdentity(input.identity, 'identity');
  const cacheKey = cacheKeyFor(identity);
  const requested = mergeIntervals(validateRequestIntervals(input.intervals));
  const matchingRecords = validateRecords(input.records)
    .filter((record) => record.cacheKey === cacheKey)
    .map((record) => ({
      ...record,
      coverage: mergeIntervals(record.coverage),
    }))
    .sort(compareRecords);
  const available = mergeIntervals(
    matchingRecords.flatMap((record) => record.coverage),
  );
  const covered = intersectIntervals(requested, available);

  return {
    cacheKey,
    cacheHit: matchingRecords.length > 0,
    requestedIntervals: requested,
    coveredIntervals: covered,
    missingIntervals: subtractIntervals(requested, covered),
    matchingRecords,
  };
}

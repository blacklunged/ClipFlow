import { RecipeValidationError, UnprovenBreakError } from './errors.js';

// Pause policy separates comedic timing, long service pauses and replica or
// scene breaks so genres never share one blanket rule for silence.
export type PausePolicy =
  'preserve-comedic' | 'trim-service-pauses' | 'preserve-natural';

export const PAUSE_POLICIES: readonly PausePolicy[] = [
  'preserve-comedic',
  'trim-service-pauses',
  'preserve-natural',
];

export type PauseKind = 'comedic' | 'service' | 'replica-break';

// Thresholds are integers in milliseconds. They are configurable per recipe so
// B04 fixtures calibrate the numbers without changing the contract.
export interface PausePolicyThresholds {
  readonly comedicMaxMs: number;
  readonly serviceMinMs: number;
  readonly replicaBreakMaxMs: number;
}

export interface SpeechSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface ClassifiedPause {
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly kind: PauseKind;
  readonly provenBoundary: boolean;
  readonly reason: string;
}

export interface PausePolicyResult {
  readonly trimmed: readonly ClassifiedPause[];
  readonly preserved: readonly ClassifiedPause[];
}

function fail(field: string): never {
  throw new RecipeValidationError(field);
}

function isPausePolicy(value: unknown): value is PausePolicy {
  return (
    typeof value === 'string' &&
    (PAUSE_POLICIES as readonly string[]).includes(value)
  );
}

function positiveThreshold(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) fail(field);
  return value as number;
}

function validateThresholds(value: unknown): PausePolicyThresholds {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail('thresholds');
  const raw = value as Record<string, unknown>;
  const comedicMaxMs = positiveThreshold(raw.comedicMaxMs, 'comedicMaxMs');
  const serviceMinMs = positiveThreshold(raw.serviceMinMs, 'serviceMinMs');
  const replicaBreakMaxMs = positiveThreshold(
    raw.replicaBreakMaxMs,
    'replicaBreakMaxMs',
  );
  if (serviceMinMs < comedicMaxMs) fail('serviceMinMs');
  return { comedicMaxMs, serviceMinMs, replicaBreakMaxMs };
}

const SENTENCE_TERMINATORS = [
  '.',
  '!',
  '?',
  '\u2026',
  '\u3002',
  '\uff01',
  '\uff1f',
];

// A proven boundary is an explicit sentence terminator at the end of the
// previous segment. Anything else is treated as an intra-replica gap.
export function hasProvenBoundary(text: string): boolean {
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) return false;
  const last = trimmed.at(-1);
  if (last === undefined) return false;
  return SENTENCE_TERMINATORS.includes(last);
}

function validateSegments(value: unknown): SpeechSegment[] {
  if (!Array.isArray(value) || value.length === 0) fail('segments');
  const segments: SpeechSegment[] = [];
  let previousEnd = -1;
  for (const [index, item] of value.entries()) {
    const field = `segments.${index}`;
    if (item === null || typeof item !== 'object' || Array.isArray(item))
      fail(field);
    const raw = item as Record<string, unknown>;
    if (
      !Number.isSafeInteger(raw.startMs) ||
      (raw.startMs as number) < 0 ||
      !Number.isSafeInteger(raw.endMs) ||
      (raw.endMs as number) <= (raw.startMs as number) ||
      (raw.startMs as number) < previousEnd ||
      typeof raw.text !== 'string' ||
      raw.text.trim().length === 0
    )
      fail(field);
    segments.push({
      startMs: raw.startMs as number,
      endMs: raw.endMs as number,
      text: raw.text,
    });
    previousEnd = raw.endMs as number;
  }
  return segments;
}

// Classify the gaps between speech segments. A gap is a service pause when it
// reaches the recipe service threshold or exceeds the per-kind ceiling; a short
// gap after a proven sentence boundary is a replica break; everything else is
// comedic timing inside a replica.
export function classifyPauses(
  segments: readonly SpeechSegment[],
  thresholds: PausePolicyThresholds,
): ClassifiedPause[] {
  const validated = validateSegments(segments);
  const resolved = validateThresholds(thresholds);
  const pauses: ClassifiedPause[] = [];
  for (let index = 0; index < validated.length - 1; index += 1) {
    const previous = validated[index] as SpeechSegment;
    const next = validated[index + 1] as SpeechSegment;
    const durationMs = next.startMs - previous.endMs;
    if (durationMs <= 0) continue;
    const provenBoundary = hasProvenBoundary(previous.text);
    let kind: PauseKind;
    let reason: string;
    if (durationMs >= resolved.serviceMinMs) {
      kind = 'service';
      reason = 'long-service-gap';
    } else if (provenBoundary) {
      if (durationMs > resolved.replicaBreakMaxMs) {
        kind = 'service';
        reason = 'long-boundary-gap';
      } else {
        kind = 'replica-break';
        reason = 'sentence-boundary';
      }
    } else {
      if (durationMs > resolved.comedicMaxMs) {
        kind = 'service';
        reason = 'long-intra-replica-gap';
      } else {
        kind = 'comedic';
        reason = 'within-replica';
      }
    }
    pauses.push({
      startMs: previous.endMs,
      endMs: next.startMs,
      durationMs,
      kind,
      provenBoundary,
      reason,
    });
  }
  return pauses;
}

// Apply a recipe policy to classified pauses. Stand-up preserves comedic
// timing, reality trims long service pauses but rejects an unproven
// intra-replica cut, and series preserves natural pacing.
export function applyPausePolicy(
  policy: PausePolicy,
  pauses: readonly ClassifiedPause[],
): PausePolicyResult {
  if (!isPausePolicy(policy)) fail('policy');
  const trimmed: ClassifiedPause[] = [];
  const preserved: ClassifiedPause[] = [];
  for (const pause of pauses) {
    if (policy === 'trim-service-pauses' && pause.kind === 'service') {
      if (!pause.provenBoundary) throw new UnprovenBreakError(pause.startMs);
      trimmed.push(pause);
      continue;
    }
    preserved.push(pause);
  }
  return { trimmed, preserved };
}

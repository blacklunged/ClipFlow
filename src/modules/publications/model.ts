export const PUBLICATION_STATES = [
  'scheduled',
  'uploading',
  'processing',
  'published',
  'failed',
  'reconcile_required',
  'restricted',
] as const;

export type PublicationState = (typeof PUBLICATION_STATES)[number];

export const OCCUPYING_PUBLICATION_STATES: readonly PublicationState[] = [
  'scheduled',
  'uploading',
  'processing',
  'published',
  'reconcile_required',
];

export interface Publication {
  readonly id: string;
  readonly accountId: string;
  readonly clipVersionId: string;
  readonly overrideId: string | null;
  readonly state: PublicationState;
  readonly scheduledAtUtc: string;
  readonly timezone: string;
  readonly externalVideoId: string | null;
  readonly publishedAtUtc?: string | null;
  readonly createRevision: number;
  readonly scheduleRevision: number;
}

export interface PublicationOverride {
  readonly id: string;
  readonly clipVersionId: string;
  readonly accountIds: readonly string[];
  readonly actorId: string;
  readonly reason: string;
  readonly confirmedRisk: true;
  readonly createdAtUtc: string;
}

export interface PublicationAttempt {
  readonly id: string;
  readonly publicationId: string;
  readonly attemptNo: number;
  readonly state:
    | 'started'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'reconcile_required';
  readonly externalVideoId: string | null;
  readonly finishedAtUtc: string | null;
}

export type PublicationErrorCode =
  | 'INVALID_PUBLICATION'
  | 'INVALID_TRANSITION'
  | 'DUPLICATE_PUBLICATION'
  | 'OVERRIDE_REQUIRED'
  | 'INVALID_OVERRIDE'
  | 'SCHEDULE_LOCKED'
  | 'ATTEMPT_CONFLICT'
  | 'RECONCILIATION_REQUIRED';

export class PublicationDomainError extends Error {
  constructor(
    readonly code: PublicationErrorCode,
    readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function requireIdentifier(value: string, field: string): void {
  if (!identifier.test(value))
    throw new PublicationDomainError('INVALID_PUBLICATION', field);
}

function requireUtc(value: string, field: string): void {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || !value.endsWith('Z'))
    throw new PublicationDomainError('INVALID_PUBLICATION', field);
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isOccupying(state: PublicationState): boolean {
  return OCCUPYING_PUBLICATION_STATES.includes(state);
}

export function validateOverride(input: {
  id: string;
  clipVersionId: string;
  accountIds: readonly string[];
  actorId: string;
  reason: string;
  confirmedRisk: boolean;
  createdAtUtc: string;
}): PublicationOverride {
  requireIdentifier(input.id, 'override.id');
  requireIdentifier(input.clipVersionId, 'override.clipVersionId');
  requireIdentifier(input.actorId, 'override.actorId');
  requireUtc(input.createdAtUtc, 'override.createdAtUtc');
  const reason = input.reason.trim();
  if (
    reason.length === 0 ||
    reason.length > 2000 ||
    hasControlCharacters(reason)
  )
    throw new PublicationDomainError('INVALID_OVERRIDE', 'reason');
  if (!input.confirmedRisk)
    throw new PublicationDomainError('INVALID_OVERRIDE', 'confirmedRisk');
  const accountIds = [...new Set(input.accountIds)].sort();
  if (
    accountIds.length === 0 ||
    accountIds.some((accountId) => !identifier.test(accountId))
  )
    throw new PublicationDomainError('INVALID_OVERRIDE', 'accountIds');
  return {
    id: input.id,
    clipVersionId: input.clipVersionId,
    accountIds,
    actorId: input.actorId,
    reason,
    confirmedRisk: true,
    createdAtUtc: input.createdAtUtc,
  };
}

export type DuplicateDecision =
  | { readonly allowed: true; readonly overrideId: string | null }
  | {
      readonly allowed: false;
      readonly code: 'DUPLICATE_PUBLICATION' | 'OVERRIDE_REQUIRED';
    };

export function decideDuplicate(input: {
  clipVersionId: string;
  accountId: string;
  existing: readonly Publication[];
  override?: PublicationOverride;
}): DuplicateDecision {
  requireIdentifier(input.clipVersionId, 'clipVersionId');
  requireIdentifier(input.accountId, 'accountId');
  const occupying = input.existing.filter(
    (publication) =>
      publication.clipVersionId === input.clipVersionId &&
      isOccupying(publication.state),
  );
  if (
    occupying.some((publication) => publication.accountId === input.accountId)
  )
    return { allowed: false, code: 'DUPLICATE_PUBLICATION' };
  if (occupying.length === 0) return { allowed: true, overrideId: null };
  const override = input.override;
  if (
    !override ||
    override.clipVersionId !== input.clipVersionId ||
    !override.accountIds.includes(input.accountId)
  )
    return { allowed: false, code: 'OVERRIDE_REQUIRED' };
  return { allowed: true, overrideId: override.id };
}

const transitions: Record<PublicationState, readonly PublicationState[]> = {
  scheduled: ['uploading', 'failed', 'restricted'],
  uploading: [
    'processing',
    'published',
    'failed',
    'reconcile_required',
    'restricted',
  ],
  processing: ['published', 'failed', 'reconcile_required', 'restricted'],
  published: ['restricted'],
  failed: ['uploading', 'restricted'],
  reconcile_required: ['processing', 'published', 'failed', 'restricted'],
  restricted: [],
};

export function transitionPublication(
  publication: Publication,
  next: PublicationState,
  options: {
    externalVideoId?: string | null;
    publishedAtUtc?: string;
    reconciliationConfirmed?: boolean;
  } = {},
): Publication {
  if (!transitions[publication.state].includes(next))
    throw new PublicationDomainError(
      'INVALID_TRANSITION',
      `${publication.state}->${next}`,
    );
  if (
    publication.state === 'reconcile_required' &&
    next !== 'restricted' &&
    !options.reconciliationConfirmed
  )
    throw new PublicationDomainError('RECONCILIATION_REQUIRED');
  const externalVideoId =
    options.externalVideoId ?? publication.externalVideoId;
  if (next === 'published' && !externalVideoId)
    throw new PublicationDomainError(
      'INVALID_PUBLICATION',
      'published requires externalVideoId',
    );
  return {
    ...publication,
    state: next,
    externalVideoId,
    publishedAtUtc:
      next === 'published'
        ? (options.publishedAtUtc ?? publication.publishedAtUtc ?? null)
        : publication.publishedAtUtc,
  };
}

export function reviseSchedule(input: {
  publication: Publication;
  scheduledAtUtc: string;
  timezone: string;
  actorId: string;
}): Publication {
  requireUtc(input.scheduledAtUtc, 'scheduledAtUtc');
  requireIdentifier(input.actorId, 'actorId');
  if (input.timezone.trim().length === 0)
    throw new PublicationDomainError('INVALID_PUBLICATION', 'timezone');
  if (input.publication.state !== 'scheduled')
    throw new PublicationDomainError('SCHEDULE_LOCKED');
  return {
    ...input.publication,
    scheduledAtUtc: input.scheduledAtUtc,
    timezone: input.timezone,
    scheduleRevision: input.publication.scheduleRevision + 1,
  };
}

export function startAttempt(
  publication: Publication,
  attempts: readonly PublicationAttempt[],
  input: { id: string; startedAtUtc: string },
): { publication: Publication; attempt: PublicationAttempt } {
  requireIdentifier(input.id, 'attempt.id');
  requireUtc(input.startedAtUtc, 'attempt.startedAtUtc');
  if (publication.state !== 'uploading')
    throw new PublicationDomainError(
      'INVALID_TRANSITION',
      'attempt requires uploading',
    );
  if (
    attempts.some(
      (attempt) =>
        attempt.publicationId === publication.id && attempt.state === 'started',
    )
  )
    throw new PublicationDomainError('ATTEMPT_CONFLICT');
  const attemptNo =
    attempts
      .filter((attempt) => attempt.publicationId === publication.id)
      .reduce((maximum, attempt) => Math.max(maximum, attempt.attemptNo), 0) +
    1;
  return {
    publication,
    attempt: {
      id: input.id,
      publicationId: publication.id,
      attemptNo,
      state: 'started',
      externalVideoId: null,
      finishedAtUtc: null,
    },
  };
}

export function completeAttempt(
  attempt: PublicationAttempt,
  state: Exclude<PublicationAttempt['state'], 'started'>,
  input: { finishedAtUtc: string; externalVideoId?: string | null },
): PublicationAttempt {
  requireUtc(input.finishedAtUtc, 'attempt.finishedAtUtc');
  if (attempt.state !== 'started')
    throw new PublicationDomainError('ATTEMPT_CONFLICT');
  if (
    state === 'succeeded' &&
    !(input.externalVideoId ?? attempt.externalVideoId)
  )
    throw new PublicationDomainError('INVALID_PUBLICATION', 'externalVideoId');
  return {
    ...attempt,
    state,
    externalVideoId: input.externalVideoId ?? attempt.externalVideoId,
    finishedAtUtc: input.finishedAtUtc,
  };
}

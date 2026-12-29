import {
  PublicationDomainError,
  type Publication,
  reviseSchedule,
} from './model.js';
import { PublicationUploadError } from './publication-upload-repository.js';
import type {
  QuotaBlockReason,
  QuotaLimits,
  PublicationSchedulerRepository,
} from './scheduler-repository.js';

// Narrow view of the upload service: the scheduler only needs to drive one
// attempt and read the resulting status. PublicationUploadService satisfies it.
export interface PublicationUploadRunner {
  runUpload(
    publicationId: string,
    input: { readonly workerId: string; readonly signal?: AbortSignal },
  ): Promise<{ readonly status: string }>;
}

export type SchedulerTickOutcome =
  | {
      readonly publicationId: string;
      readonly status: 'quota_blocked';
      readonly reason: QuotaBlockReason;
    }
  | {
      readonly publicationId: string;
      readonly status: string;
      readonly reason?: undefined;
    };

export interface SchedulerTickResult {
  readonly claimed: number;
  readonly outcomes: readonly SchedulerTickOutcome[];
}

export interface PublicationSchedulerOptions {
  readonly repository: PublicationSchedulerRepository;
  readonly uploads: PublicationUploadRunner;
  readonly limits: QuotaLimits;
  readonly now?: () => Date;
  readonly batchSize?: number;
  readonly claimLeaseMs?: number;
}

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive integer`);
  return value;
}

// Drives the durable publication queue. A tick leases due publications, reserves
// the project and channel quota atomically before any provider call, and then
// hands the row to the upload service. A restart or a redelivered message finds
// the same claim or the same active attempt and never opens a second upload.
export class PublicationScheduler {
  private readonly repository: PublicationSchedulerRepository;
  private readonly uploads: PublicationUploadRunner;
  private readonly limits: QuotaLimits;
  private readonly now: () => Date;
  private readonly batchSize: number;
  private readonly claimLeaseMs: number;

  constructor(options: PublicationSchedulerOptions) {
    this.repository = options.repository;
    this.uploads = options.uploads;
    this.limits = validateLimits(options.limits);
    this.now = options.now ?? (() => new Date());
    this.batchSize = requirePositiveInteger(
      options.batchSize ?? 10,
      'batchSize',
    );
    this.claimLeaseMs = requirePositiveInteger(
      options.claimLeaseMs ?? 10 * 60_000,
      'claimLeaseMs',
    );
  }

  async runOnce(input: {
    readonly workerId: string;
    readonly signal?: AbortSignal;
  }): Promise<SchedulerTickResult> {
    const claimed = await this.repository.claimDue({
      nowUtc: this.nowUtc(),
      workerId: input.workerId,
      leaseUntilUtc: this.leaseUntil(),
      limit: this.batchSize,
    });
    const outcomes: SchedulerTickOutcome[] = [];
    for (const item of claimed) {
      if (input.signal?.aborted) break;
      const reservation = await this.repository.reserveQuota({
        publicationId: item.publicationId,
        accountId: item.accountId,
        nowUtc: this.nowUtc(),
        limits: this.limits,
      });
      if (!reservation.reserved) {
        await this.repository.releaseClaim({
          publicationId: item.publicationId,
          workerId: input.workerId,
          nowUtc: this.nowUtc(),
        });
        outcomes.push({
          publicationId: item.publicationId,
          status: 'quota_blocked',
          reason: reservation.reason,
        });
        continue;
      }
      try {
        const result = await this.uploads.runUpload(item.publicationId, {
          workerId: input.workerId,
          ...(input.signal ? { signal: input.signal } : {}),
        });
        if (result.status === 'skipped')
          await this.releaseQuota(item.publicationId);
        outcomes.push({
          publicationId: item.publicationId,
          status: result.status,
        });
      } finally {
        await this.repository.releaseClaim({
          publicationId: item.publicationId,
          workerId: input.workerId,
          nowUtc: this.nowUtc(),
        });
      }
    }
    return { claimed: claimed.length, outcomes };
  }

  // Cancels a publication that has not started uploading. The order has no
  // external effect because the provider is never called for a scheduled row.
  async cancel(input: {
    readonly publicationId: string;
    readonly actorId: string;
  }): Promise<void> {
    const publication = await this.repository.load(input.publicationId);
    if (!publication)
      throw new PublicationUploadError(
        'PUBLICATION_NOT_FOUND',
        input.publicationId,
      );
    if (publication.state !== 'scheduled')
      throw new PublicationDomainError('SCHEDULE_LOCKED', input.publicationId);
    const cancelled = await this.repository.cancelScheduled({
      publicationId: input.publicationId,
      actorId: input.actorId,
      nowUtc: this.nowUtc(),
    });
    if (!cancelled)
      throw new PublicationDomainError('SCHEDULE_LOCKED', input.publicationId);
  }

  // Moves a future publication to a new time. The domain rule rejects any
  // change once the row left `scheduled`, so a started upload is never moved.
  async reschedule(input: {
    readonly publicationId: string;
    readonly scheduledAtUtc: string;
    readonly timezone: string;
    readonly actorId: string;
    readonly reason?: string | null;
  }): Promise<Publication> {
    const publication = await this.repository.load(input.publicationId);
    if (!publication)
      throw new PublicationUploadError(
        'PUBLICATION_NOT_FOUND',
        input.publicationId,
      );
    const revised = reviseSchedule({
      publication,
      scheduledAtUtc: input.scheduledAtUtc,
      timezone: input.timezone,
      actorId: input.actorId,
    });
    await this.repository.saveReschedule({
      publicationId: input.publicationId,
      scheduledAtUtc: input.scheduledAtUtc,
      timezone: input.timezone,
      actorId: input.actorId,
      reason: input.reason ?? null,
      nowUtc: this.nowUtc(),
    });
    return revised;
  }

  async runContinuously(input: {
    readonly workerId: string;
    readonly signal: AbortSignal;
    readonly pollIntervalMs: number;
    readonly wait?: (
      milliseconds: number,
      signal: AbortSignal,
    ) => Promise<void>;
  }): Promise<void> {
    requirePositiveInteger(input.pollIntervalMs, 'pollIntervalMs');
    const wait = input.wait ?? defaultWait;
    while (!input.signal.aborted) {
      await this.runOnce({ workerId: input.workerId, signal: input.signal });
      await wait(input.pollIntervalMs, input.signal);
    }
  }

  private async releaseQuota(publicationId: string): Promise<void> {
    await this.repository.releaseQuota({
      publicationId,
      nowUtc: this.nowUtc(),
    });
  }

  private nowUtc(): string {
    return this.now().toISOString();
  }

  private leaseUntil(): string {
    return new Date(this.now().getTime() + this.claimLeaseMs).toISOString();
  }
}

function validateLimits(limits: QuotaLimits): QuotaLimits {
  return {
    projectDailyLimit: requirePositiveInteger(
      limits.projectDailyLimit,
      'projectDailyLimit',
    ),
    projectPerMinuteLimit: requirePositiveInteger(
      limits.projectPerMinuteLimit,
      'projectPerMinuteLimit',
    ),
    channelDailyLimit: requirePositiveInteger(
      limits.channelDailyLimit,
      'channelDailyLimit',
    ),
  };
}

function defaultWait(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener('abort', finish, { once: true });
  });
}

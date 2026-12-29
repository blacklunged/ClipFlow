import type { Publication } from './model.js';

// Limits for the YouTube Video Uploads quota bucket. Values come from
// configuration (see youtubeQuotaConfig); the scheduler never hard-codes them.
export interface QuotaLimits {
  readonly projectDailyLimit: number;
  readonly projectPerMinuteLimit: number;
  readonly channelDailyLimit: number;
}

export interface ClaimedPublication {
  readonly publicationId: string;
  readonly accountId: string;
  readonly scheduledAtUtc: string;
}

export type QuotaBlockReason =
  'PROJECT_DAILY_LIMIT' | 'PROJECT_PER_MINUTE_LIMIT' | 'CHANNEL_DAILY_LIMIT';

export type QuotaReservation =
  | { readonly reserved: true; readonly alreadyReserved: boolean }
  | { readonly reserved: false; readonly reason: QuotaBlockReason };

export interface RescheduleInput {
  readonly publicationId: string;
  readonly scheduledAtUtc: string;
  readonly timezone: string;
  readonly actorId: string;
  readonly reason: string | null;
  readonly nowUtc: string;
}

// Persistence port for the durable upload scheduler. Claims and quota
// reservations are keyed by publication id, so a restart or a redelivered
// message reuses the same row instead of creating a second upload.
export interface PublicationSchedulerRepository {
  // Atomically leases due scheduled publications that are not already claimed
  // by a live lease. Implementations must use row locks so two workers cannot
  // claim the same publication.
  claimDue(input: {
    readonly nowUtc: string;
    readonly workerId: string;
    readonly leaseUntilUtc: string;
    readonly limit: number;
  }): Promise<readonly ClaimedPublication[]>;
  releaseClaim(input: {
    readonly publicationId: string;
    readonly workerId: string;
    readonly nowUtc: string;
  }): Promise<void>;

  // Reserves one project daily, one project per-minute and one channel daily
  // slot for the publication. The reservation is idempotent per publication
  // and is enforced atomically against the supplied limits.
  reserveQuota(input: {
    readonly publicationId: string;
    readonly accountId: string;
    readonly nowUtc: string;
    readonly limits: QuotaLimits;
  }): Promise<QuotaReservation>;
  releaseQuota(input: {
    readonly publicationId: string;
    readonly nowUtc: string;
  }): Promise<void>;

  // Schedule editing. load() returns the current publication with its latest
  // schedule revision; the two write operations are the only paths that may
  // change or remove a scheduled publication.
  load(publicationId: string): Promise<Publication | undefined>;
  saveReschedule(input: RescheduleInput): Promise<void>;
  cancelScheduled(input: {
    readonly publicationId: string;
    readonly actorId: string;
    readonly nowUtc: string;
  }): Promise<boolean>;
}

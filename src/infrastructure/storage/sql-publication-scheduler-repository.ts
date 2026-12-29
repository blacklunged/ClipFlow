import type { Sql, TransactionSql } from 'postgres';
import {
  PublicationDomainError,
  type Publication,
} from '../../modules/publications/model.js';
import {
  type ClaimedPublication,
  type PublicationSchedulerRepository,
  type QuotaBlockReason,
  type QuotaLimits,
  type QuotaReservation,
  type RescheduleInput,
} from '../../modules/publications/scheduler-repository.js';

type DueRow = {
  id: string;
  account_id: string;
  scheduled_at: Date | string;
};

type PublicationRow = {
  id: string;
  account_id: string;
  clip_version_id: string;
  override_id: string | null;
  state: string;
  scheduled_at: Date | string;
  timezone: string;
  external_video_id: string | null;
  published_at: Date | string | null;
  schedule_revision: number;
};

type ReservationRow = {
  account_id: string;
  quota_day: string;
  minute_bucket: Date | string;
};

type CounterRow = { used: number };

function iso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

const pacificDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

// YouTube daily quotas reset at midnight Pacific time (B05.01 §5).
function quotaDay(nowUtc: string): string {
  return pacificDay.format(new Date(nowUtc));
}

function minuteBucket(nowUtc: string): string {
  const at = new Date(nowUtc);
  at.setUTCSeconds(0, 0);
  return at.toISOString();
}

class QuotaExceededError extends Error {
  constructor(readonly reason: QuotaBlockReason) {
    super(reason);
    this.name = 'QuotaExceededError';
  }
}

export class SqlPublicationSchedulerRepository
  implements PublicationSchedulerRepository
{
  constructor(private readonly sql: Sql) {}

  async claimDue(input: {
    readonly nowUtc: string;
    readonly workerId: string;
    readonly leaseUntilUtc: string;
    readonly limit: number;
  }): Promise<readonly ClaimedPublication[]> {
    if (!Number.isSafeInteger(input.limit) || input.limit <= 0)
      throw new RangeError('limit must be a positive integer');
    return this.sql.begin(async (tx) => {
      const rows = await tx<DueRow[]>`
        select p.id, p.account_id, p.scheduled_at
        from publications p
        join social_accounts a
          on a.id = p.account_id
        left join publication_schedule_claims c
          on c.publication_id = p.id
        where p.state = 'scheduled'
          and a.status = 'active'
          and p.scheduled_at <= ${input.nowUtc}
          and (c.publication_id is null or c.lease_until <= ${input.nowUtc})
        order by p.scheduled_at, p.id
        limit ${input.limit}
        for update of p skip locked`;
      for (const row of rows) {
        await tx`
          insert into publication_schedule_claims
            (publication_id, worker_id, lease_until, claimed_at)
          values
            (${row.id}, ${input.workerId}, ${input.leaseUntilUtc},
             ${input.nowUtc})
          on conflict (publication_id) do update set
            worker_id = excluded.worker_id,
            lease_until = excluded.lease_until,
            claimed_at = excluded.claimed_at
          where publication_schedule_claims.lease_until <= ${input.nowUtc}`;
      }
      return rows.map((row) => ({
        publicationId: row.id,
        accountId: row.account_id,
        scheduledAtUtc: iso(row.scheduled_at),
      }));
    });
  }

  async releaseClaim(input: {
    readonly publicationId: string;
    readonly workerId: string;
    readonly nowUtc: string;
  }): Promise<void> {
    await this.sql`
      delete from publication_schedule_claims
      where publication_id = ${input.publicationId}
        and worker_id = ${input.workerId}`;
  }

  async reserveQuota(input: {
    readonly publicationId: string;
    readonly accountId: string;
    readonly nowUtc: string;
    readonly limits: QuotaLimits;
  }): Promise<QuotaReservation> {
    try {
      return await this.sql.begin(async (tx) => {
        const existing = await tx`
          select 1 from publication_quota_reservations
          where publication_id = ${input.publicationId}`;
        if (existing.length > 0)
          return { reserved: true, alreadyReserved: true } as const;

        const day = quotaDay(input.nowUtc);
        const minute = minuteBucket(input.nowUtc);
        await this.bumpCounter(
          tx,
          'project_day',
          '',
          day,
          input.limits.projectDailyLimit,
          'PROJECT_DAILY_LIMIT',
        );
        await this.bumpCounter(
          tx,
          'project_minute',
          '',
          minute,
          input.limits.projectPerMinuteLimit,
          'PROJECT_PER_MINUTE_LIMIT',
        );
        await this.bumpCounter(
          tx,
          'channel_day',
          input.accountId,
          day,
          input.limits.channelDailyLimit,
          'CHANNEL_DAILY_LIMIT',
        );
        await tx`
          insert into publication_quota_reservations
            (publication_id, account_id, quota_day, minute_bucket, reserved_at)
          values
            (${input.publicationId}, ${input.accountId}, ${day}, ${minute},
             ${input.nowUtc})`;
        return { reserved: true, alreadyReserved: false } as const;
      });
    } catch (error) {
      if (error instanceof QuotaExceededError)
        return { reserved: false, reason: error.reason };
      throw error;
    }
  }

  async releaseQuota(input: {
    readonly publicationId: string;
    readonly nowUtc: string;
  }): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<ReservationRow[]>`
        delete from publication_quota_reservations
        where publication_id = ${input.publicationId}
        returning account_id, quota_day::text as quota_day, minute_bucket`;
      const row = rows[0];
      if (!row) return;
      await this.decrementCounter(tx, 'project_day', '', row.quota_day);
      await this.decrementCounter(
        tx,
        'project_minute',
        '',
        iso(row.minute_bucket),
      );
      await this.decrementCounter(
        tx,
        'channel_day',
        row.account_id,
        row.quota_day,
      );
    });
  }

  async load(publicationId: string): Promise<Publication | undefined> {
    const rows = await this.sql<PublicationRow[]>`
      select p.id, p.account_id, p.clip_version_id, p.override_id, p.state,
             p.scheduled_at, p.timezone, p.external_video_id,
             p.published_at,
             coalesce(
               (select max(r.revision)
                from publication_schedule_revisions r
                where r.publication_id = p.id),
               0
             )::int as schedule_revision
      from publications p
      where p.id = ${publicationId}`;
    const row = rows[0];
    if (!row) return undefined;
    return {
      id: row.id,
      accountId: row.account_id,
      clipVersionId: row.clip_version_id,
      overrideId: row.override_id,
      state: row.state as Publication['state'],
      scheduledAtUtc: iso(row.scheduled_at),
      timezone: row.timezone,
      externalVideoId: row.external_video_id,
      publishedAtUtc: row.published_at === null ? null : iso(row.published_at),
      createRevision: 1,
      scheduleRevision: row.schedule_revision,
    };
  }

  async saveReschedule(input: RescheduleInput): Promise<void> {
    await this.sql.begin(async (tx) => {
      const updated = await tx`
        update publications
        set scheduled_at = ${input.scheduledAtUtc},
            timezone = ${input.timezone},
            updated_at = ${input.nowUtc}
        where id = ${input.publicationId} and state = 'scheduled'
        returning id`;
      if (updated.length === 0)
        throw new PublicationDomainError(
          'SCHEDULE_LOCKED',
          input.publicationId,
        );
      const current = await tx<{ revision: number }[]>`
        select coalesce(max(revision), 0)::int as revision
        from publication_schedule_revisions
        where publication_id = ${input.publicationId}`;
      const nextRevision = (current[0]?.revision ?? 0) + 1;
      await tx`
        insert into publication_schedule_revisions
          (publication_id, revision, scheduled_at, timezone, actor_id, reason,
           created_at)
        values
          (${input.publicationId}, ${nextRevision}, ${input.scheduledAtUtc},
           ${input.timezone}, ${input.actorId}, ${input.reason},
           ${input.nowUtc})`;
    });
  }

  async cancelScheduled(input: {
    readonly publicationId: string;
    readonly actorId: string;
    readonly nowUtc: string;
  }): Promise<boolean> {
    return this.sql.begin(async (tx) => {
      const rows = await tx<{ state: string }[]>`
        select state from publications
        where id = ${input.publicationId}
        for update`;
      if (rows[0]?.state !== 'scheduled') return false;
      const reservation = await tx<ReservationRow[]>`
        delete from publication_quota_reservations
        where publication_id = ${input.publicationId}
        returning account_id, quota_day::text as quota_day, minute_bucket`;
      const row = reservation[0];
      if (row) {
        await this.decrementCounter(tx, 'project_day', '', row.quota_day);
        await this.decrementCounter(
          tx,
          'project_minute',
          '',
          iso(row.minute_bucket),
        );
        await this.decrementCounter(
          tx,
          'channel_day',
          row.account_id,
          row.quota_day,
        );
      }
      await tx`
        delete from publication_schedule_claims
        where publication_id = ${input.publicationId}`;
      await tx`
        delete from publications where id = ${input.publicationId}`;
      return true;
    });
  }

  private async bumpCounter(
    tx: TransactionSql,
    scope: string,
    scopeKey: string,
    bucket: string,
    limit: number,
    reason: QuotaBlockReason,
  ): Promise<void> {
    const rows = await tx<CounterRow[]>`
      insert into publication_quota_counters
        (scope, scope_key, bucket, used, updated_at)
      values
        (${scope}, ${scopeKey}, ${bucket}, 1, now())
      on conflict (scope, scope_key, bucket) do update set
        used = publication_quota_counters.used + 1,
        updated_at = now()
      where publication_quota_counters.used < ${limit}
      returning used`;
    if (rows.length === 0) throw new QuotaExceededError(reason);
  }

  private async decrementCounter(
    tx: TransactionSql,
    scope: string,
    scopeKey: string,
    bucket: string,
  ): Promise<void> {
    await tx`
      update publication_quota_counters
      set used = used - 1, updated_at = now()
      where scope = ${scope} and scope_key = ${scopeKey} and bucket = ${bucket}
        and used > 0`;
  }
}

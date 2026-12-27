import type { Sql, TransactionSql } from 'postgres';
import type {
  FinalizedRemoteImport,
  FinalizeRemoteImportInput,
  RemoteImportCheckpoint,
  RemoteImportJob,
  RemoteImportRepository,
  SourceRole,
  SourceStatus,
} from '../../modules/sources/remote-source.js';
import {
  RemoteImportAttemptInactiveError,
  RemoteSourceError,
} from '../../modules/sources/remote-source.js';
import { SqlArtifactRegistry } from './sql-artifact-registry.js';
import { SqlWorkArtifactRepository } from './sql-work-artifact-repository.js';

interface RemoteImportRow {
  id: string;
  sourceId: string;
  sourceRevision: number;
  workId: string;
  actorId: string;
  credentialId: string;
  role: SourceRole;
  status: SourceStatus;
  stagingKey: string | null;
  bytesReceived: string | number;
  bytesConsumed: string | number;
  totalBytes: string | number | null;
  versionIdentity: string | null;
  sha256: string | null;
  attemptNo: number;
  artifactId: string | null;
  failureCode: string | null;
  runId: string;
  stepId: string;
  firstStartedAt: Date | null;
  host: string;
  urlFingerprint: string;
  provider: string | null;
  adapterVersion: string | null;
  filename: string | null;
}

interface FinalizeStepRow {
  id: string;
  status: string;
  activeAttemptId: string | null;
  acceptedResultRef: unknown;
  workId: string;
}

interface FinalizeAttemptRow {
  status: string;
  workerId: string | null;
  leaseUntil: Date | null;
}

interface FinalizeImportRow {
  id: string;
  sourceId: string;
  credentialId: string;
  workId: string;
  stepId: string;
  status: SourceStatus;
  sourceRevision: number;
}

function safeInteger(value: string | number, label: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw new RangeError(`invalid ${label}`);
  return parsed;
}

function toJob(row: RemoteImportRow): RemoteImportJob {
  return {
    id: row.id,
    sourceId: row.sourceId,
    sourceRevision: row.sourceRevision,
    workId: row.workId,
    actorId: row.actorId,
    credentialId: row.credentialId,
    role: row.role,
    status: row.status,
    stagingKey: row.stagingKey,
    bytesReceived: safeInteger(row.bytesReceived, 'bytes received'),
    bytesConsumed: safeInteger(row.bytesConsumed, 'bytes consumed'),
    totalBytes:
      row.totalBytes === null
        ? null
        : safeInteger(row.totalBytes, 'total bytes'),
    versionIdentity: row.versionIdentity,
    sha256: row.sha256,
    attemptNo: row.attemptNo,
    artifactId: row.artifactId,
    failureCode: row.failureCode,
    runId: row.runId,
    stepId: row.stepId,
    firstStartedAt: row.firstStartedAt,
    host: row.host,
    urlFingerprint: row.urlFingerprint,
    provider: row.provider,
    adapterVersion: row.adapterVersion,
    filename: row.filename ?? 'remote-source.bin',
  };
}

const jobSelection = (sql: Sql | TransactionSql) => sql`
  select i.id, i.source_id as "sourceId", i.work_id as "workId",
         s.revision as "sourceRevision",
         i.actor_id as "actorId", i.credential_id as "credentialId",
         i.role, i.status, i.staging_key as "stagingKey",
         i.bytes_received as "bytesReceived",
         i.bytes_consumed as "bytesConsumed", i.total_bytes as "totalBytes",
         i.version_identity as "versionIdentity", i.sha256,
         i.attempt_no as "attemptNo", i.artifact_id as "artifactId",
         i.failure_code as "failureCode", i.run_id as "runId",
         i.step_id as "stepId", i.first_started_at as "firstStartedAt",
         s.host, s.url_fingerprint as "urlFingerprint", s.provider,
         s.adapter_version as "adapterVersion", s.filename
  from remote_imports i
  join sources s on s.id = i.source_id
`;

export class SqlRemoteImportRepository implements RemoteImportRepository {
  constructor(private readonly sql: Sql) {}

  async findByStepId(stepId: string): Promise<RemoteImportJob | undefined> {
    const rows = await this.sql<RemoteImportRow[]>`
      ${jobSelection(this.sql)}
      where i.step_id = ${stepId}
      limit 1`;
    return rows[0] ? toJob(rows[0]) : undefined;
  }

  async beginAttempt(importId: string, now: Date): Promise<RemoteImportJob> {
    return this.sql.begin(async (tx) => {
      const updated = await tx<{ id: string }[]>`
        update remote_imports
        set attempt_no = attempt_no + 1,
            status = 'fetching',
            first_started_at = coalesce(first_started_at, ${now}),
            failure_code = null,
            updated_at = clock_timestamp()
        where id = ${importId}
        returning id`;
      if (!updated[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      const rows = await tx<{ sourceId: string }[]>`
        select source_id as "sourceId" from remote_imports where id = ${importId}`;
      const sourceId = rows[0]?.sourceId;
      if (!sourceId) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      await tx`
        update sources
        set status = 'fetching', failure_code = null, updated_at = clock_timestamp()
        where id = ${sourceId}`;
      const jobs = await tx<RemoteImportRow[]>`
        ${jobSelection(tx)}
        where i.id = ${importId}`;
      if (!jobs[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      return toJob(jobs[0]);
    });
  }

  async updateCheckpoint(
    importId: string,
    checkpoint: RemoteImportCheckpoint,
    expectedAttemptNo?: number,
  ): Promise<void> {
    if (
      !Number.isSafeInteger(checkpoint.bytesCommitted) ||
      checkpoint.bytesCommitted < 0 ||
      !Number.isSafeInteger(checkpoint.bytesConsumed) ||
      checkpoint.bytesConsumed < checkpoint.bytesCommitted ||
      !/^[a-f0-9]{64}$/.test(checkpoint.sha256)
    )
      throw new RangeError('invalid remote import checkpoint');
    const updated = await this.sql`
      update remote_imports
      set staging_key = ${checkpoint.stagingKey},
          bytes_received = ${checkpoint.bytesCommitted},
          bytes_consumed = ${checkpoint.bytesConsumed},
          total_bytes = ${checkpoint.totalBytes},
          version_identity = ${checkpoint.versionIdentity},
          sha256 = ${checkpoint.sha256},
          updated_at = clock_timestamp()
      where id = ${importId}
        and status in ('fetching', 'validating')
        and (${expectedAttemptNo ?? -1} = -1 or attempt_no = ${expectedAttemptNo ?? -1})
      returning id`;
    if (updated.length === 0) {
      const rows = await this.sql<{ status: string; attemptNo: number }[]>`
        select status, attempt_no as "attemptNo"
        from remote_imports where id = ${importId}`;
      if (!rows[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      throw new RemoteImportAttemptInactiveError('stale');
    }
  }

  async finalizeAccepted(
    input: FinalizeRemoteImportInput,
  ): Promise<FinalizedRemoteImport> {
    if (
      !(input.acceptedAt instanceof Date) ||
      !Number.isFinite(input.acceptedAt.getTime())
    )
      throw new RangeError('acceptedAt must be a valid date');

    return this.sql.begin(async (tx) => {
      const steps = await tx<FinalizeStepRow[]>`
        select s.id, s.status, s.active_attempt_id as "activeAttemptId",
               s.accepted_result_ref as "acceptedResultRef",
               r.work_id as "workId"
        from pipeline_steps s
        join pipeline_runs r on r.id = s.run_id
        where s.id = ${input.stepId}
        for update of s`;
      const step = steps[0];
      if (!step) throw new RemoteImportAttemptInactiveError('stale');
      if (step.status === 'cancelled')
        throw new RemoteImportAttemptInactiveError('cancelled');
      if (
        step.status !== 'running' ||
        step.activeAttemptId !== input.attemptId ||
        step.acceptedResultRef !== null
      )
        throw new RemoteImportAttemptInactiveError('stale');

      const attempts = await tx<FinalizeAttemptRow[]>`
        select status, worker_id as "workerId", lease_until as "leaseUntil"
        from pipeline_attempts
        where id = ${input.attemptId} and step_id = ${input.stepId}
        for update`;
      const attempt = attempts[0];
      if (
        attempt?.status !== 'running' ||
        attempt.workerId !== input.workerId ||
        !(attempt.leaseUntil instanceof Date) ||
        attempt.leaseUntil.getTime() <= input.acceptedAt.getTime()
      )
        throw new RemoteImportAttemptInactiveError('stale');

      const imports = await tx<FinalizeImportRow[]>`
        select i.id, i.source_id as "sourceId", i.work_id as "workId",
               i.credential_id as "credentialId", i.step_id as "stepId",
               i.status, s.revision as "sourceRevision"
        from remote_imports i
        join sources s on s.id = i.source_id
        where i.id = ${input.importId}
        for update of i, s`;
      const importRow = imports[0];
      if (
        !importRow ||
        importRow.stepId !== input.stepId ||
        importRow.workId !== step.workId ||
        importRow.sourceRevision !== input.sourceRevision ||
        (importRow.status !== 'fetching' && importRow.status !== 'validating')
      )
        throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      if (input.signal?.aborted) throw new RemoteSourceError('SOURCE_ABORTED');

      await tx`
        update remote_imports
        set status = 'validating', failure_code = null,
            updated_at = clock_timestamp()
        where id = ${importRow.id}`;
      await tx`
        update sources
        set status = 'validating', failure_code = null,
            updated_at = clock_timestamp()
        where id = ${importRow.sourceId}`;

      const media = await input.accept({
        artifacts: new SqlArtifactRegistry(
          tx as unknown as Sql,
          'video',
          'video/mp4',
        ),
        links: new SqlWorkArtifactRepository(tx as unknown as Sql),
      });
      if (input.signal?.aborted) throw new RemoteSourceError('SOURCE_ABORTED');
      if (
        media.link.workId !== importRow.workId ||
        media.link.origin !== 'remoteFile' ||
        media.link.originRef !== `remote-import:${importRow.id}` ||
        media.link.artifactId !== media.artifact.id
      )
        throw new RemoteSourceError('SOURCE_INVALID_REQUEST');

      await tx`
        update remote_imports
        set status = 'accepted', artifact_id = ${media.artifact.id},
            sha256 = ${media.artifact.sha256}, failure_code = null,
            staging_key = null, updated_at = clock_timestamp()
        where id = ${importRow.id}`;
      await tx`
        update sources
        set status = 'accepted', artifact_id = ${media.artifact.id},
            failure_code = null, updated_at = clock_timestamp()
        where id = ${importRow.sourceId}`;
      await tx`
        update source_url_credentials
        set revoked_at = coalesce(revoked_at, clock_timestamp())
        where id = ${importRow.credentialId}`;
      const acceptedResult = await tx<{ id: string }[]>`
        update pipeline_steps
        set accepted_result_ref = ${tx.json({
          id: media.artifact.id,
          revision: 1,
        })},
            updated_at = clock_timestamp()
        where id = ${input.stepId}
          and status = 'running'
          and active_attempt_id = ${input.attemptId}
          and accepted_result_ref is null
        returning id`;
      if (!acceptedResult[0])
        throw new RemoteImportAttemptInactiveError('stale');
      if (input.signal?.aborted) throw new RemoteSourceError('SOURCE_ABORTED');
      return { media, sha256: media.artifact.sha256 };
    });
  }

  async markRetryableFailure(
    importId: string,
    failureCode: string,
    expectedAttemptNo?: number,
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ sourceId: string }[]>`
        update remote_imports
        set status = 'queued', failure_code = ${failureCode},
            updated_at = clock_timestamp()
        where id = ${importId}
          and status <> 'accepted'
          and (${expectedAttemptNo ?? -1} = -1 or attempt_no = ${expectedAttemptNo ?? -1})
        returning source_id as "sourceId"`;
      if (!rows[0]) {
        const existing = await tx<{ id: string }[]>`
          select id from remote_imports where id = ${importId}`;
        if (!existing[0])
          throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
        return;
      }
      await tx`
        update sources
        set status = 'failed', failure_code = ${failureCode},
            updated_at = clock_timestamp()
        where id = ${rows[0].sourceId}`;
    });
  }

  async markTerminalFailure(
    importId: string,
    status: 'failed' | 'expired',
    failureCode: string,
    expectedAttemptNo?: number,
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ sourceId: string; credentialId: string }[]>`
        update remote_imports
        set status = ${status}, failure_code = ${failureCode},
            staging_key = null, updated_at = clock_timestamp()
        where id = ${importId}
          and status <> 'accepted'
          and (${expectedAttemptNo ?? -1} = -1 or attempt_no = ${expectedAttemptNo ?? -1})
        returning source_id as "sourceId",
                  credential_id as "credentialId"`;
      if (!rows[0]) {
        const existing = await tx<{ id: string }[]>`
          select id from remote_imports where id = ${importId}`;
        if (!existing[0])
          throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
        return;
      }
      await tx`
        update sources
        set status = ${status}, failure_code = ${failureCode},
            updated_at = clock_timestamp()
        where id = ${rows[0].sourceId}`;
      await tx`
        update source_url_credentials
        set revoked_at = coalesce(revoked_at, clock_timestamp())
        where id = ${rows[0].credentialId}`;
    });
  }
}

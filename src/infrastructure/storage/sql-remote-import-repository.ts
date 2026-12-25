import type { Sql, TransactionSql } from 'postgres';
import type {
  RemoteImportCheckpoint,
  RemoteImportJob,
  RemoteImportRepository,
  SourceRole,
  SourceStatus,
} from '../../modules/sources/remote-source.js';
import { RemoteSourceError } from '../../modules/sources/remote-source.js';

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
      returning id`;
    if (updated.length === 0)
      throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
  }

  async markValidating(importId: string): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ sourceId: string }[]>`
        update remote_imports
        set status = 'validating', failure_code = null, updated_at = clock_timestamp()
        where id = ${importId}
        returning source_id as "sourceId"`;
      if (!rows[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      await tx`
        update sources
        set status = 'validating', failure_code = null, updated_at = clock_timestamp()
        where id = ${rows[0].sourceId}`;
    });
  }

  async markAccepted(
    importId: string,
    artifactId: string,
    sha256: string,
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ sourceId: string }[]>`
        update remote_imports
        set status = 'accepted', artifact_id = ${artifactId}, sha256 = ${sha256},
            failure_code = null, staging_key = null, updated_at = clock_timestamp()
        where id = ${importId}
        returning source_id as "sourceId"`;
      if (!rows[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      await tx`
        update sources
        set status = 'accepted', artifact_id = ${artifactId}, failure_code = null,
            updated_at = clock_timestamp()
        where id = ${rows[0].sourceId}`;
    });
  }

  async markRetryableFailure(
    importId: string,
    failureCode: string,
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ sourceId: string }[]>`
        update remote_imports
        set status = 'queued', failure_code = ${failureCode},
            updated_at = clock_timestamp()
        where id = ${importId}
        returning source_id as "sourceId"`;
      if (!rows[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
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
  ): Promise<void> {
    await this.sql.begin(async (tx) => {
      const rows = await tx<{ sourceId: string }[]>`
        update remote_imports
        set status = ${status}, failure_code = ${failureCode},
            staging_key = null, updated_at = clock_timestamp()
        where id = ${importId}
        returning source_id as "sourceId"`;
      if (!rows[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');
      await tx`
        update sources
        set status = ${status}, failure_code = ${failureCode},
            updated_at = clock_timestamp()
        where id = ${rows[0].sourceId}`;
    });
  }
}

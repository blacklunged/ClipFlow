import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import type { ISql, Sql } from 'postgres';
import type {
  CreateManualSourceRecord,
  ReplaceSourceUrlRecord,
  RemoteImportEnqueuer,
  SourceCredentialCodec,
  SourceCredentialMaterial,
  SourceCredentialRecord,
  SourceMediaView,
  SourceProgressView,
  SourceRepository,
  SourceRole,
  SourceRunView,
  SourceStatus,
  SourceView,
} from '../../modules/sources/remote-source.js';
import type { SourceFailureView } from '../../contracts/source.js';
import {
  RemoteSourceError,
  SourceRevisionConflict,
  sourceAllowedActions,
  sourceFailureView,
} from '../../modules/sources/remote-source.js';

const credentialAadVersion = 1;

function credentialAad(input: {
  keyId: string;
  sourceId: string;
  sourceRevision: number;
  urlFingerprint: string;
}): Buffer {
  return Buffer.from(
    JSON.stringify({ version: credentialAadVersion, ...input }),
  );
}

export class AesGcmSourceCredentialCodec implements SourceCredentialCodec {
  constructor(
    private readonly options: {
      key?: Buffer;
      keyId?: string;
      now?: () => Date;
    },
  ) {}

  private get keyId(): string {
    return this.options.keyId?.trim() || 'v1';
  }

  private nowDate(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  encrypt(input: {
    plaintext: string;
    sourceId: string;
    sourceRevision: number;
    urlFingerprint: string;
  }): SourceCredentialMaterial {
    const key = this.options.key;
    if (key?.byteLength !== 32)
      throw new RemoteSourceError('SOURCE_NOT_CONFIGURED');
    if (
      !input.sourceId ||
      !Number.isSafeInteger(input.sourceRevision) ||
      input.sourceRevision < 1 ||
      !/^[a-f0-9]{64}$/.test(input.urlFingerprint)
    )
      throw new RemoteSourceError('SOURCE_INVALID_REQUEST');

    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {
      authTagLength: 16,
    });
    cipher.setAAD(
      credentialAad({
        keyId: this.keyId,
        sourceId: input.sourceId,
        sourceRevision: input.sourceRevision,
        urlFingerprint: input.urlFingerprint,
      }),
    );
    const encrypted = Buffer.concat([
      cipher.update(input.plaintext, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return {
      keyId: this.keyId,
      nonce: new Uint8Array(nonce),
      ciphertext: new Uint8Array(encrypted),
    };
  }

  decrypt(
    record: SourceCredentialRecord,
    expected: {
      sourceId: string;
      sourceRevision: number;
      urlFingerprint: string;
    },
  ): string {
    const key = this.options.key;
    if (key?.byteLength !== 32)
      throw new RemoteSourceError('SOURCE_NOT_CONFIGURED');
    if (
      record.revokedAt !== null ||
      record.expiresAt.getTime() <= this.nowDate().getTime() ||
      record.keyId !== this.keyId ||
      record.sourceId !== expected.sourceId ||
      record.sourceRevision !== expected.sourceRevision ||
      record.urlFingerprint !== expected.urlFingerprint ||
      record.nonce.byteLength !== 12 ||
      record.ciphertext.byteLength < 17
    )
      throw new RemoteSourceError('SOURCE_CREDENTIAL_INVALID');

    const ciphertext = Buffer.from(record.ciphertext);
    const authTag = ciphertext.subarray(ciphertext.length - 16);
    const encrypted = ciphertext.subarray(0, ciphertext.length - 16);
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(record.nonce),
        { authTagLength: 16 },
      );
      decipher.setAAD(
        credentialAad({
          keyId: record.keyId,
          sourceId: record.sourceId,
          sourceRevision: record.sourceRevision,
          urlFingerprint: record.urlFingerprint,
        }),
      );
      decipher.setAuthTag(authTag);
      return Buffer.concat([
        decipher.update(encrypted),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new RemoteSourceError('SOURCE_CREDENTIAL_INVALID');
    }
  }
}

interface SourceRow {
  id: string;
  workId: string;
  actorId: string;
  inputKind: SourceView['inputKind'];
  provider: string | null;
  adapterVersion: string | null;
  status: SourceStatus;
  role: SourceRole;
  revision: number;
  urlFingerprint: string;
  host: string;
  filename: string | null;
  requestKey: string | null;
  requestFingerprint: string;
  credentialExpiresAt: Date | null;
  artifactId: string | null;
  failureCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface ImportRow {
  id: string;
  status: SourceStatus;
  bytesReceived: string | number;
  totalBytes: string | number | null;
  attemptNo: number;
  artifactId: string | null;
  failureCode: string | null;
  runId: string;
  stepId: string;
  stepStatus: string | null;
}

interface MediaRow {
  linkId: string;
  artifactId: string;
  sha256: string;
  sizeBytes: string | number;
  mediaType: string;
  filename: string;
  role: SourceRole;
  origin: SourceMediaView['origin'];
  metadata: Record<string, unknown>;
}

interface CredentialRow
  extends Omit<SourceCredentialRecord, 'nonce' | 'ciphertext'> {
  nonce: Uint8Array;
  ciphertext: Uint8Array;
}

interface PipelineRequestRow {
  requestFingerprint: string;
  payload: unknown;
}

const sourceSelection = (sql: ISql) => sql`
  select s.id, s.work_id as "workId", s.actor_id as "actorId",
         s.input_kind as "inputKind", s.provider,
         s.adapter_version as "adapterVersion", s.status, s.role,
         s.revision, s.url_fingerprint as "urlFingerprint", s.host,
         s.filename, s.request_key as "requestKey",
         s.request_fingerprint as "requestFingerprint",
         s.credential_expires_at as "credentialExpiresAt",
         s.artifact_id as "artifactId", s.failure_code as "failureCode",
         s.created_at as "createdAt", s.updated_at as "updatedAt"
  from sources s
  join works w on w.id = s.work_id
`;

function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function safeInteger(value: string | number, label: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw new RangeError(`invalid ${label}`);
  return parsed;
}

function optionalSafeInteger(
  value: string | number | null,
  label: string,
): number | null {
  return value === null ? null : safeInteger(value, label);
}

function mediaDuration(metadata: Record<string, unknown>): number | null {
  const probe = metadata.probe;
  if (!probe || typeof probe !== 'object' || Array.isArray(probe)) return null;
  const duration = (probe as Record<string, unknown>).durationMs;
  return typeof duration === 'number' && Number.isFinite(duration)
    ? duration
    : null;
}

function pipelinePayloadSourceId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const sourceId = (value as Record<string, unknown>).sourceId;
  return typeof sourceId === 'string' && sourceId.length > 0 ? sourceId : null;
}

function pipelinePayloadResponseView(value: unknown): SourceView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const responseView = (value as Record<string, unknown>).responseView;
  if (
    !responseView ||
    typeof responseView !== 'object' ||
    Array.isArray(responseView)
  )
    return null;
  const view = responseView as Record<string, unknown>;
  if (
    typeof view.sourceId !== 'string' ||
    typeof view.workId !== 'string' ||
    typeof view.revision !== 'number' ||
    !Number.isSafeInteger(view.revision) ||
    view.revision < 1 ||
    typeof view.status !== 'string' ||
    !Array.isArray(view.allowedActions)
  )
    return null;
  return responseView as SourceView;
}

export class SqlSourceRepository
  implements SourceRepository, RemoteImportEnqueuer
{
  constructor(
    private readonly sql: Sql,
    private readonly codec: SourceCredentialCodec,
    private readonly newId: () => string = () => randomUUID(),
  ) {}

  async createManual(input: CreateManualSourceRecord): Promise<{
    source: SourceView;
    created: boolean;
  }> {
    try {
      return await this.sql.begin(async (tx) => {
        if (input.requestKey) {
          const existing = await this.findByRequestKey(
            tx,
            input.workId,
            input.actorId,
            input.requestKey,
          );
          if (existing) {
            if (existing.requestFingerprint !== input.requestFingerprint)
              throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
            return {
              source: await this.toSourceView(tx, existing),
              created: false,
            };
          }
        }

        const inserted = await tx<{ id: string }[]>`
          insert into sources
            (id, work_id, actor_id, input_kind, status, role, url_fingerprint,
             host, filename, request_key, request_fingerprint)
          values
            (${input.id}, ${input.workId}, ${input.actorId}, ${input.inputKind},
             'needs_manual_upload', ${input.role}, ${input.urlFingerprint},
             ${input.host}, ${input.filename}, ${input.requestKey},
             ${input.requestFingerprint})
          on conflict do nothing
          returning id`;
        if (!inserted[0]) {
          if (input.requestKey) {
            const existing = await this.findByRequestKey(
              tx,
              input.workId,
              input.actorId,
              input.requestKey,
            );
            if (existing?.requestFingerprint === input.requestFingerprint)
              return {
                source: await this.toSourceView(tx, existing),
                created: false,
              };
            if (existing)
              throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
          }
          throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
        }
        const row = await this.findSource(tx, input.workId, input.id);
        if (!row) throw new Error('SOURCE_NOT_FOUND');
        return { source: await this.toSourceView(tx, row), created: true };
      });
    } catch (error) {
      if (
        input.requestKey &&
        (error as { code?: string } | null)?.code === '23505'
      ) {
        const existing = await this.findByRequestKey(
          this.sql,
          input.workId,
          input.actorId,
          input.requestKey,
        );
        if (!existing)
          throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
        if (existing.requestFingerprint !== input.requestFingerprint)
          throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
        return {
          source: await this.toSourceView(this.sql, existing),
          created: false,
        };
      }
      throw error;
    }
  }

  async enqueue(input: {
    sourceId: string;
    workId: string;
    actorId: string;
    inputKind: SourceView['inputKind'];
    provider: string;
    adapterVersion: string;
    role: SourceRole;
    host: string;
    urlFingerprint: string;
    filename: string;
    requestKey: string | null;
    requestFingerprint: string;
    fetchUrl: string;
    credentialExpiresAt: Date;
  }): Promise<SourceView> {
    try {
      return await this.sql.begin(async (tx) => {
        if (input.requestKey) {
          const existing = await this.findByRequestKey(
            tx,
            input.workId,
            input.actorId,
            input.requestKey,
          );
          if (existing) {
            if (existing.requestFingerprint !== input.requestFingerprint)
              throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
            return this.toSourceView(tx, existing);
          }
        }

        const credentialId = `credential-${this.newId()}`;
        const importId = `import-${this.newId()}`;
        const runId = `run-${this.newId()}`;
        const stepId = `step-${this.newId()}`;
        const material = this.codec.encrypt({
          plaintext: input.fetchUrl,
          sourceId: input.sourceId,
          sourceRevision: 1,
          urlFingerprint: input.urlFingerprint,
        });

        const inserted = await tx<{ id: string }[]>`
          insert into sources
            (id, work_id, actor_id, input_kind, provider, adapter_version,
             status, role, url_fingerprint, host, filename, request_key,
             request_fingerprint, credential_expires_at)
          values
            (${input.sourceId}, ${input.workId}, ${input.actorId},
             ${input.inputKind}, ${input.provider}, ${input.adapterVersion},
             'queued', ${input.role}, ${input.urlFingerprint}, ${input.host},
             ${input.filename}, ${input.requestKey}, ${input.requestFingerprint},
             ${input.credentialExpiresAt})
          on conflict do nothing
          returning id`;
        if (!inserted[0]) {
          if (input.requestKey) {
            const existing = await this.findByRequestKey(
              tx,
              input.workId,
              input.actorId,
              input.requestKey,
            );
            if (existing?.requestFingerprint === input.requestFingerprint)
              return this.toSourceView(tx, existing);
            if (existing)
              throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
          }
          throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
        }

        await tx`
          insert into source_url_credentials
            (id, source_id, source_revision, key_id, nonce, ciphertext,
             url_fingerprint, expires_at)
          values
            (${credentialId}, ${input.sourceId}, 1, ${material.keyId},
             ${Buffer.from(material.nonce)}, ${Buffer.from(material.ciphertext)},
             ${input.urlFingerprint}, ${input.credentialExpiresAt})`;
        const requestPayload = {
          kind: 'remoteFetch',
          sourceId: input.sourceId,
          importId,
        };
        await tx`
          insert into pipeline_runs
            (id, work_id, operation, request_key, request_fingerprint,
             initiator_id, request_payload)
          values
            (${runId}, ${input.workId}, 'remoteFetch', ${input.requestKey},
             ${input.requestFingerprint}, ${input.actorId},
             ${tx.json(requestPayload)})`;
        await tx`
          insert into pipeline_steps
            (id, run_id, stage, mode, status)
          values
            (${stepId}, ${runId}, 'remoteFetch', 'automatic', 'queued')`;
        await tx`
          insert into remote_imports
            (id, source_id, work_id, actor_id, credential_id, role, status,
             run_id, step_id)
          values
            (${importId}, ${input.sourceId}, ${input.workId}, ${input.actorId},
             ${credentialId}, ${input.role}, 'queued', ${runId}, ${stepId})`;

        const row = await this.findSource(tx, input.workId, input.sourceId);
        if (!row) throw new Error('SOURCE_NOT_FOUND');
        return this.toSourceView(tx, row);
      });
    } catch (error) {
      if (
        input.requestKey &&
        (error as { code?: string } | null)?.code === '23505'
      ) {
        const existing = await this.findByRequestKey(
          this.sql,
          input.workId,
          input.actorId,
          input.requestKey,
        );
        if (!existing)
          throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
        if (existing.requestFingerprint !== input.requestFingerprint)
          throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
        return this.toSourceView(this.sql, existing);
      }
      throw error;
    }
  }

  async replaceUrl(input: ReplaceSourceUrlRecord): Promise<SourceView> {
    try {
      return await this.sql.begin(async (tx) => {
        const sources = await tx<SourceRow[]>`
          ${sourceSelection(tx)}
          where s.work_id = ${input.workId}
            and s.id = ${input.sourceId}
            and w.owner_id = ${input.actorId}
          for update of s`;
        const current = sources[0];
        if (!current) throw new RemoteSourceError('SOURCE_NOT_FOUND');

        if (
          input.ifMatchRevision !== null &&
          input.expectedRevision !== input.ifMatchRevision
        )
          throw new SourceRevisionConflict(
            current.revision,
            await this.toSourceView(tx, current),
          );

        if (input.requestKey) {
          const existing = await this.findPipelineRequest(tx, input);
          if (existing) {
            if (
              existing.requestFingerprint !== input.requestFingerprint ||
              existing.sourceId !== input.sourceId
            )
              throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
            if (existing.responseView) {
              if (
                existing.responseView.sourceId !== input.sourceId ||
                existing.responseView.workId !== input.workId
              )
                throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
              return existing.responseView;
            }
            return this.toSourceView(tx, current);
          }
        }

        if (
          current.revision !== input.expectedRevision ||
          (input.ifMatchRevision !== null &&
            current.revision !== input.ifMatchRevision)
        )
          throw new SourceRevisionConflict(
            current.revision,
            await this.toSourceView(tx, current),
          );

        const nextRevision = current.revision + 1;
        const credentialId = `credential-${this.newId()}`;
        const importId = `import-${this.newId()}`;
        const runId = `run-${this.newId()}`;
        const stepId = `step-${this.newId()}`;
        const material = this.codec.encrypt({
          plaintext: input.fetchUrl,
          sourceId: input.sourceId,
          sourceRevision: nextRevision,
          urlFingerprint: input.urlFingerprint,
        });

        const updated = await tx<{ id: string }[]>`
          update sources
          set input_kind = ${input.inputKind},
              provider = ${input.provider},
              adapter_version = ${input.adapterVersion},
              status = 'queued', revision = revision + 1,
              url_fingerprint = ${input.urlFingerprint}, host = ${input.host},
              filename = ${input.filename},
              credential_expires_at = ${input.credentialExpiresAt},
              artifact_id = null, failure_code = null,
              updated_at = clock_timestamp()
          where id = ${input.sourceId} and work_id = ${input.workId}
            and revision = ${input.expectedRevision}
          returning id`;
        if (!updated[0]) throw new RemoteSourceError('SOURCE_IMPORT_NOT_FOUND');

        await tx`
          update source_url_credentials
          set revoked_at = coalesce(revoked_at, clock_timestamp())
          where source_id = ${input.sourceId} and revoked_at is null`;
        await tx`
          insert into source_url_credentials
            (id, source_id, source_revision, key_id, nonce, ciphertext,
             url_fingerprint, expires_at)
          values
            (${credentialId}, ${input.sourceId}, ${nextRevision},
             ${material.keyId}, ${Buffer.from(material.nonce)},
             ${Buffer.from(material.ciphertext)}, ${input.urlFingerprint},
             ${input.credentialExpiresAt})`;
        const requestPayload = {
          kind: 'remoteFetch',
          sourceId: input.sourceId,
          importId,
          sourceRevision: nextRevision,
        };
        await tx`
          insert into pipeline_runs
            (id, work_id, operation, request_key, request_fingerprint,
             initiator_id, request_payload)
          values
            (${runId}, ${input.workId}, 'remoteFetch', ${input.requestKey},
             ${input.requestFingerprint}, ${input.actorId},
             ${tx.json(requestPayload)})`;
        await tx`
          insert into pipeline_steps
            (id, run_id, stage, mode, status)
          values
            (${stepId}, ${runId}, 'remoteFetch', 'automatic', 'queued')`;
        await tx`
          insert into remote_imports
            (id, source_id, work_id, actor_id, credential_id, role, status,
             run_id, step_id)
          values
            (${importId}, ${input.sourceId}, ${input.workId}, ${input.actorId},
             ${credentialId}, ${current.role}, 'queued', ${runId}, ${stepId})`;

        const row = await this.findSource(tx, input.workId, input.sourceId);
        if (!row) throw new Error('SOURCE_NOT_FOUND');
        const view = await this.toSourceView(tx, row);
        await tx`
          update pipeline_runs
          set request_payload = ${tx.json({
            ...requestPayload,
            responseView: view,
          })}
          where id = ${runId}`;
        return view;
      });
    } catch (error) {
      if (
        input.requestKey &&
        (error as { code?: string } | null)?.code === '23505'
      ) {
        const existing = await this.findPipelineRequest(this.sql, input);
        if (
          !existing ||
          existing.requestFingerprint !== input.requestFingerprint ||
          existing.sourceId !== input.sourceId
        )
          throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
        const sources = await this.sql<SourceRow[]>`
          ${sourceSelection(this.sql)}
          where s.work_id = ${input.workId} and s.id = ${input.sourceId}
            and w.owner_id = ${input.actorId}`;
        if (!sources[0]) throw new RemoteSourceError('SOURCE_NOT_FOUND');
        if (existing.responseView) {
          if (
            existing.responseView.sourceId !== input.sourceId ||
            existing.responseView.workId !== input.workId
          )
            throw new RemoteSourceError('SOURCE_IDEMPOTENCY_CONFLICT');
          return existing.responseView;
        }
        return this.toSourceView(this.sql, sources[0]);
      }
      throw error;
    }
  }

  async get(
    workId: string,
    sourceId: string,
    actorId: string,
  ): Promise<SourceView | undefined> {
    const rows = await this.sql<SourceRow[]>`
      ${sourceSelection(this.sql)}
      where s.work_id = ${workId} and s.id = ${sourceId}
        and w.owner_id = ${actorId}`;
    return rows[0] ? this.toSourceView(this.sql, rows[0]) : undefined;
  }

  async list(workId: string, actorId: string): Promise<SourceView[]> {
    const rows = await this.sql<SourceRow[]>`
      ${sourceSelection(this.sql)}
      where s.work_id = ${workId} and w.owner_id = ${actorId}
      order by s.created_at desc, s.id desc`;
    return Promise.all(rows.map((row) => this.toSourceView(this.sql, row)));
  }

  async getCredential(id: string): Promise<SourceCredentialRecord | undefined> {
    const rows = await this.sql<CredentialRow[]>`
      select id, source_id as "sourceId",
             source_revision as "sourceRevision", key_id as "keyId",
             nonce, ciphertext, url_fingerprint as "urlFingerprint",
             expires_at as "expiresAt", revoked_at as "revokedAt"
      from source_url_credentials
      where id = ${id}`;
    const row = rows[0];
    if (!row) return undefined;
    return {
      ...row,
      nonce: new Uint8Array(row.nonce),
      ciphertext: new Uint8Array(row.ciphertext),
    };
  }

  async revokeCredential(id: string): Promise<void> {
    await this.sql`
      update source_url_credentials
      set revoked_at = coalesce(revoked_at, now())
      where id = ${id}`;
  }

  private async findByRequestKey(
    sql: ISql,
    workId: string,
    actorId: string,
    requestKey: string,
  ): Promise<SourceRow | undefined> {
    const rows = await sql<SourceRow[]>`
      ${sourceSelection(sql)}
      where s.work_id = ${workId} and s.actor_id = ${actorId}
        and s.request_key = ${requestKey}
      limit 1`;
    return rows[0];
  }

  private async findPipelineRequest(
    sql: ISql,
    input: {
      workId: string;
      actorId: string;
      requestKey: string | null;
    },
  ): Promise<
    | {
        requestFingerprint: string;
        sourceId: string | null;
        responseView: SourceView | null;
      }
    | undefined
  > {
    if (!input.requestKey) return undefined;
    const rows = await sql<PipelineRequestRow[]>`
      select request_fingerprint as "requestFingerprint",
             request_payload as payload
      from pipeline_runs
      where work_id = ${input.workId}
        and operation = 'remoteFetch'
        and initiator_id = ${input.actorId}
        and request_key = ${input.requestKey}
      limit 1`;
    const row = rows[0];
    return row
      ? {
          requestFingerprint: row.requestFingerprint,
          sourceId: pipelinePayloadSourceId(row.payload),
          responseView: pipelinePayloadResponseView(row.payload),
        }
      : undefined;
  }

  private async findSource(
    sql: ISql,
    workId: string,
    sourceId: string,
  ): Promise<SourceRow | undefined> {
    const rows = await sql<SourceRow[]>`
      ${sourceSelection(sql)}
      where s.work_id = ${workId} and s.id = ${sourceId}
      limit 1`;
    return rows[0];
  }

  private async importForSource(
    sql: ISql,
    sourceId: string,
  ): Promise<ImportRow | undefined> {
    const rows = await sql<ImportRow[]>`
      select i.id, i.status, i.bytes_received as "bytesReceived",
             i.total_bytes as "totalBytes", i.attempt_no as "attemptNo",
             i.artifact_id as "artifactId", i.failure_code as "failureCode",
             i.run_id as "runId", i.step_id as "stepId", s.status as "stepStatus"
      from remote_imports i
      left join pipeline_steps s on s.id = i.step_id
      where i.source_id = ${sourceId}
      order by i.created_at desc, i.id desc
      limit 1`;
    return rows[0];
  }

  private async mediaForSource(
    sql: ISql,
    row: SourceRow,
  ): Promise<SourceMediaView | null> {
    if (!row.artifactId) return null;
    const rows = await sql<MediaRow[]>`
      select wa.id as "linkId", a.id as "artifactId", a.sha256,
             a.size_bytes as "sizeBytes", a.media_type as "mediaType",
             wa.filename, wa.role, wa.origin, wa.metadata
      from work_artifacts wa
      join artifacts a on a.id = wa.artifact_id
      where wa.work_id = ${row.workId} and wa.artifact_id = ${row.artifactId}
        and wa.origin = 'remoteFile'
      order by wa.created_at desc, wa.id desc
      limit 1`;
    const media = rows[0];
    if (!media) return null;
    const sizeBytes = safeInteger(media.sizeBytes, 'media size');
    return {
      artifactId: media.artifactId,
      linkId: media.linkId,
      sha256: media.sha256,
      sizeBytes,
      mediaType: media.mediaType,
      filename: media.filename,
      durationMs: mediaDuration(media.metadata),
      role: media.role,
      origin: 'remoteFile',
    };
  }

  private async toSourceView(sql: ISql, row: SourceRow): Promise<SourceView> {
    const latest = await this.importForSource(sql, row.id);
    let progress: SourceProgressView | null = null;
    let run: SourceRunView | null = null;
    if (latest) {
      const latestProgress: SourceProgressView = {
        bytesReceived: safeInteger(latest.bytesReceived, 'bytes received'),
        totalBytes: optionalSafeInteger(latest.totalBytes, 'total bytes'),
        attemptNo: latest.attemptNo,
      };
      progress = latestProgress;
      run = {
        ...latestProgress,
        runId: latest.runId,
        stepId: latest.stepId,
        status: latest.stepStatus ?? latest.status,
        statusUrl: `/api/v1/runs/${encodeURIComponent(latest.runId)}`,
      };
    }
    const media = await this.mediaForSource(sql, row);
    const failure: SourceFailureView | null = sourceFailureView(
      row.status,
      row.failureCode,
    );
    return {
      sourceId: row.id,
      workId: row.workId,
      revision: row.revision,
      inputKind: row.inputKind,
      provider: row.provider,
      adapterVersion: row.adapterVersion,
      status: row.status,
      role: row.role,
      host: row.host,
      urlFingerprint: row.urlFingerprint,
      filename: row.filename,
      credentialExpiresAt: row.credentialExpiresAt
        ? iso(row.credentialExpiresAt)
        : null,
      run,
      progress,
      media,
      failure,
      allowedActions: sourceAllowedActions(row.status, row.failureCode),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    };
  }
}

export function sourceCredentialMaterialFromRecord(
  record: SourceCredentialRecord,
): SourceCredentialMaterial {
  return {
    keyId: record.keyId,
    nonce: record.nonce,
    ciphertext: record.ciphertext,
  };
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  type AcceptedObject,
  type ArtifactRegistry,
  LocalAcceptedObjects,
} from './accepted-object.js';
import { GenericHttpsDirectAdapter } from './adapters/generic-https-direct.js';
import { UnknownServiceAdapter } from './adapters/unsupported-page.js';
import { type MediaDescriptor, MediaIntake } from './media-intake.js';
import { RemoteFileImporter } from './remote-file-import.js';
import {
  encodeVersionIdentity,
  type FinalizedRemoteImport,
  type FinalizeRemoteImportInput,
  type NormalizedSourceUrl,
  type RemoteHttpRequest,
  type RemoteHttpResponse,
  RemoteImportAttemptInactiveError,
  type RemoteImportCheckpoint,
  type RemoteImportJob,
  type RemoteImportRepository,
  RemoteSourceError,
  type RemoteSourceHttpClient,
  SourceAdapterRegistry,
  type SourceCredentialCodec,
  type SourceCredentialRecord,
  type SourceRepository,
} from './remote-source.js';
import { ResumableObjectStager } from './resumable-object-stager.js';
import type {
  ArtifactWithLink,
  CreateWorkArtifact,
  MediaOrigin,
  WorkArtifactRepository,
} from './work-artifacts.js';
import { DuplicateWorkArtifactError } from './work-artifacts.js';

class MemoryRegistry implements ArtifactRegistry {
  readonly values = new Map<string, AcceptedObject>();
  async get(id: string): Promise<AcceptedObject | undefined> {
    return this.values.get(id);
  }
  async findByContent(
    sha256: string,
    sizeBytes: number,
  ): Promise<AcceptedObject | undefined> {
    return [...this.values.values()].find(
      (value) => value.sha256 === sha256 && value.sizeBytes === sizeBytes,
    );
  }
  async insert(value: AcceptedObject): Promise<void> {
    this.values.set(value.id, value);
  }
}

class MemoryLinks implements WorkArtifactRepository {
  readonly values = new Map<string, ArtifactWithLink>();
  constructor(private readonly registry: MemoryRegistry) {}
  async findByOrigin(
    workId: string,
    origin: MediaOrigin,
    originRef: string,
  ): Promise<ArtifactWithLink | undefined> {
    return [...this.values.values()].find(
      (value) =>
        value.link.workId === workId &&
        value.link.origin === origin &&
        value.link.originRef === originRef,
    );
  }
  async create(input: CreateWorkArtifact): Promise<ArtifactWithLink> {
    if (input.originRef) {
      const duplicate = await this.findByOrigin(
        input.workId,
        input.origin,
        input.originRef,
      );
      if (duplicate) throw new DuplicateWorkArtifactError();
    }
    const artifact = this.registry.values.get(input.artifactId);
    if (!artifact) throw new Error('artifact missing');
    const value: ArtifactWithLink = {
      artifact,
      link: {
        id: input.id,
        workId: input.workId,
        artifactId: input.artifactId,
        role: input.role,
        origin: input.origin,
        originRef: input.originRef,
        filename: input.filename,
        actorId: input.actorId,
        metadata: input.metadata,
        createdAt: '2026-12-25T00:00:00.000Z',
      },
    };
    this.values.set(value.link.id, value);
    return value;
  }
  async list(workId: string, actorId: string): Promise<ArtifactWithLink[]> {
    return [...this.values.values()].filter(
      (value) => value.link.workId === workId && value.link.actorId === actorId,
    );
  }
  async get(
    workId: string,
    linkId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined> {
    const value = this.values.get(linkId);
    return value?.link.workId === workId && value.link.actorId === actorId
      ? value
      : undefined;
  }
}

function makeJob(
  importId: string,
  credentialId: string,
  filename: string,
): RemoteImportJob {
  return {
    id: importId,
    sourceId: `source-${importId}`,
    sourceRevision: 1,
    workId: 'work-1',
    actorId: 'operator-1',
    credentialId,
    role: 'video',
    status: 'queued',
    stagingKey: null,
    bytesReceived: 0,
    bytesConsumed: 0,
    totalBytes: null,
    versionIdentity: null,
    sha256: null,
    attemptNo: 0,
    artifactId: null,
    failureCode: null,
    runId: `run-${importId}`,
    stepId: `step-${importId}`,
    firstStartedAt: null,
    host: 'fixture.example',
    urlFingerprint: 'b'.repeat(64),
    provider: 'https-test',
    adapterVersion: '1',
    filename,
  };
}

class MemoryImports implements RemoteImportRepository {
  readonly jobs = new Map<string, RemoteImportJob>();
  constructor(
    private readonly registry: MemoryRegistry,
    private readonly links: MemoryLinks,
  ) {}
  add(job: RemoteImportJob): void {
    this.jobs.set(job.id, job);
  }
  get(id: string): RemoteImportJob {
    const job = this.jobs.get(id);
    if (!job) throw new Error('job missing');
    return job;
  }
  async findByStepId(stepId: string): Promise<RemoteImportJob | undefined> {
    return [...this.jobs.values()].find((job) => job.stepId === stepId);
  }
  async beginAttempt(importId: string, now: Date): Promise<RemoteImportJob> {
    const job = this.get(importId);
    const updated: RemoteImportJob = {
      ...job,
      status: 'fetching',
      failureCode: null,
      attemptNo: job.attemptNo + 1,
      firstStartedAt: job.firstStartedAt ?? now,
    };
    this.jobs.set(importId, updated);
    return updated;
  }
  async updateCheckpoint(
    importId: string,
    checkpoint: RemoteImportCheckpoint,
    _expectedAttemptNo?: number,
  ): Promise<void> {
    const job = this.get(importId);
    this.jobs.set(importId, {
      ...job,
      stagingKey: checkpoint.stagingKey,
      bytesReceived: checkpoint.bytesCommitted,
      bytesConsumed: checkpoint.bytesConsumed,
      totalBytes: checkpoint.totalBytes,
      versionIdentity: checkpoint.versionIdentity,
      sha256: checkpoint.sha256,
    });
  }
  async finalizeAccepted(
    input: FinalizeRemoteImportInput,
  ): Promise<FinalizedRemoteImport> {
    const media = await input.accept({
      artifacts: this.registry,
      links: this.links,
    });
    this.jobs.set(input.importId, {
      ...this.get(input.importId),
      status: 'accepted',
      artifactId: media.artifact.id,
      sha256: media.artifact.sha256,
      stagingKey: null,
    });
    return { media, sha256: media.artifact.sha256 };
  }
  async markRetryableFailure(
    importId: string,
    failureCode: string,
    expectedAttemptNo?: number,
  ): Promise<void> {
    const current = this.get(importId);
    if (
      expectedAttemptNo !== undefined &&
      current.attemptNo !== expectedAttemptNo
    )
      return;
    this.jobs.set(importId, {
      ...current,
      status: 'queued',
      failureCode,
    });
  }
  async markTerminalFailure(
    importId: string,
    status: 'failed' | 'expired',
    failureCode: string,
    expectedAttemptNo?: number,
  ): Promise<void> {
    const current = this.get(importId);
    if (
      expectedAttemptNo !== undefined &&
      current.attemptNo !== expectedAttemptNo
    )
      return;
    this.jobs.set(importId, {
      ...current,
      status,
      failureCode,
      stagingKey: null,
    });
  }
}

class CredentialSource
  implements Pick<SourceRepository, 'getCredential' | 'revokeCredential'>
{
  readonly records = new Map<string, SourceCredentialRecord>();
  add(id: string, sourceId: string, url: string): void {
    this.records.set(id, {
      id,
      sourceId,
      sourceRevision: 1,
      keyId: 'test',
      nonce: new Uint8Array(12),
      ciphertext: new Uint8Array(17),
      urlFingerprint: 'b'.repeat(64),
      expiresAt: new Date(Date.now() + 60_000),
      revokedAt: null,
      url,
    } as SourceCredentialRecord & { url: string });
  }
  async getCredential(id: string): Promise<SourceCredentialRecord | undefined> {
    return this.records.get(id);
  }
  async revokeCredential(id: string): Promise<void> {
    const record = this.records.get(id);
    if (record) this.records.set(id, { ...record, revokedAt: new Date() });
  }
}

const codec: SourceCredentialCodec = {
  encrypt: () => ({
    keyId: 'test',
    nonce: new Uint8Array(12),
    ciphertext: new Uint8Array(17),
  }),
  decrypt: (record) => (record as SourceCredentialRecord & { url: string }).url,
};

function response(input: {
  statusCode: number;
  chunks: readonly Uint8Array[];
  contentType?: string | null;
  contentLength?: number | null;
  contentRange?: RemoteHttpResponse['contentRange'];
  etag?: string | null;
  failAfterChunks?: boolean;
}): RemoteHttpResponse {
  const etag = input.etag ?? null;
  return {
    statusCode: input.statusCode,
    contentType: input.contentType ?? 'video/mp4',
    contentLength: input.contentLength ?? null,
    contentRange: input.contentRange ?? null,
    etag,
    lastModified: null,
    versionIdentity: encodeVersionIdentity({ etag, lastModified: null }),
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of input.chunks) yield chunk;
        if (input.failAfterChunks)
          throw new RemoteSourceError('SOURCE_INCOMPLETE');
      },
    },
    dispose() {},
  };
}

function adapterUrl(host: string, path: string): NormalizedSourceUrl {
  const url = `https://${host}${path}?token=secret`;
  return {
    url,
    host,
    port: 443,
    fingerprint: createHash('sha256').update(url).digest('hex'),
  };
}

async function withHarness(
  run: (harness: {
    root: string;
    staging: string;
    intake: MediaIntake;
    registry: MemoryRegistry;
    links: MemoryLinks;
    imports: MemoryImports;
    credentials: CredentialSource;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-remote-import-'));
  try {
    const registry = new MemoryRegistry();
    const links = new MemoryLinks(registry);
    const validator = {
      async validate(): Promise<MediaDescriptor> {
        return {
          kind: 'video',
          mediaType: 'video/mp4',
          metadata: { probeVersion: 1, durationMs: 1000 },
        };
      },
    };
    const objects = new LocalAcceptedObjects(join(root, 'objects'), registry);
    const intake = new MediaIntake(
      validator,
      objects,
      links,
      (() => {
        let sequence = 0;
        return () => `link-${++sequence}`;
      })(),
    );
    await run({
      root,
      staging: join(root, 'staging'),
      intake,
      registry,
      links,
      imports: new MemoryImports(registry, links),
      credentials: new CredentialSource(),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function importer(
  intake: MediaIntake,
  imports: MemoryImports,
  credentials: CredentialSource,
  http: RemoteSourceHttpClient,
  staging: string,
): RemoteFileImporter {
  return new RemoteFileImporter(
    () => intake,
    imports,
    credentials,
    codec,
    http,
    {
      normalize(value: string): NormalizedSourceUrl {
        const url = new URL(value);
        return {
          url: url.href,
          host: url.hostname,
          port: 443,
          fingerprint: createHash('sha256').update(url.href).digest('hex'),
        };
      },
    },
    new ResumableObjectStager(staging),
    { maxBytes: 1024, timeoutMs: 60_000, idleTimeoutMs: 10_000 },
  );
}

function runOptions(maxAttempts = 4, attemptNo = 1) {
  return {
    stepId: 'step-test',
    attemptId: 'attempt-test',
    attemptNo,
    workerId: 'worker-test',
    maxAttempts,
  };
}

describe('remote file import through shared MediaIntake', () => {
  it('accepts direct and fixture-adapter sources through one intake with remoteFile provenance', async () => {
    await withHarness(async (harness) => {
      const fixture = Buffer.from('fixture-media-bytes');
      const registry = new SourceAdapterRegistry([
        new GenericHttpsDirectAdapter(),
        {
          provider: 'fixture-video',
          adapterVersion: 'fixture-1',
          supports: (input) =>
            input.requestedKind === 'videoPage' &&
            input.url.host === 'fixture.example',
          resolve: (input) => ({
            inputKind: 'videoPage',
            provider: 'fixture-video',
            adapterVersion: 'fixture-1',
            outcome: 'fetch',
            fetchUrl: input.url.url,
          }),
        },
        new UnknownServiceAdapter(),
      ]);
      const direct = registry.resolve({
        requestedKind: 'directFile',
        url: adapterUrl('fixture.example', '/direct.mp4'),
      });
      const page = registry.resolve({
        requestedKind: 'videoPage',
        url: adapterUrl('fixture.example', '/watch/1'),
      });
      assert.equal(direct.outcome, 'fetch');
      assert.equal(page.outcome, 'fetch');

      for (const [index, resolution] of [direct, page].entries()) {
        const importId = `import-${index + 1}`;
        const credentialId = `credential-${index + 1}`;
        const job = makeJob(importId, credentialId, `source-${index + 1}.mp4`);
        harness.imports.add(job);
        harness.credentials.add(
          credentialId,
          job.sourceId,
          resolution.fetchUrl as string,
        );
        const remote = importer(
          harness.intake,
          harness.imports,
          harness.credentials,
          {
            async open() {
              return response({
                statusCode: 200,
                chunks: [fixture],
                contentLength: fixture.length,
                etag: '"fixture-v1"',
              });
            },
          },
          harness.staging,
        );
        const accepted = await remote.run(job, runOptions());
        assert.equal(
          accepted.sha256,
          createHash('sha256').update(fixture).digest('hex'),
        );
        assert.equal(harness.imports.get(importId).status, 'accepted');
      }

      assert.equal(harness.links.values.size, 2);
      for (const value of harness.links.values.values()) {
        assert.equal(value.link.origin, 'remoteFile');
        assert.ok(value.link.originRef?.startsWith('remote-import:import-'));
        assert.equal(
          JSON.stringify(value.link.metadata).includes('secret'),
          false,
        );
        assert.equal('url' in value.link.metadata, false);
      }
      assert.deepEqual(await readdir(harness.staging), []);
    });
  });

  it('reports HTML and expired URLs as distinct terminal failures without artifacts', async () => {
    await withHarness(async (harness) => {
      const cases = [
        {
          id: 'html',
          response: response({
            statusCode: 200,
            contentType: 'text/html',
            chunks: [Buffer.from('<!doctype html><html></html>')],
          }),
          expectedCode: 'SOURCE_RESPONSE_NOT_MEDIA',
          expectedStatus: 'failed',
        },
        {
          id: 'expired',
          response: response({
            statusCode: 403,
            contentType: 'application/json',
            chunks: [Buffer.from('{}')],
          }),
          expectedCode: 'SOURCE_URL_EXPIRED',
          expectedStatus: 'expired',
        },
      ] as const;
      for (const testCase of cases) {
        const job = makeJob(
          `import-${testCase.id}`,
          `credential-${testCase.id}`,
          `${testCase.id}.mp4`,
        );
        harness.imports.add(job);
        harness.credentials.add(
          job.credentialId,
          job.sourceId,
          `https://fixture.example/${testCase.id}?token=secret`,
        );
        const remote = importer(
          harness.intake,
          harness.imports,
          harness.credentials,
          { open: async () => testCase.response },
          harness.staging,
        );
        await assert.rejects(() => remote.run(job, runOptions()), {
          message: testCase.expectedCode,
        });
        const failed = harness.imports.get(job.id);
        assert.equal(failed.status, testCase.expectedStatus);
        assert.equal(failed.failureCode, testCase.expectedCode);
        assert.equal(failed.artifactId, null);
      }
      assert.equal(harness.links.values.size, 0);
      assert.equal(harness.registry.values.size, 0);
      assert.deepEqual(await readdir(harness.staging), []);
    });
  });

  it('keeps a checkpoint for retry, resumes with Range, and cleans the temp on terminal expiry', async () => {
    await withHarness(async (harness) => {
      const bytes = Buffer.from('0123456789abcdef');
      const job = makeJob('import-resume', 'credential-resume', 'resume.mp4');
      harness.imports.add(job);
      harness.credentials.add(
        job.credentialId,
        job.sourceId,
        'https://fixture.example/resume.mp4?token=secret',
      );
      let calls = 0;
      const http: RemoteSourceHttpClient = {
        async open(request: RemoteHttpRequest) {
          calls += 1;
          if (calls === 1)
            return response({
              statusCode: 200,
              chunks: [bytes.subarray(0, 6)],
              contentLength: bytes.length,
              etag: '"v1"',
              failAfterChunks: true,
            });
          assert.equal(request.range?.offsetBytes, 6);
          assert.equal(request.range?.ifRange, '"v1"');
          return response({
            statusCode: 410,
            contentType: 'application/json',
            chunks: [Buffer.from('{}')],
          });
        },
      };
      const remote = importer(
        harness.intake,
        harness.imports,
        harness.credentials,
        http,
        harness.staging,
      );
      await assert.rejects(() => remote.run(job, runOptions()), {
        message: 'SOURCE_INCOMPLETE',
      });
      const interrupted = harness.imports.get(job.id);
      assert.equal(interrupted.bytesReceived, 6);
      assert.ok(interrupted.stagingKey);
      const tempPath = new ResumableObjectStager(harness.staging).pathFor(
        interrupted.stagingKey,
      );
      assert.equal((await stat(tempPath)).size, 6);

      await assert.rejects(() => remote.run(interrupted, runOptions()), {
        message: 'SOURCE_URL_EXPIRED',
      });
      const expired = harness.imports.get(job.id);
      assert.equal(expired.status, 'expired');
      assert.equal(expired.failureCode, 'SOURCE_URL_EXPIRED');
      assert.equal(expired.stagingKey, null);
      await assert.rejects(() => stat(tempPath));
      assert.equal(harness.links.values.size, 0);
    });
  });

  it('terminalizes an exhausted temporary failure, cleans its temp and revokes the credential', async () => {
    await withHarness(async (harness) => {
      const bytes = Buffer.from('0123456789abcdef');
      const job = makeJob(
        'import-exhausted',
        'credential-exhausted',
        'exhausted.mp4',
      );
      harness.imports.add(job);
      harness.credentials.add(
        job.credentialId,
        job.sourceId,
        'https://fixture.example/exhausted.mp4?token=secret',
      );
      const remote = importer(
        harness.intake,
        harness.imports,
        harness.credentials,
        {
          async open() {
            return response({
              statusCode: 200,
              chunks: [bytes.subarray(0, 6)],
              contentLength: bytes.length,
              etag: '"v1"',
              failAfterChunks: true,
            });
          },
        },
        harness.staging,
      );

      await assert.rejects(() => remote.run(job, runOptions(1)), {
        message: 'SOURCE_INCOMPLETE',
      });
      const failed = harness.imports.get(job.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.failureCode, 'SOURCE_INCOMPLETE');
      assert.equal(failed.artifactId, null);
      assert.equal(failed.stagingKey, null);
      assert.notEqual(
        harness.credentials.records.get(job.credentialId)?.revokedAt,
        null,
      );
      assert.equal(harness.registry.values.size, 0);
      assert.equal(harness.links.values.size, 0);
      assert.deepEqual(await readdir(harness.staging), []);
    });
  });

  it('uses the pipeline attempt number when terminalizing exhausted retries', async () => {
    await withHarness(async (harness) => {
      const bytes = Buffer.from('0123456789abcdef');
      const job = makeJob(
        'import-pipeline-attempt',
        'credential-pipeline-attempt',
        'pipeline-attempt.mp4',
      );
      harness.imports.add(job);
      harness.credentials.add(
        job.credentialId,
        job.sourceId,
        'https://fixture.example/pipeline-attempt.mp4?token=secret',
      );
      const remote = importer(
        harness.intake,
        harness.imports,
        harness.credentials,
        {
          async open() {
            return response({
              statusCode: 200,
              chunks: [bytes.subarray(0, 6)],
              contentLength: bytes.length,
              etag: '"v1"',
              failAfterChunks: true,
            });
          },
        },
        harness.staging,
      );

      await assert.rejects(() => remote.run(job, runOptions(4, 4)), {
        message: 'SOURCE_INCOMPLETE',
      });
      const failed = harness.imports.get(job.id);
      assert.equal(failed.attemptNo, 1);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.failureCode, 'SOURCE_INCOMPLETE');
      assert.equal(failed.stagingKey, null);
      assert.notEqual(
        harness.credentials.records.get(job.credentialId)?.revokedAt,
        null,
      );
      assert.deepEqual(await readdir(harness.staging), []);
    });
  });

  it('leaves a stale attempt untouched but terminalizes a cancelled attempt', async () => {
    await withHarness(async (harness) => {
      const bytes = Buffer.from('0123456789abcdef');
      for (const reason of ['stale', 'cancelled'] as const) {
        const job = makeJob(
          `import-${reason}`,
          `credential-${reason}`,
          `${reason}.mp4`,
        );
        harness.imports.add(job);
        harness.credentials.add(
          job.credentialId,
          job.sourceId,
          `https://fixture.example/${reason}.mp4?token=secret`,
        );
        harness.imports.finalizeAccepted = async () => {
          throw new RemoteImportAttemptInactiveError(reason);
        };
        const remote = importer(
          harness.intake,
          harness.imports,
          harness.credentials,
          {
            async open() {
              return response({
                statusCode: 200,
                chunks: [bytes],
                contentLength: bytes.length,
                etag: '"v1"',
              });
            },
          },
          harness.staging,
        );

        await assert.rejects(() => remote.run(job, runOptions()), {
          message: 'SOURCE_ABORTED',
        });
        const result = harness.imports.get(job.id);
        if (reason === 'stale') {
          assert.equal(result.status, 'fetching');
          assert.ok(result.stagingKey);
          await stat(
            new ResumableObjectStager(harness.staging).pathFor(
              result.stagingKey,
            ),
          );
          assert.equal(
            harness.credentials.records.get(job.credentialId)?.revokedAt,
            null,
          );
        } else {
          assert.equal(result.status, 'failed');
          assert.equal(result.failureCode, 'SOURCE_ABORTED');
          assert.equal(result.stagingKey, null);
          assert.notEqual(
            harness.credentials.records.get(job.credentialId)?.revokedAt,
            null,
          );
        }
      }
    });
  });

  it('does not revoke a credential when a stale attempt reports terminal failure', async () => {
    await withHarness(async (harness) => {
      const job = makeJob(
        'import-stale-terminal',
        'credential-stale-terminal',
        'stale.mp4',
      );
      harness.imports.add(job);
      harness.credentials.add(
        job.credentialId,
        job.sourceId,
        'https://fixture.example/stale.mp4?token=secret',
      );
      const remote = importer(
        harness.intake,
        harness.imports,
        harness.credentials,
        {
          async open() {
            const current = harness.imports.get(job.id);
            harness.imports.jobs.set(job.id, {
              ...current,
              attemptNo: current.attemptNo + 1,
              status: 'fetching',
            });
            return response({
              statusCode: 404,
              contentType: 'text/html',
              chunks: [Buffer.from('<html>gone</html>')],
            });
          },
        },
        harness.staging,
      );

      await assert.rejects(() => remote.run(job, runOptions()), {
        message: 'SOURCE_NOT_FOUND',
      });
      const current = harness.imports.get(job.id);
      assert.equal(current.attemptNo, 2);
      assert.equal(current.status, 'fetching');
      assert.equal(
        harness.credentials.records.get(job.credentialId)?.revokedAt,
        null,
      );
    });
  });
});

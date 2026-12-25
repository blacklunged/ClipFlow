import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  type RemoteImportJob,
  type RemoteImportRepository,
  RemoteSourceError,
} from '../sources/remote-source.js';
import { BackgroundRemoteImportHandler } from './background-remote-import.js';
import type { PipelineStepExecutionContext } from './worker-runner.js';

function job(overrides: Partial<RemoteImportJob> = {}): RemoteImportJob {
  return {
    id: 'import-1',
    sourceId: 'source-1',
    sourceRevision: 1,
    workId: 'work-1',
    actorId: 'operator-1',
    credentialId: 'credential-1',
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
    runId: 'run-1',
    stepId: 'step-1',
    firstStartedAt: null,
    host: 'fixture.example',
    urlFingerprint: 'a'.repeat(64),
    provider: 'https-direct',
    adapterVersion: '1',
    filename: 'fixture.mp4',
    ...overrides,
  };
}

function context(): PipelineStepExecutionContext {
  return {
    stepId: 'step-1',
    attemptId: 'attempt-1',
    attemptNo: 1,
    workerId: 'worker-1',
    signal: new AbortController().signal,
  };
}

function repository(value: RemoteImportJob): RemoteImportRepository {
  return {
    findByStepId: async () => value,
    beginAttempt: async () => value,
    updateCheckpoint: async () => undefined,
    finalizeAccepted: async () => {
      throw new Error('finalizeAccepted is not expected in this test');
    },
    markRetryableFailure: async () => undefined,
    markTerminalFailure: async () => undefined,
  };
}

describe('background remote import handler', () => {
  it('executes queued imports and returns the accepted artifact', async () => {
    let calls = 0;
    const handler = new BackgroundRemoteImportHandler(repository(job()), {
      async run() {
        calls += 1;
        return { artifactId: 'artifact-1', sha256: 'b'.repeat(64) };
      },
    });
    assert.deepEqual(await handler.execute(context()), {
      id: 'artifact-1',
      revision: 1,
    });
    assert.equal(calls, 1);
  });

  it('replays an accepted result without downloading or creating another artifact', async () => {
    let calls = 0;
    const handler = new BackgroundRemoteImportHandler(
      repository(job({ status: 'accepted', artifactId: 'artifact-reused' })),
      {
        async run() {
          calls += 1;
          throw new Error('must not redownload');
        },
      },
    );
    assert.deepEqual(await handler.execute(context()), {
      id: 'artifact-reused',
      revision: 1,
    });
    assert.equal(calls, 0);
  });

  it('preserves distinct HTML and expired pipeline failure codes without retrying them', async () => {
    const cases = [
      ['SOURCE_RESPONSE_NOT_MEDIA', 'validation'],
      ['SOURCE_URL_EXPIRED', 'permanent'],
    ] as const;
    for (const [code, category] of cases) {
      const handler = new BackgroundRemoteImportHandler(repository(job()), {
        async run() {
          throw new RemoteSourceError(code, { retryable: false });
        },
      });
      await assert.rejects(
        () => handler.execute(context()),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          const failure = (
            error as Error & {
              failure?: { category: string; code: string };
            }
          ).failure;
          return failure?.code === code && failure.category === category;
        },
      );
    }
  });

  it('does not retry a terminal HTML job on a fresh attempt', async () => {
    let calls = 0;
    const handler = new BackgroundRemoteImportHandler(
      repository(
        job({ status: 'failed', failureCode: 'SOURCE_RESPONSE_NOT_MEDIA' }),
      ),
      {
        async run() {
          calls += 1;
          return { artifactId: 'unexpected', sha256: 'c'.repeat(64) };
        },
      },
    );
    await assert.rejects(() => handler.execute(context()), {
      message: 'SOURCE_RESPONSE_NOT_MEDIA',
    });
    assert.equal(calls, 0);
  });
});

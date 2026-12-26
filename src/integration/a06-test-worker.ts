import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { ClientRequest } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { hostname } from 'node:os';
import postgres from 'postgres';
import {
  positiveInteger,
  remoteSourceConfig,
  sourceUrlKey,
  sourceUrlKeyId,
} from '../config.js';
import {
  SourceHttpClient,
  type SourceHttpsTransport,
} from '../infrastructure/http/source-http-client.js';
import type {
  ResolvedSourceAddress,
  SourceNetworkPolicyPort,
} from '../infrastructure/http/source-network-policy.js';
import { HttpsSourceUrlNormalizer } from '../infrastructure/http/source-url.js';
import { FfmpegDecoder } from '../infrastructure/media/ffmpeg-decoder.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { SqlRemoteImportRepository } from '../infrastructure/storage/sql-remote-import-repository.js';
import {
  AesGcmSourceCredentialCodec,
  SqlSourceRepository,
} from '../infrastructure/storage/sql-source-repository.js';
import { BackgroundRemoteImportHandler } from '../modules/pipeline/background-remote-import.js';
import { PipelineWorkerRunner } from '../modules/pipeline/worker-runner.js';
import { LocalAcceptedObjects } from '../modules/sources/accepted-object.js';
import { MediaIntake } from '../modules/sources/media-intake.js';
import { RoleMediaValidator } from '../modules/sources/media-validator.js';
import { RemoteFileImporter } from '../modules/sources/remote-file-import.js';
import { RemoteSourceError } from '../modules/sources/remote-source.js';
import { ResumableObjectStager } from '../modules/sources/resumable-object-stager.js';

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl)
  throw new Error('DATABASE_URL is required for the A06 test worker');

const fixtureHost = process.env.TEST_A06_REMOTE_HOST?.trim() || 'fixture.test';
const fixturePort = positiveInteger(
  process.env.TEST_A06_REMOTE_PORT,
  0,
  'TEST_A06_REMOTE_PORT',
  65535,
);
if (fixturePort === 0)
  throw new Error('TEST_A06_REMOTE_PORT must be set for the A06 test worker');

const artifactDir = process.env.CLIPFLOW_ARTIFACT_DIR ?? '.clipflow/artifacts';
const stagingDir = process.env.CLIPFLOW_STAGING_DIR ?? '.clipflow/staging';
const ffprobeTimeoutMs = positiveInteger(
  process.env.CLIPFLOW_FFPROBE_TIMEOUT_MS,
  30_000,
  'CLIPFLOW_FFPROBE_TIMEOUT_MS',
);
const ffmpegTimeoutMs = positiveInteger(
  process.env.CLIPFLOW_FFMPEG_TIMEOUT_MS,
  60_000,
  'CLIPFLOW_FFMPEG_TIMEOUT_MS',
);
const leaseDurationMs = positiveInteger(
  process.env.CLIPFLOW_WORKER_LEASE_MS,
  5_000,
  'CLIPFLOW_WORKER_LEASE_MS',
);
const heartbeatIntervalMs = positiveInteger(
  process.env.CLIPFLOW_WORKER_HEARTBEAT_MS,
  Math.max(1, Math.floor(leaseDurationMs / 3)),
  'CLIPFLOW_WORKER_HEARTBEAT_MS',
);
if (heartbeatIntervalMs >= leaseDurationMs)
  throw new Error(
    'CLIPFLOW_WORKER_HEARTBEAT_MS must be less than CLIPFLOW_WORKER_LEASE_MS',
  );
const pollIntervalMs = positiveInteger(
  process.env.CLIPFLOW_WORKER_POLL_MS,
  50,
  'CLIPFLOW_WORKER_POLL_MS',
);
const remoteConfig = remoteSourceConfig(process.env);
const workerId =
  process.env.CLIPFLOW_WORKER_ID?.trim() ||
  `a06-test-worker-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;

class FixtureOnlyPolicy implements SourceNetworkPolicyPort {
  async resolveAllowed(hostnameValue: string): Promise<ResolvedSourceAddress> {
    if (hostnameValue !== fixtureHost)
      throw new RemoteSourceError('SOURCE_HOST_BLOCKED');
    return { address: '127.0.0.1', family: 4 };
  }
}

class LoopbackFixtureTransport implements SourceHttpsTransport {
  request(options: RequestOptions): ClientRequest {
    if (options.hostname !== '127.0.0.1')
      throw new Error('A06 fixture transport accepts only the fixture address');
    return httpsRequest({
      ...options,
      hostname: '127.0.0.1',
      port: fixturePort,
      rejectUnauthorized: false,
    });
  }
}

const db = postgres(databaseUrl);
const probe = new FfprobeMediaProbe(
  process.env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe',
  ffprobeTimeoutMs,
);
const decoder = new FfmpegDecoder(
  process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg',
  ffmpegTimeoutMs,
);
const validator = new RoleMediaValidator(probe, decoder);
const credentials = new AesGcmSourceCredentialCodec({
  key: sourceUrlKey(process.env),
  keyId: sourceUrlKeyId(process.env),
});
const sources = new SqlSourceRepository(db, credentials);
const imports = new SqlRemoteImportRepository(db);
const sourceUrls = new HttpsSourceUrlNormalizer();
const sourceHttp = new SourceHttpClient(sourceUrls, new FixtureOnlyPolicy(), {
  timeoutMs: remoteConfig.timeoutMs,
  idleTimeoutMs: remoteConfig.idleTimeoutMs,
  maxRedirects: remoteConfig.maxRedirects,
  maxHeaderBytes: remoteConfig.maxHeaderBytes,
  transport: new LoopbackFixtureTransport(),
});
const importer = new RemoteFileImporter(
  (repositories) =>
    new MediaIntake(
      validator,
      new LocalAcceptedObjects(artifactDir, repositories.artifacts),
      repositories.links,
    ),
  imports,
  sources,
  credentials,
  sourceHttp,
  sourceUrls,
  new ResumableObjectStager(stagingDir, undefined, {
    minFreeDiskBytes: remoteConfig.minFreeDiskBytes,
  }),
  {
    maxBytes: remoteConfig.maxBytes,
    timeoutMs: remoteConfig.timeoutMs,
    idleTimeoutMs: remoteConfig.idleTimeoutMs,
  },
);
const remoteImport = new BackgroundRemoteImportHandler(imports, importer, 4);
const runner = new PipelineWorkerRunner(db, {
  workerId,
  handlers: {
    remoteFetch: (context) => remoteImport.execute(context),
  },
  leaseDurationMs,
  heartbeatIntervalMs,
  pollIntervalMs,
  retryPolicy: () => ({
    maxAttempts: 4,
    maxDelayMs: 1_000,
    backoff: { kind: 'fixed', delayMs: 50 },
  }),
});

const shutdown = new AbortController();
const stop = (): void => shutdown.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

process.stdout.write(`ClipFlow A06 test worker ${workerId} started\n`);
async function runWorker(): Promise<void> {
  try {
    await runner.run(shutdown.signal);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await db.end();
    process.stdout.write('ClipFlow A06 test worker stopped\n');
  }
}

void runWorker().catch((error: unknown) => {
  process.stderr.write(`ClipFlow A06 test worker failed: ${String(error)}\n`);
  process.exitCode = 1;
});

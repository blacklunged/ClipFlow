import { ClipyyyAsrAdapter } from './infrastructure/media/clipyyy-asr-adapter.js';
import { ClipyyyEpisodeSelector } from './infrastructure/media/clipyyy-episode-selector.js';
import { FfmpegAudioExtractor } from './infrastructure/media/ffmpeg-audio-extractor.js';
import { SqlCaptionWords } from './infrastructure/storage/sql-caption-words.js';
import { SqlHighlightRepository } from './infrastructure/storage/sql-highlight-repository.js';
import { SqlHighlightSourceCatalog } from './infrastructure/storage/sql-highlight-source-catalog.js';
import { SqlRenderPresetRepository } from './infrastructure/storage/sql-render-preset-repository.js';
import { SqlTranscriptCache } from './infrastructure/storage/sql-transcript-cache.js';
import { HighlightService } from './modules/highlights/service.js';
import {
  BackgroundEpisodeSelectionHandler,
  EpisodeSelectionInputs,
} from './modules/pipeline/background-episode-selection.js';
import {
  BackgroundRecognitionHandler,
  BackgroundRecognitionService,
} from './modules/transcription/background-recognition.js';
import { RecognitionScopeService } from './modules/transcription/recognition-scope.js';
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import postgres from 'postgres';
import {
  artifactStorageConfig,
  positiveInteger,
  remoteSourceConfig,
  sourceUrlKey,
  sourceUrlKeyId,
} from './config.js';
import { SourceHttpClient } from './infrastructure/http/source-http-client.js';
import { SourceNetworkPolicy } from './infrastructure/http/source-network-policy.js';
import { HttpsSourceUrlNormalizer } from './infrastructure/http/source-url.js';
import { AudioMixExecutor } from './infrastructure/media/audio-mix-executor.js';
import { FfmpegClipRenderer } from './infrastructure/media/ffmpeg-clip-renderer.js';
import { FfmpegDecoder } from './infrastructure/media/ffmpeg-decoder.js';
import { FfmpegExecutor } from './infrastructure/media/ffmpeg-executor.js';
import { FfmpegSilenceDetector } from './infrastructure/media/ffmpeg-silence-detector.js';
import { FfprobeMediaProbe } from './infrastructure/media/ffprobe-media-probe.js';
import { PinnedCaptionFontVerifier } from './infrastructure/media/pinned-caption-font.js';
import { getDefaultMediaResourceManager } from './infrastructure/process/media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from './infrastructure/process/temporary-artifacts.js';
import { createArtifactStorageRuntime } from './infrastructure/storage/artifact-storage-runtime.js';
import { SqlArtifactRegistry } from './infrastructure/storage/sql-artifact-registry.js';
import { SqlRemoteImportRepository } from './infrastructure/storage/sql-remote-import-repository.js';
import {
  AesGcmSourceCredentialCodec,
  SqlSourceRepository,
} from './infrastructure/storage/sql-source-repository.js';
import { SqlUploadSessionRepository } from './infrastructure/storage/sql-upload-session-repository.js';
import { SqlWorkArtifactRepository } from './infrastructure/storage/sql-work-artifact-repository.js';
import { WorkspaceRunsService } from './infrastructure/workspace/runs.js';
import { DirectClipService } from './modules/clips/direct/direct-clip.js';
import { ClipLibrary } from './modules/clips/library/library.js';
import { Mp4QualityChecker } from './modules/clips/quality/mp4-quality.js';
import {
  type WorkRenderResources,
  WorkRenderService,
} from './modules/clips/render/work-render.js';
import { WorkRenderAudioMixer } from './modules/clips/render/work-render-audio.js';
import { BackgroundCopyHandler } from './modules/pipeline/background-copy.js';
import { BackgroundEpisodeSelectionService } from './modules/pipeline/background-episode-selection.js';
import { BackgroundRemoteImportHandler } from './modules/pipeline/background-remote-import.js';
import {
  BackgroundRenderHandler,
  BackgroundRenderService,
} from './modules/pipeline/background-render.js';
import { PipelineRunService } from './modules/pipeline/run.js';
import {
  EPISODE_SELECTION_STAGE,
  PipelineStepStateService,
} from './modules/pipeline/step-state.js';
import { WorkRepository } from './modules/pipeline/work.js';
import { PipelineWorkerRunner } from './modules/pipeline/worker-runner.js';
import { ChunkedUploadService } from './modules/sources/chunked-upload.js';
import { MaterializedWorkArtifactRepository } from './modules/sources/materialized-work-artifacts.js';
import { MediaCatalogService } from './modules/sources/media-catalog.js';
import { MediaIntake } from './modules/sources/media-intake.js';
import { RoleMediaValidator } from './modules/sources/media-validator.js';
import { RemoteFileImporter } from './modules/sources/remote-file-import.js';
import { ResumableObjectStager } from './modules/sources/resumable-object-stager.js';
import { TranscriptionService } from './modules/transcription/service.js';
import { WorkspaceRecognitionDispatcher } from './modules/workspace/recognition.js';

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl)
  throw new Error('DATABASE_URL is required for the background worker');

const artifactDir = process.env.CLIPFLOW_ARTIFACT_DIR ?? '.clipflow/artifacts';
const materializedDir =
  process.env.CLIPFLOW_MATERIALIZED_DIR ?? '.clipflow/materialized';
const stagingDir = process.env.CLIPFLOW_STAGING_DIR ?? '.clipflow/staging';
const uploadsDir = process.env.CLIPFLOW_UPLOAD_DIR ?? '.clipflow/uploads';
const maxUploadBytes = positiveInteger(
  process.env.CLIPFLOW_MAX_UPLOAD_BYTES,
  512 * 1024 * 1024,
  'CLIPFLOW_MAX_UPLOAD_BYTES',
);
const chunkSizeBytes = positiveInteger(
  process.env.CLIPFLOW_CHUNK_SIZE_BYTES,
  Math.min(8 * 1024 * 1024, maxUploadBytes),
  'CLIPFLOW_CHUNK_SIZE_BYTES',
  maxUploadBytes,
);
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
  30_000,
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
  1_000,
  'CLIPFLOW_WORKER_POLL_MS',
);
const workerId =
  process.env.CLIPFLOW_WORKER_ID?.trim() ||
  `worker-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
const remoteConfig = remoteSourceConfig(process.env);
const storageConfig = artifactStorageConfig(process.env);
const remoteMaxAttempts = 4;
const readinessFile =
  process.env.CLIPFLOW_WORKER_READY_FILE?.trim() || undefined;

const db = postgres(databaseUrl);
const works = new WorkRepository(db);
const artifacts = new SqlArtifactRegistry(db, 'video', 'video/mp4');
const artifactStorage = createArtifactStorageRuntime({
  config: storageConfig,
  registry: artifacts,
  artifactDirectory: artifactDir,
  materializedDirectory: materializedDir,
  minFreeDiskBytes: remoteConfig.minFreeDiskBytes,
});
const objects = artifactStorage.committer;
const links = new MaterializedWorkArtifactRepository(
  new SqlWorkArtifactRepository(db),
  artifactStorage.materializer,
);
const probe = new FfprobeMediaProbe(
  process.env.CLIPFLOW_FFPROBE_BIN ?? 'ffprobe',
  ffprobeTimeoutMs,
);
const ffmpegBin = process.env.CLIPFLOW_FFMPEG_BIN ?? 'ffmpeg';
const decoder = new FfmpegDecoder(ffmpegBin, ffmpegTimeoutMs);
const validator = new RoleMediaValidator(probe, decoder);
const intake = new MediaIntake(validator, objects, links);
const sourceCredentials = new AesGcmSourceCredentialCodec({
  key: sourceUrlKey(process.env),
  keyId: sourceUrlKeyId(process.env),
});
const sourceRepository = new SqlSourceRepository(db, sourceCredentials);
const remoteImports = new SqlRemoteImportRepository(db);
const sourceUrls = new HttpsSourceUrlNormalizer();
const sourceHttpClient = new SourceHttpClient(
  sourceUrls,
  new SourceNetworkPolicy(),
  {
    timeoutMs: remoteConfig.timeoutMs,
    idleTimeoutMs: remoteConfig.idleTimeoutMs,
    maxRedirects: remoteConfig.maxRedirects,
    maxHeaderBytes: remoteConfig.maxHeaderBytes,
  },
);
const remoteImporter = new RemoteFileImporter(
  (repositories) =>
    new MediaIntake(
      validator,
      artifactStorage.committerFor(repositories.artifacts),
      repositories.links,
    ),
  remoteImports,
  sourceRepository,
  sourceCredentials,
  sourceHttpClient,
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
const uploads = new ChunkedUploadService(
  new SqlUploadSessionRepository(db),
  works,
  links,
  intake,
  stagingDir,
  uploadsDir,
  { maxUploadBytes, chunkSizeBytes },
);
const executor = new FfmpegExecutor(ffmpegBin);
const mediaResources = getDefaultMediaResourceManager();
const transcripts = new TranscriptionService(
  works,
  links,
  undefined,
  new SqlCaptionWords(db),
);
const renderResources: WorkRenderResources = {
  run: (operation, options) => mediaResources.run(operation, options),
  cleanup: (rootDirectory: string) =>
    cleanupOrphanedTemporaryDirectories({
      rootDirectory,
      kind: 'render',
    }),
  markActive: markTemporaryPathActive,
};
const checker = new Mp4QualityChecker(
  probe,
  decoder,
  new FfmpegSilenceDetector(executor, { timeoutMs: ffmpegTimeoutMs }),
);
const library = new ClipLibrary(db, links, checker, renderResources.run);
const directClips = new DirectClipService(links, library, probe);
const renders = new WorkRenderService(
  new FfmpegClipRenderer(executor, probe, mediaResources),
  checker,
  works,
  links,
  intake,
  stagingDir,
  renderResources,
  transcripts,
  library,
  new PinnedCaptionFontVerifier(),
  new WorkRenderAudioMixer(
    new AudioMixExecutor(executor, probe, mediaResources),
    executor,
  ),
);
const copy = new BackgroundCopyHandler(db, uploads);
const pipelineRuns = new PipelineRunService(db);
const backgroundRenders = new BackgroundRenderService(renders, pipelineRuns);
const mediaCatalog = new MediaCatalogService(db);
const renderPresets = new SqlRenderPresetRepository(db);
const remoteImport = new BackgroundRemoteImportHandler(
  remoteImports,
  remoteImporter,
  remoteMaxAttempts,
);
const transcriptCache = new SqlTranscriptCache(db);
const asrAdapter = new ClipyyyAsrAdapter(
  process.env,
  process.env.CLIPFLOW_JOB_DIR ?? '.clipflow/jobs',
);
const recognitionOperations = new BackgroundRecognitionService(
  pipelineRuns,
  new PipelineStepStateService(db),
  transcriptCache,
  asrAdapter,
);
const recognitionScope = new RecognitionScopeService({
  works,
  links,
  recognition: recognitionOperations,
});
const recognition = new BackgroundRecognitionHandler(
  db,
  links,
  works,
  new FfmpegAudioExtractor({
    probe,
    executor,
    resources: mediaResources,
    ffmpegTimeoutMs,
  }),
  asrAdapter,
  transcriptCache,
);
const highlightService = new HighlightService(
  new SqlHighlightRepository(db),
  works,
  new SqlHighlightSourceCatalog(db, artifactStorage.materializer),
);
const episodeInputs = new EpisodeSelectionInputs(links, transcripts);
const episodeSelections = new BackgroundEpisodeSelectionService(
  pipelineRuns,
  episodeInputs,
);
const workspaceRuns = new WorkspaceRunsService(
  db,
  works,
  links,
  renderPresets,
  mediaCatalog,
  episodeSelections,
  backgroundRenders,
  directClips,
  transcripts,
);
const workspaceRecognition = new WorkspaceRecognitionDispatcher(
  db,
  recognitionScope,
  workspaceRuns,
);
const render = new BackgroundRenderHandler(db, renders, library, workspaceRuns);
const episodeSelection = new BackgroundEpisodeSelectionHandler(
  db,
  episodeInputs,
  new ClipyyyEpisodeSelector(
    process.env,
    process.env.CLIPFLOW_JOB_DIR ?? '.clipflow/jobs',
    positiveInteger(
      process.env.CLIPFLOW_CLIPYYY_TIMEOUT_MS,
      30 * 60_000,
      'CLIPFLOW_CLIPYYY_TIMEOUT_MS',
      24 * 60 * 60_000,
    ),
  ),
  highlightService,
  workspaceRuns,
);
const runner = new PipelineWorkerRunner(db, {
  workerId,
  handlers: {
    [EPISODE_SELECTION_STAGE]: (context) => episodeSelection.execute(context),
    copy: (context) => copy.execute(context),
    render: (context) => render.execute(context),
    transcribe: (context) => recognition.execute(context),
    remoteFetch: (context) => remoteImport.execute(context),
  },
  leaseDurationMs,
  heartbeatIntervalMs,
  pollIntervalMs,
  retryPolicy: ({ operation }) => ({
    maxAttempts:
      operation === EPISODE_SELECTION_STAGE
        ? 1
        : operation === 'remoteFetch'
          ? remoteMaxAttempts
          : 5,
    maxDelayMs: 30_000,
    backoff: { kind: 'exponential', initialDelayMs: 500, multiplier: 2 },
  }),
});

const shutdown = new AbortController();
const stop = (): void => shutdown.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

async function setReadiness(ready: boolean): Promise<void> {
  if (!readinessFile) return;
  if (ready) {
    await mkdir(dirname(readinessFile), { recursive: true });
    await writeFile(readinessFile, `${process.pid}\n`, {
      encoding: 'utf8',
      mode: 0o644,
    });
    return;
  }
  await rm(readinessFile, { force: true });
}

async function runWorker(): Promise<void> {
  try {
    const staleCopyCleanup = await artifactStorage.cleanupStale();
    if (staleCopyCleanup.failures.length > 0)
      process.stderr.write(
        `ClipFlow worker materialized cleanup had ${staleCopyCleanup.failures.length} failure(s)\n`,
      );
    await setReadiness(false);
    await db`SELECT 1 FROM pipeline_steps LIMIT 1`;
    await setReadiness(true);
    process.stdout.write(`ClipFlow worker ${workerId} started\n`);
    await Promise.all([
      runner.run(shutdown.signal),
      workspaceRecognition.run(shutdown.signal),
    ]);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await setReadiness(false).catch((error: unknown) => {
      process.stderr.write(
        `ClipFlow worker readiness cleanup failed: ${String(error)}\n`,
      );
    });
    const materializationMetrics = artifactStorage.materializationMetrics();
    if (materializationMetrics)
      process.stdout.write(
        `ClipFlow worker materialization metrics: ${JSON.stringify(materializationMetrics)}\n`,
      );
    await artifactStorage.close().catch((error: unknown) => {
      process.stderr.write(
        `ClipFlow worker object cleanup failed: ${String(error)}\n`,
      );
    });
    await db.end();
    process.stdout.write('ClipFlow worker stopped\n');
  }
}

void runWorker().catch((error: unknown) => {
  process.stderr.write(`ClipFlow worker failed: ${String(error)}\n`);
  process.exitCode = 1;
});

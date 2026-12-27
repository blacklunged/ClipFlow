import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import postgres from 'postgres';
import { FfmpegClipRenderer } from '../infrastructure/media/ffmpeg-clip-renderer.js';
import { FfmpegDecoder } from '../infrastructure/media/ffmpeg-decoder.js';
import { FfmpegExecutor } from '../infrastructure/media/ffmpeg-executor.js';
import { FfmpegSilenceDetector } from '../infrastructure/media/ffmpeg-silence-detector.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { MediaResourceManager } from '../infrastructure/process/media-resources.js';
import {
  cleanupOrphanedTemporaryDirectories,
  markTemporaryPathActive,
} from '../infrastructure/process/temporary-artifacts.js';
import { SqlArtifactRegistry } from '../infrastructure/storage/sql-artifact-registry.js';
import { SqlWorkArtifactRepository } from '../infrastructure/storage/sql-work-artifact-repository.js';
import { ClipLibrary } from '../modules/clips/library/library.js';
import { Mp4QualityChecker } from '../modules/clips/quality/mp4-quality.js';
import {
  WorkRenderError,
  type WorkRenderResources,
  WorkRenderService,
} from '../modules/clips/render/work-render.js';
import {
  BackgroundRenderHandler,
  BackgroundRenderService,
} from '../modules/pipeline/background-render.js';
import { PipelineRunService } from '../modules/pipeline/run.js';
import {
  type PipelineClock,
  PipelineStepStateService,
} from '../modules/pipeline/step-state.js';
import { WorkRepository } from '../modules/pipeline/work.js';
import {
  PipelineExecutionError,
  PipelineWorkerRunner,
} from '../modules/pipeline/worker-runner.js';
import { LocalAcceptedObjects } from '../modules/sources/accepted-object.js';
import { MediaIntake } from '../modules/sources/media-intake.js';
import { RoleMediaValidator } from '../modules/sources/media-validator.js';
import { stageObject } from '../modules/sources/stage-object.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

class ManualClock implements PipelineClock {
  private current: number;

  constructor(isoTime: string) {
    this.current = Date.parse(isoTime);
  }

  now(): Date {
    return new Date(this.current);
  }

  advance(milliseconds: number): void {
    this.current += milliseconds;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

async function within<T>(
  promise: Promise<T>,
  milliseconds: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`timed out waiting for ${label}`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

interface RenderRuntime {
  db: ReturnType<typeof postgres>;
  root: string;
  works: WorkRepository;
  links: SqlWorkArtifactRepository;
  intake: MediaIntake;
  library: ClipLibrary;
  renders: WorkRenderService;
  renderCalls: { count: number };
  qualityChecks: { count: number };
  backgroundRenders: BackgroundRenderService;
  runs: PipelineRunService;
}

async function createSource(
  root: string,
  seconds: number,
  size = '320x180',
): Promise<string> {
  const path = join(root, `source-${randomUUID()}.mp4`);
  const mediaResources = new MediaResourceManager({
    minFreeBytes: 0,
    lockDirectory: join(root, 'source-locks'),
  });
  await new FfmpegExecutor('ffmpeg', mediaResources).run([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${size}:rate=25:duration=${seconds}`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    '-metadata',
    `comment=clipflow-background-render-${randomUUID()}`,
    path,
  ]);
  return path;
}

async function createRuntime(
  db: ReturnType<typeof postgres>,
  root: string,
): Promise<RenderRuntime> {
  const works = new WorkRepository(db);
  const artifacts = new SqlArtifactRegistry(db, 'video', 'video/mp4');
  const objects = new LocalAcceptedObjects(join(root, 'objects'), artifacts);
  const links = new SqlWorkArtifactRepository(db);
  const probe = new FfprobeMediaProbe('ffprobe', 30_000);
  const mediaResources = new MediaResourceManager({
    minFreeBytes: 0,
    lockDirectory: join(root, 'locks'),
  });
  const executor = new FfmpegExecutor('ffmpeg', mediaResources);
  const decoder = new FfmpegDecoder('ffmpeg', 30_000, mediaResources);
  const validator = new RoleMediaValidator(probe, decoder);
  const intake = new MediaIntake(validator, objects, links);
  const renderCalls = { count: 0 };
  const qualityChecks = { count: 0 };
  const renderer = new FfmpegClipRenderer(executor, probe, mediaResources);
  const checker = new Mp4QualityChecker(
    probe,
    decoder,
    new FfmpegSilenceDetector(executor, { timeoutMs: 30_000 }),
  );
  const sharedChecker: Pick<Mp4QualityChecker, 'inspect'> = {
    inspect(filePath, expected, signal) {
      qualityChecks.count += 1;
      return checker.inspect(filePath, expected, signal);
    },
  };
  const renderResources: WorkRenderResources = {
    run: (operation, options) => mediaResources.run(operation, options),
    cleanup: (rootDirectory: string) =>
      cleanupOrphanedTemporaryDirectories({
        rootDirectory,
        kind: 'render',
      }),
    markActive: markTemporaryPathActive,
  };
  const library = new ClipLibrary(
    db,
    links,
    sharedChecker,
    renderResources.run,
  );
  const renders = new WorkRenderService(
    {
      async render(request) {
        renderCalls.count += 1;
        return renderer.render(request);
      },
    },
    sharedChecker,
    works,
    links,
    intake,
    join(root, 'staging'),
    renderResources,
    undefined,
    library,
  );
  const runs = new PipelineRunService(db);
  return {
    db,
    root,
    works,
    links,
    intake,
    library,
    renders,
    renderCalls,
    qualityChecks,
    backgroundRenders: new BackgroundRenderService(renders, runs),
    runs,
  };
}

async function acceptSource(
  runtime: RenderRuntime,
  workId: string,
  actorId: string,
  path: string,
): Promise<string> {
  return acceptMedia(runtime, workId, actorId, path, 'video', 'source.mp4');
}

async function acceptMedia(
  runtime: RenderRuntime,
  workId: string,
  actorId: string,
  path: string,
  role: 'video' | 'image',
  filename: string,
): Promise<string> {
  const staged = await stageObject(
    createReadStream(path),
    join(runtime.root, 'source-staging'),
  );
  const accepted = await runtime.intake.accept({
    workId,
    actorId,
    role,
    origin: 'upload',
    originRef: `source:${randomUUID()}`,
    filename,
    staged,
  });
  return accepted.artifact.id;
}

async function createImage(root: string): Promise<string> {
  const path = join(root, `background-${randomUUID()}.png`);
  await new FfmpegExecutor(
    'ffmpeg',
    new MediaResourceManager({
      minFreeBytes: 0,
      lockDirectory: join(root, 'image-locks'),
    }),
  ).run([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x2478c2:s=240x426',
    '-frames:v',
    '1',
    path,
  ]);
  return path;
}

function retryPolicy() {
  return {
    maxAttempts: 3,
    maxDelayMs: 1_000,
    backoff: { kind: 'fixed' as const, delayMs: 100 },
  };
}

test('background render retries after a late failure and keeps one final MP4', {
  skip: !databaseUrl,
  timeout: 120_000,
}, async () => {
  if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
  const db = postgres(databaseUrl);
  const root = await mkdtemp(
    join(tmpdir(), 'clipflow-background-render-retry-'),
  );
  const clock = new ManualClock('2026-12-25T12:00:00.000Z');
  try {
    const runtime = await createRuntime(db, root);
    const workId = `work-${randomUUID()}`;
    const actorId = 'operator-1';
    await runtime.works.create(workId, 'Background render retry', actorId);
    const sourceArtifactId = await acceptSource(
      runtime,
      workId,
      actorId,
      await createSource(root, 2),
    );
    const accepted = await runtime.backgroundRenders.enqueue(workId, actorId, {
      sourceArtifactId,
      startMs: 0,
      endMs: 1_000,
      profile: 'vertical-360-preview',
    });

    const actual = new BackgroundRenderHandler(
      db,
      runtime.renders,
      runtime.library,
    );
    let handlerCalls = 0;
    const flakyHandler = {
      async execute(
        context: Parameters<BackgroundRenderHandler['execute']>[0],
      ) {
        handlerCalls += 1;
        const result = await actual.execute(context);
        if (handlerCalls === 1)
          throw new PipelineExecutionError({
            category: 'transient',
            code: 'SIMULATED_CRASH',
          });
        return result;
      },
    };
    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-retry',
      handlers: { render: (context) => flakyHandler.execute(context) },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 10,
      retryPolicy,
      clock,
    });

    const first = await runner.runOnce(clock.now());
    assert.equal(first.outcome, 'retried');
    assert.equal(handlerCalls, 1);
    assert.equal(runtime.renderCalls.count, 1);
    const retrying = await runtime.runs.get(accepted.runId, actorId);
    assert.equal(retrying?.status, 'queued');
    assert.equal(
      retrying?.steps[0]?.latestAttempt?.failureCode,
      'SIMULATED_CRASH',
    );

    clock.advance(101);
    const second = await runner.runOnce(clock.now());
    assert.equal(second.outcome, 'succeeded');
    assert.equal(handlerCalls, 2);
    assert.equal(runtime.renderCalls.count, 1);
    assert.equal(runtime.qualityChecks.count, 1);

    const finished = await runtime.runs.get(accepted.runId, actorId);
    assert.equal(finished?.status, 'succeeded');
    const resultRef = finished?.steps[0]?.acceptedResultRef;
    assert.ok(resultRef);
    const renders = await db<
      { artifact_id: string; origin_ref: string | null }[]
    >`
      SELECT artifact_id, origin_ref
      FROM work_artifacts
      WHERE work_id = ${workId} AND origin = 'render'`;
    assert.equal(renders.length, 1);
    assert.equal(renders[0]?.artifact_id, resultRef.id);
    assert.equal(
      renders[0]?.origin_ref,
      `render:key:pipeline:${accepted.stepId}`,
    );
    const versions = await db<
      {
        linkId: string;
        artifactId: string;
        producerStepId: string | null;
        provenance: { kind?: string };
        snapshot: {
          inputs?: unknown[];
          captions?: unknown;
          render?: { editSpec?: { inputFiles?: unknown[] } };
        };
        reviewId: string | null;
      }[]
    >`
      SELECT v.link_id AS "linkId", v.artifact_id AS "artifactId",
        v.producer_step_id AS "producerStepId", v.provenance, v.snapshot,
        r.id AS "reviewId"
      FROM clip_versions v
      LEFT JOIN clip_reviews r ON r.version_id = v.id
      WHERE v.work_id = ${workId}`;
    assert.equal(versions.length, 1);
    assert.equal(versions[0]?.artifactId, resultRef.id);
    assert.equal(versions[0]?.producerStepId, accepted.stepId);
    assert.equal(versions[0]?.provenance.kind, 'render');
    assert.equal(versions[0]?.reviewId, null);
    assert.ok(
      (versions[0]?.snapshot.render?.editSpec?.inputFiles ?? []).length > 0,
    );
    assert.ok((versions[0]?.snapshot.inputs ?? []).length > 0);
    assert.equal(versions[0]?.snapshot.captions, null);
  } finally {
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
});

test('render resolves image and video backgrounds from accepted work artifacts', {
  skip: !databaseUrl,
  timeout: 120_000,
}, async () => {
  if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
  const db = postgres(databaseUrl);
  const root = await mkdtemp(join(tmpdir(), 'clipflow-background-artifacts-'));
  try {
    const runtime = await createRuntime(db, root);
    const workId = `work-${randomUUID()}`;
    const actorId = 'operator-1';
    await runtime.works.create(workId, 'Background artifacts', actorId);
    const sourceArtifactId = await acceptSource(
      runtime,
      workId,
      actorId,
      await createSource(root, 2),
    );
    const backgroundArtifactId = await acceptMedia(
      runtime,
      workId,
      actorId,
      await createImage(root),
      'image',
      'background.png',
    );
    const links = await runtime.links.list(workId, actorId);
    const source = links.find(
      ({ artifact }) => artifact.id === sourceArtifactId,
    );
    const image = links.find(
      ({ artifact }) => artifact.id === backgroundArtifactId,
    );
    assert.ok(source);
    assert.ok(image);

    const imageLayout = {
      kind: 'contain' as const,
      centerX: 0.5,
      centerY: 0.5,
      widthByWidth: 0.82,
      heightByHeight: 0.82,
      background: {
        kind: 'image' as const,
        artifactId: image.artifact.id,
        sha256: image.artifact.sha256,
        fit: 'contain' as const,
        focusX: 0.25,
        focusY: 0.75,
      },
    };
    const rendered = await runtime.renders.render(workId, actorId, {
      sourceArtifactId,
      startMs: 0,
      endMs: 500,
      profile: 'vertical-360-preview',
      layout: imageLayout,
    });
    assert.deepEqual(rendered.metadata.layout, imageLayout);
    const editSpec = rendered.metadata.editSpec as {
      inputFiles?: Array<{ id: string }>;
    };
    assert.deepEqual(
      editSpec.inputFiles?.map(({ id }) => id).sort(),
      [sourceArtifactId, backgroundArtifactId].sort(),
    );

    const videoLayout = {
      ...imageLayout,
      background: {
        kind: 'video' as const,
        artifactId: source.artifact.id,
        sha256: source.artifact.sha256,
        fit: 'cover' as const,
        focusX: 0.5,
        focusY: 0.5,
        startMs: 100,
        loop: false,
      },
    };
    const videoRendered = await runtime.renders.render(workId, actorId, {
      sourceArtifactId,
      startMs: 0,
      endMs: 500,
      profile: 'vertical-360-preview',
      layout: videoLayout,
    });
    assert.deepEqual(videoRendered.metadata.layout, videoLayout);

    await assert.rejects(
      () =>
        runtime.renders.render(workId, actorId, {
          sourceArtifactId,
          startMs: 0,
          endMs: 500,
          profile: 'vertical-360-preview',
          layout: {
            ...imageLayout,
            background: {
              ...imageLayout.background,
              sha256: 'f'.repeat(64),
            },
          },
        }),
      (error: unknown) =>
        error instanceof WorkRenderError && error.code === 'INVALID_LAYOUT',
    );
    await assert.rejects(
      () =>
        runtime.renders.render(workId, actorId, {
          sourceArtifactId,
          startMs: 0,
          endMs: 500,
          profile: 'vertical-360-preview',
          layout: {
            ...imageLayout,
            background: {
              ...imageLayout.background,
              artifactId: source.artifact.id,
              sha256: source.artifact.sha256,
            },
          },
        }),
      (error: unknown) =>
        error instanceof WorkRenderError && error.code === 'INVALID_LAYOUT',
    );
  } finally {
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
});

test('cancelling a render step interrupts FFmpeg and leaves no accepted artifact', {
  skip: !databaseUrl,
  timeout: 120_000,
}, async () => {
  if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
  const db = postgres(databaseUrl);
  const root = await mkdtemp(
    join(tmpdir(), 'clipflow-background-render-cancel-'),
  );
  const clock = new ManualClock('2026-12-25T13:00:00.000Z');
  try {
    const runtime = await createRuntime(db, root);
    const workId = `work-${randomUUID()}`;
    const actorId = 'operator-1';
    await runtime.works.create(workId, 'Background render cancel', actorId);
    const sourceArtifactId = await acceptSource(
      runtime,
      workId,
      actorId,
      await createSource(root, 45, '640x360'),
    );
    const accepted = await runtime.backgroundRenders.enqueue(workId, actorId, {
      sourceArtifactId,
      startMs: 0,
      endMs: 45_000,
      profile: 'vertical-1080-v1',
    });
    const state = new PipelineStepStateService(db, undefined, clock);
    const started = deferred();
    const actual = new BackgroundRenderHandler(
      db,
      runtime.renders,
      runtime.library,
    );
    const runner = new PipelineWorkerRunner(db, {
      workerId: 'worker-cancel',
      handlers: {
        render: async (context) => {
          started.resolve();
          return actual.execute(context);
        },
      },
      leaseDurationMs: 5_000,
      heartbeatIntervalMs: 100,
      pollIntervalMs: 10,
      retryPolicy,
      clock,
    });

    const execution = runner.runOnce(clock.now());
    await within(started.promise, 60_000, 'render start');
    await sleep(200);
    await state.cancel(accepted.stepId, clock.now());
    const outcome = await within(execution, 5_000, 'cancelled render');
    assert.equal(outcome.outcome, 'lost');

    const step = await state.get(accepted.stepId);
    assert.equal(step?.status, 'cancelled');
    assert.equal(step?.acceptedResultRef, null);
    const [{ count }] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM work_artifacts
      WHERE work_id = ${workId} AND origin = 'render'`;
    assert.equal(count, 0);
    assert.deepEqual(await readdir(join(root, 'staging')), []);
  } finally {
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
});

test('late expired render worker cannot replace an accepted MP4', {
  skip: !databaseUrl,
  timeout: 120_000,
}, async () => {
  if (!databaseUrl) throw new Error('TEST_DATABASE_URL required');
  const db = postgres(databaseUrl);
  const root = await mkdtemp(
    join(tmpdir(), 'clipflow-background-render-late-'),
  );
  const clock = new ManualClock('2026-12-25T14:00:00.000Z');
  const releaseOld = deferred();
  let oldExecution: ReturnType<PipelineWorkerRunner['runOnce']> | undefined;
  try {
    const runtime = await createRuntime(db, root);
    const workId = `work-${randomUUID()}`;
    const actorId = 'operator-1';
    await runtime.works.create(
      workId,
      'Background render late worker',
      actorId,
    );
    const sourceArtifactId = await acceptSource(
      runtime,
      workId,
      actorId,
      await createSource(root, 2),
    );
    const accepted = await runtime.backgroundRenders.enqueue(workId, actorId, {
      sourceArtifactId,
      startMs: 0,
      endMs: 1_000,
      profile: 'vertical-360-preview',
    });
    const state = new PipelineStepStateService(db, undefined, clock);
    const actual = new BackgroundRenderHandler(
      db,
      runtime.renders,
      runtime.library,
    );
    const oldStarted = deferred();
    const oldRunner = new PipelineWorkerRunner(db, {
      workerId: 'worker-old',
      handlers: {
        render: async (context) => {
          oldStarted.resolve();
          await releaseOld.promise;
          return actual.execute(context);
        },
      },
      leaseDurationMs: 120_000,
      heartbeatIntervalMs: 60_000,
      pollIntervalMs: 10,
      retryPolicy,
      clock,
    });
    oldExecution = oldRunner.runOnce(clock.now());
    await within(oldStarted.promise, 1_000, 'old worker start');
    clock.advance(120_001);

    const newRunner = new PipelineWorkerRunner(db, {
      workerId: 'worker-new',
      handlers: { render: (context) => actual.execute(context) },
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      pollIntervalMs: 10,
      retryPolicy,
      clock,
    });
    const fresh = await within(
      newRunner.runOnce(clock.now()),
      60_000,
      'new worker render',
    );
    const finishedRun = await runtime.runs.get(accepted.runId, actorId);
    const finished = await state.get(accepted.stepId);
    assert.equal(
      fresh.outcome,
      'succeeded',
      JSON.stringify(finishedRun?.steps[0]?.latestAttempt),
    );
    const acceptedRef = finished?.acceptedResultRef;
    assert.ok(acceptedRef);
    assert.equal(runtime.renderCalls.count, 1);

    releaseOld.resolve();
    const late = await within(oldExecution, 10_000, 'late old worker');
    assert.equal(late.outcome, 'lost');
    assert.equal(runtime.renderCalls.count, 1);

    const after = await state.get(accepted.stepId);
    assert.equal(after?.status, 'succeeded');
    assert.deepEqual(after?.acceptedResultRef, acceptedRef);
    const renders = await db<{ artifact_id: string }[]>`
      SELECT artifact_id
      FROM work_artifacts
      WHERE work_id = ${workId} AND origin = 'render'`;
    assert.equal(renders.length, 1);
    assert.equal(renders[0]?.artifact_id, acceptedRef.id);
    const [{ count: versionCount }] = await db<{ count: number }[]>`
      SELECT count(*)::int AS count FROM clip_versions
      WHERE work_id = ${workId}`;
    assert.equal(versionCount, 1);
    assert.equal(runtime.qualityChecks.count, 1);
  } finally {
    releaseOld.resolve();
    await oldExecution?.catch(() => undefined);
    await db.end();
    await rm(root, { recursive: true, force: true });
  }
});

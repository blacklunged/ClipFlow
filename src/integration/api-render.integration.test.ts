import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import postgres from 'postgres';
import { FfmpegExecutor } from '../infrastructure/media/ffmpeg-executor.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import type { ClipVersion } from '../modules/clips/library/library.js';
import type { Mp4QualityReport } from '../modules/clips/quality/mp4-quality.js';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const databaseUrl = process.env.TEST_DATABASE_URL;
const staging = process.env.TEST_RENDER_STAGING_DIR;

async function expectStatus(response: Response, status: number) {
  if (response.status !== status)
    assert.fail(
      `Expected HTTP ${status}, got ${response.status}: ${await response.text()}`,
    );
  return response;
}

test('exports a 30-second MP4, preserves QC and rejects invalid or failed renders', {
  skip: !base || !token || !databaseUrl || !staging,
  timeout: 120_000,
}, async () => {
  assert.ok(databaseUrl && staging);
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-api-render-'));
  const db = postgres(databaseUrl);
  const foreignWork = `foreign-${randomUUID()}`;
  const ffmpeg = new FfmpegExecutor();
  try {
    const sourcePath = join(directory, 'source.mp4');
    const shortAudioPath = join(directory, 'short-audio.mp4');
    const audioPath = join(directory, 'audio.wav');
    await ffmpeg.run([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x90:rate=30:duration=45',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      sourcePath,
    ]);
    await ffmpeg.run([
      '-i',
      sourcePath,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=12',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      shortAudioPath,
    ]);
    await ffmpeg.run([
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      audioPath,
    ]);

    const login = await expectStatus(
      await fetch(`${base}/api/v1/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      }),
      201,
    );
    const { csrfToken, actorId } = (await login.json()) as {
      csrfToken: string;
      actorId: string;
    };
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    const headers = { Cookie: cookie, 'X-CSRF-Token': csrfToken };
    const post = (path: string, body: unknown) =>
      fetch(`${base}/api/v1${path}`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const create = async () => {
      const response = await expectStatus(
        await post('/works', { title: 'Render' }),
        201,
      );
      return ((await response.json()) as { id: string }).id;
    };
    const workId = await create();
    const otherWork = await create();
    await db`insert into works (id, title, owner_id) values (${foreignWork}, 'Foreign', ${`${actorId}-other`})`;

    async function upload(
      path: string,
      filename: string,
      role: 'video' | 'audio',
    ) {
      const bytes = await readFile(path);
      const response = await expectStatus(
        await post(`/works/${workId}/uploads`, {
          filename,
          role,
          sizeBytes: bytes.length,
        }),
        201,
      );
      const { id, chunkSizeBytes, missingChunks } = (await response.json()) as {
        id: string;
        chunkSizeBytes: number;
        missingChunks: number[];
      };
      const url = `/works/${workId}/uploads/${id}`;
      for (const index of missingChunks) {
        const start = index * chunkSizeBytes;
        await expectStatus(
          await fetch(`${base}/api/v1${url}/chunks/${index}`, {
            method: 'PUT',
            headers: { ...headers, 'Content-Type': 'application/octet-stream' },
            body: bytes.subarray(start, start + chunkSizeBytes),
          }),
          200,
        );
      }
      const complete = await expectStatus(
        await post(`${url}/complete`, {}),
        201,
      );
      return (
        (await complete.json()) as { media: { artifact: { id: string } } }
      ).media.artifact.id;
    }

    const sourceArtifactId = await upload(sourcePath, 'source.mp4', 'video');
    const audioId = await upload(audioPath, 'audio.wav', 'audio');
    const shortAudioId = await upload(
      shortAudioPath,
      'short-audio.mp4',
      'video',
    );
    const input = {
      sourceArtifactId,
      startMs: 10_000,
      endMs: 40_000,
      idempotencyKey: 'export',
    };
    const renderPath = `/works/${workId}/renders`;
    for (const [path, patch, status] of [
      [`/works/${foreignWork}/renders`, {}, 404],
      [`/works/${otherWork}/renders`, {}, 404],
      [renderPath, { sourceArtifactId: 'missing' }, 404],
      [renderPath, { sourceArtifactId: audioId }, 400],
      [renderPath, { startMs: -1 }, 400],
      [renderPath, { startMs: 10_000.5 }, 400],
      [renderPath, { endMs: 45_001 }, 400],
      [renderPath, { endMs: 10_000 }, 400],
      [renderPath, { profile: 'constructor' }, 400],
      [renderPath, { outputPath: '/render.mp4' }, 400],
      [renderPath, { idempotencyKey: ' ' }, 400],
    ] as const) {
      await expectStatus(await post(path, { ...input, ...patch }), status);
    }

    const failed = await expectStatus(
      await post(renderPath, {
        ...input,
        sourceArtifactId: shortAudioId,
        profile: 'vertical-360-preview',
      }),
      422,
    );
    const failure = (await failed.json()) as {
      code: string;
      quality: Mp4QualityReport;
    };
    assert.equal(failure.code, 'QUALITY_CHECK_FAILED');
    assert.equal(failure.quality.passed, false);
    assert.ok(
      failure.quality.findings.some(
        ({ code }) => code === 'AUDIO_DURATION_MISMATCH',
      ),
    );
    const [{ count }] = await db<{ count: number }[]>`
      select count(*)::int as count from work_artifacts where work_id = ${workId} and origin = 'render'
    `;
    assert.equal(count, 0);
    assert.deepEqual(await readdir(staging), []);

    const responses = await Promise.all([
      post(renderPath, input),
      post(renderPath, input),
    ]);
    const views = await Promise.all(
      responses.map(
        async (response) =>
          (await expectStatus(response, 201)).json() as Promise<{
            artifact: { id: string; sha256: string; mediaType: string };
            link: {
              id: string;
              role: string;
              origin: string;
              originRef: string;
            };
            metadata: { quality: Mp4QualityReport; warnings: string[] };
            profile: string;
            quality: Mp4QualityReport;
            reused: boolean;
            version: ClipVersion;
          }>,
      ),
    );
    const result = views.find(({ reused }) => !reused);
    const concurrentReplay = views.find(({ reused }) => reused);
    assert.ok(result);
    assert.deepEqual(concurrentReplay, { ...result, reused: true });
    type Result = typeof result;
    assert.equal(result.profile, 'vertical-1080-v1');
    assert.equal(result.reused, false);
    assert.equal(result.link.role, 'clip');
    assert.equal(result.link.origin, 'render');
    assert.equal(result.link.originRef, 'render:key:export');
    assert.equal(result.artifact.mediaType, 'video/mp4');
    assert.equal(result.quality.passed, true);
    assert.equal(result.quality.observed.videoCodec, 'h264');
    assert.equal(result.quality.observed.durationMs, 30_000);
    assert.ok(
      result.quality.findings.some(
        ({ code, severity }) =>
          code === 'AUDIO_SILENT' && severity === 'warning',
      ),
    );
    assert.deepEqual(result.quality, result.metadata.quality);
    assert.deepEqual(result.metadata.warnings, ['AUDIO_SILENT']);
    assert.equal(result.version.revision, 1);
    assert.equal(result.version.review, null);
    assert.equal(result.version.producerStepId, null);
    assert.equal(result.version.snapshot.version.profile, 'vertical-1080-v1');
    assert.deepEqual(result.version.snapshot.captions, null);
    assert.equal(result.version.snapshot.inputs.length, 1);
    assert.equal(
      result.version.snapshot.inputs[0]?.artifactId,
      sourceArtifactId,
    );
    assert.equal(
      result.version.snapshot.inputs[0]?.sha256,
      result.version.snapshot.render.sourceSha256,
    );
    assert.deepEqual(result.version.snapshot.render.editSpec, {
      schemaVersion: 1,
      kind: 'editSpec',
      sourceArtifactId,
      outputDurationMs: 30_000,
      profileRef: 'vertical-1080-v1',
      inputFiles: [
        {
          id: sourceArtifactId,
          sha256: result.version.snapshot.inputs[0]?.sha256,
          sizeBytes: result.version.snapshot.inputs[0]?.sizeBytes,
        },
      ],
      timeMap: [
        {
          inputFileId: sourceArtifactId,
          sourceStartMs: 10_000,
          sourceEndMs: 40_000,
          outputStartMs: 0,
          outputEndMs: 30_000,
        },
      ],
      effects: [],
    });
    assert.deepEqual(result.version.snapshot.render.boundaries, {
      startMs: 10_000,
      endMs: 40_000,
      durationMs: 30_000,
    });
    assert.equal(JSON.stringify(result.version).includes('storageKey'), false);

    const replay = await expectStatus(
      await post(renderPath, {
        ...input,
        profile: 'vertical-1080-v1',
      }),
      201,
    );
    assert.deepEqual(await replay.json(), { ...result, reused: true });
    const versionsAfterReplayResponse = await fetch(
      `${base}/api/v1/works/${workId}/clip-versions`,
      { headers },
    );
    await expectStatus(versionsAfterReplayResponse, 200);
    const versionsAfterReplay =
      (await versionsAfterReplayResponse.json()) as ClipVersion[];
    assert.equal(versionsAfterReplay.length, 1);
    assert.equal(versionsAfterReplay[0]?.id, result.version.id);
    for (const change of [
      { startMs: 11_000 },
      { endMs: 39_000 },
      { profile: 'vertical-360-preview' },
      { sourceArtifactId: shortAudioId },
    ]) {
      const conflict = await expectStatus(
        await post(renderPath, { ...input, ...change }),
        409,
      );
      assert.equal(
        ((await conflict.json()) as { code: string }).code,
        'IDEMPOTENCY_CONFLICT',
      );
    }

    const approvedResponse = await expectStatus(
      await post(
        `/works/${workId}/clip-versions/${result.version.id}/reviews`,
        { decision: 'approved' },
      ),
      201,
    );
    const approved = (await approvedResponse.json()) as {
      versionId: string;
      decision: string;
    };
    assert.equal(approved.versionId, result.version.id);
    assert.equal(approved.decision, 'approved');

    const noKey = await expectStatus(
      await post(renderPath, {
        sourceArtifactId,
        startMs: 44_000,
        endMs: 45_000,
        profile: 'vertical-360-preview',
      }),
      201,
    );
    const extra = (await noKey.json()) as Result;
    assert.equal(extra.reused, false);
    assert.match(extra.link.originRef, /^render:run:/);
    assert.notEqual(extra.link.id, result.link.id);
    assert.notEqual(extra.version.id, result.version.id);
    assert.equal(extra.version.review, null);
    const versionsAfterSecondResponse = await fetch(
      `${base}/api/v1/works/${workId}/clip-versions`,
      { headers },
    );
    await expectStatus(versionsAfterSecondResponse, 200);
    const versionsAfterSecond =
      (await versionsAfterSecondResponse.json()) as ClipVersion[];
    assert.equal(versionsAfterSecond.length, 2);
    assert.equal(
      versionsAfterSecond.find(({ id }) => id === result.version.id)?.review
        ?.decision,
      'approved',
    );
    assert.equal(
      versionsAfterSecond.find(({ id }) => id === extra.version.id)?.review,
      null,
    );

    const recognition = await expectStatus(
      await fetch(
        `${base}/api/v1/works/${workId}/recognition/plan?sourceArtifactId=${shortAudioId}&mode=full`,
        { headers },
      ),
      200,
    );
    const plan = (await recognition.json()) as {
      provider: { available: boolean };
      manualImportAvailable: boolean;
    };
    assert.equal(plan.provider.available, false);
    assert.equal(plan.manualImportAvailable, true);
    const imported = await expectStatus(
      await post(`/works/${workId}/transcripts/import`, {
        format: 'srt',
        content: '1\n00:00:00,100 --> 00:00:00,800\nРучные титры.\n',
        timeBase: 'source',
        audioArtifactId: shortAudioId,
      }),
      201,
    );
    const { id: transcriptId, revision } = (await imported.json()) as {
      id: string;
      revision: number;
    };
    const captions = { transcriptId, revision };
    const manualRender = await expectStatus(
      await post(renderPath, {
        sourceArtifactId: shortAudioId,
        startMs: 0,
        endMs: 1000,
        profile: 'vertical-360-preview',
        captions,
      }),
      201,
    );
    const manual = (await manualRender.json()) as Result;
    assert.equal(manual.quality.passed, true);
    assert.deepEqual(manual.version.snapshot.captions, captions);

    const downloadPath = `${base}/api/v1/artifacts/${result.artifact.id}/content?download=1`;
    await expectStatus(await fetch(downloadPath), 401);
    const download = await expectStatus(
      await fetch(downloadPath, { headers }),
      200,
    );
    assert.match(
      download.headers.get('content-disposition') ?? '',
      /^attachment;/,
    );
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      result.artifact.sha256,
    );
    const path = join(directory, 'download.mp4');
    await writeFile(path, bytes);
    const probe = await new FfprobeMediaProbe().probe(path);
    assert.equal(probe.durationMs, 30_000);
    const video = probe.streams.find(({ kind }) => kind === 'video');
    assert.equal(video?.width, 1080);
    assert.equal(video?.height, 1920);
    assert.equal(video?.codec, 'h264');
    assert.deepEqual(await readdir(staging), []);
  } finally {
    await db`delete from works where id = ${foreignWork}`;
    await db.end();
    await rm(directory, { recursive: true, force: true });
  }
});

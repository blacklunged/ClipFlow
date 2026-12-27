import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const ffmpeg = process.env.TEST_FFMPEG ?? 'ffmpeg';
const ffprobe = process.env.TEST_FFPROBE ?? 'ffprobe';
if (!base || !token)
  throw new Error('TEST_API_URL and TEST_OPERATOR_TOKEN are required');

async function expectStatus(response, expected, label) {
  if (response.status !== expected) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `${label}: expected HTTP ${expected}, got ${response.status}: ${detail}`,
    );
  }
  return response;
}

async function login() {
  const response = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  await expectStatus(response, 201, 'login');
  const cookie = response.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('login did not set a session cookie');
  const session = await response.json();
  return {
    cookie: { Cookie: cookie },
    json: {
      Cookie: cookie,
      'Content-Type': 'application/json',
      'X-CSRF-Token': session.csrfToken,
    },
  };
}

async function uploadVideo(session, workId, bytes) {
  const create = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers: session.json,
    body: JSON.stringify({
      filename: 'release-smoke.mp4',
      role: 'video',
      sizeBytes: bytes.length,
    }),
  });
  await expectStatus(create, 201, 'create upload');
  const upload = await create.json();
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const chunk = bytes.subarray(
      start,
      Math.min(bytes.length, start + upload.chunkSizeBytes),
    );
    const response = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          ...session.json,
          'Content-Type': 'application/octet-stream',
          'X-Chunk-Sha256': createHash('sha256').update(chunk).digest('hex'),
        },
        body: chunk,
      },
    );
    await expectStatus(response, 200, `upload chunk ${index}`);
  }
  const complete = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
    {
      method: 'POST',
      headers: session.json,
      body: '{}',
    },
  );
  await expectStatus(complete, 201, 'complete upload');
  return (await complete.json()).media.artifact.id;
}

const directory = await mkdtemp(join(tmpdir(), 'clipflow-image-smoke-'));
try {
  const sourcePath = join(directory, 'source.mp4');
  execFileSync(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=25:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      sourcePath,
    ],
    { stdio: 'inherit' },
  );

  const session = await login();
  const workResponse = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: session.json,
    body: JSON.stringify({ title: 'Release image smoke' }),
  });
  await expectStatus(workResponse, 201, 'create work');
  const work = await workResponse.json();
  const sourceArtifactId = await uploadVideo(
    session,
    work.id,
    await readFile(sourcePath),
  );

  const renderResponse = await fetch(
    `${base}/api/v1/works/${work.id}/renders`,
    {
      method: 'POST',
      headers: {
        ...session.json,
        Prefer: 'respond-async, wait=0',
      },
      body: JSON.stringify({
        sourceArtifactId,
        startMs: 0,
        endMs: 1_000,
        profile: 'vertical-360-preview',
        idempotencyKey: `release-smoke-${randomUUID()}`,
      }),
    },
  );
  await expectStatus(renderResponse, 202, 'accept worker render');
  const accepted = await renderResponse.json();
  assert.equal(accepted.status, 'queued');
  assert.equal(
    renderResponse.headers.get('location'),
    accepted.statusUrl,
  );

  const deadline = Date.now() + 120_000;
  let run;
  while (Date.now() < deadline) {
    const response = await fetch(`${base}${accepted.statusUrl}`, {
      headers: session.cookie,
    });
    await expectStatus(response, 200, 'read render run');
    run = await response.json();
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(run?.status, 'succeeded', JSON.stringify(run));
  const resultRef = run.steps?.[0]?.acceptedResultRef;
  assert.ok(resultRef?.id, 'render run did not return an accepted artifact');

  const artifactResponse = await fetch(
    `${base}/api/v1/artifacts/${resultRef.id}`,
    { headers: session.cookie },
  );
  await expectStatus(artifactResponse, 200, 'read rendered artifact');
  const artifact = await artifactResponse.json();
  assert.equal(artifact.mediaType, 'video/mp4');
  assert.equal(artifact.link?.origin, 'render');
  assert.equal(artifact.link?.metadata?.quality?.passed, true);

  const contentResponse = await fetch(
    `${base}/api/v1/artifacts/${resultRef.id}/content`,
    { headers: session.cookie },
  );
  await expectStatus(contentResponse, 200, 'download rendered artifact');
  const content = Buffer.from(await contentResponse.arrayBuffer());
  assert.equal(content.length, artifact.sizeBytes);
  assert.equal(
    createHash('sha256').update(content).digest('hex'),
    artifact.sha256,
  );

  const renderedPath = join(directory, 'rendered.mp4');
  await writeFile(renderedPath, content);
  const probe = JSON.parse(
    execFileSync(
      ffprobe,
      [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_type,width,height:format=duration',
        '-of',
        'json',
        renderedPath,
      ],
      { encoding: 'utf8' },
    ),
  );
  const video = probe.streams?.find((stream) => stream.codec_type === 'video');
  assert.ok(video, 'rendered artifact has no video stream');
  assert.equal(video.width, 360);
  assert.equal(video.height, 640);
  assert.ok(Number(probe.format?.duration) >= 0.9);

  process.stdout.write(
    `${JSON.stringify({
      status: 'passed',
      runId: accepted.runId,
      artifactId: resultRef.id,
      sizeBytes: content.length,
      sha256: artifact.sha256,
    })}\n`,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}

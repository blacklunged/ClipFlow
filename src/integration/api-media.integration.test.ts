import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { S3ObjectClient } from '../infrastructure/storage/s3-object-client.js';
import type { ClipVersion } from '../modules/clips/library/library.js';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const mediaFixture = process.env.TEST_MEDIA_FIXTURE;
const shortFixture = process.env.TEST_SHORT_FIXTURE;
const audioFixture = process.env.TEST_AUDIO_FIXTURE;
const verticalFixture = process.env.TEST_VERTICAL_FIXTURE;
const maxUploadBytes = Number(process.env.TEST_MAX_UPLOAD_BYTES ?? '');
const clipArgsFile = process.env.TEST_CLIPYYY_ARGS_FILE;
const clipEnvFile = process.env.TEST_CLIPYYY_ENV_FILE;
const stateFile = process.env.TEST_STATE_FILE;
const s3Endpoint = process.env.TEST_S3_ENDPOINT;
const s3AccessKey = process.env.TEST_S3_ACCESS_KEY;
const s3SecretKey = process.env.TEST_S3_SECRET_KEY;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function expectStatus(
  response: Response,
  expected: number,
  label: string,
): Promise<Response> {
  if (response.status !== expected) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `${label}: expected HTTP ${expected}, got ${response.status}: ${detail}`,
    );
  }
  return response;
}

test('accepts media through API, imports S3 and produces a clip', {
  skip:
    !base ||
    !token ||
    !mediaFixture ||
    !shortFixture ||
    !audioFixture ||
    !verticalFixture ||
    !Number.isSafeInteger(maxUploadBytes) ||
    maxUploadBytes <= 0 ||
    !s3Endpoint ||
    !s3AccessKey ||
    !s3SecretKey,
}, async () => {
  if (
    !base ||
    !token ||
    !mediaFixture ||
    !shortFixture ||
    !audioFixture ||
    !verticalFixture
  )
    throw new Error('API settings required');
  const login = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  await expectStatus(login, 201, 'login');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith('clipflow_session='));
  const session = (await login.json()) as {
    actorId: string;
    csrfToken: string;
  };
  const cookieHeaders = { Cookie: cookie as string };
  const jsonHeaders = {
    ...cookieHeaders,
    'Content-Type': 'application/json',
    'X-CSRF-Token': session.csrfToken,
  };
  const createdWork = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ title: 'A02 media' }),
  });
  await expectStatus(createdWork, 201, 'create work');
  const work = (await createdWork.json()) as { id: string };

  const fullBytes = await readFile(mediaFixture);
  const shortBytes = await readFile(shortFixture);
  const audioBytes = await readFile(audioFixture);
  const verticalBytes = await readFile(verticalFixture);

  const oversized = await fetch(`${base}/api/v1/works/${work.id}/uploads`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      filename: 'too-large.mp4',
      role: 'video',
      sizeBytes: maxUploadBytes + 1,
    }),
  });
  await expectStatus(oversized, 413, 'oversized upload');

  const uploadResponse = await fetch(
    `${base}/api/v1/works/${work.id}/uploads`,
    {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        filename: 'full.mp4',
        role: 'video',
        sizeBytes: fullBytes.length,
      }),
    },
  );
  await expectStatus(uploadResponse, 201, 'create upload');
  const upload = (await uploadResponse.json()) as {
    id: string;
    totalChunks: number;
    chunkSizeBytes: number;
    missingChunks: number[];
  };
  assert.ok(upload.totalChunks >= 2);
  assert.equal(upload.missingChunks.length, upload.totalChunks);

  const noCsrf = await fetch(
    `${base}/api/v1/works/${work.id}/uploads/${upload.id}/complete`,
    { method: 'POST', headers: { Cookie: cookie as string }, body: '{}' },
  );
  assert.equal(noCsrf.status, 403);
  const incomplete = await fetch(
    `${base}/api/v1/works/${work.id}/uploads/${upload.id}/complete`,
    {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}',
    },
  );
  assert.equal(incomplete.status, 400);
  const firstLength = Math.min(upload.chunkSizeBytes, fullBytes.length);
  const firstChunk = fullBytes.subarray(0, firstLength);
  const chunkUrl = `${base}/api/v1/works/${work.id}/uploads/${upload.id}/chunks/0`;
  const uploadFirst = await fetch(chunkUrl, {
    method: 'PUT',
    headers: {
      ...cookieHeaders,
      'Content-Type': 'application/octet-stream',
      'X-CSRF-Token': session.csrfToken,
      'X-Chunk-Sha256': sha256(firstChunk),
    },
    body: firstChunk,
  });
  await expectStatus(uploadFirst, 200, 'upload first chunk');
  const afterFirst = (await uploadFirst.json()) as {
    receivedBytes: number;
    missingChunks: number[];
  };
  assert.equal(afterFirst.receivedBytes, firstChunk.length);
  assert.equal(afterFirst.missingChunks.length, upload.totalChunks - 1);

  const changed = Buffer.alloc(firstChunk.length, 9);
  const conflict = await fetch(chunkUrl, {
    method: 'PUT',
    headers: {
      ...cookieHeaders,
      'Content-Type': 'application/octet-stream',
      'X-CSRF-Token': session.csrfToken,
      'X-Chunk-Sha256': sha256(changed),
    },
    body: changed,
  });
  await expectStatus(conflict, 409, 'conflicting chunk');

  const sameRetry = await fetch(chunkUrl, {
    method: 'PUT',
    headers: {
      ...cookieHeaders,
      'Content-Type': 'application/octet-stream',
      'X-CSRF-Token': session.csrfToken,
    },
    body: firstChunk,
  });
  await expectStatus(sameRetry, 200, 'idempotent chunk retry');

  let view = afterFirst as unknown as {
    id: string;
    chunkSizeBytes: number;
    missingChunks: number[];
  };
  for (const index of [...afterFirst.missingChunks]) {
    const start = index * upload.chunkSizeBytes;
    const end = Math.min(fullBytes.length, start + upload.chunkSizeBytes);
    const part = fullBytes.subarray(start, end);
    const response = await fetch(
      `${base}/api/v1/works/${work.id}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          ...cookieHeaders,
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': session.csrfToken,
          'X-Chunk-Sha256': sha256(part),
        },
        body: part,
      },
    );
    await expectStatus(response, 200, `upload chunk ${index}`);
    view = (await response.json()) as typeof view;
  }
  assert.deepEqual(view.missingChunks, []);
  const completeResponse = await fetch(
    `${base}/api/v1/works/${work.id}/uploads/${upload.id}/complete`,
    { method: 'POST', headers: jsonHeaders, body: '{}' },
  );
  await expectStatus(completeResponse, 201, 'complete upload');
  const completed = (await completeResponse.json()) as {
    session: { status: string };
    media: {
      artifact: {
        id: string;
        sha256: string;
        sizeBytes: number;
        kind: string;
        mediaType: string;
      };
      link: { filename: string; role: string };
      reused: boolean;
    };
  };
  assert.equal(completed.session.status, 'completed');
  assert.equal(completed.media.reused, false);
  assert.equal(completed.media.artifact.sha256, sha256(fullBytes));
  assert.equal(completed.media.artifact.kind, 'video');
  assert.equal(completed.media.artifact.mediaType, 'video/mp4');

  const repeatedComplete = await fetch(
    `${base}/api/v1/works/${work.id}/uploads/${upload.id}/complete`,
    { method: 'POST', headers: jsonHeaders, body: '{}' },
  );
  await expectStatus(repeatedComplete, 201, 'repeat complete');
  const repeatedMedia = (await repeatedComplete.json()) as {
    media: { artifact: { id: string }; reused: boolean };
  };
  assert.equal(repeatedMedia.media.reused, true);
  assert.equal(repeatedMedia.media.artifact.id, completed.media.artifact.id);

  async function uploadWhole(
    filename: string,
    role: 'video' | 'audio' | 'image',
    bytes: Buffer,
  ) {
    const create = await fetch(`${base}/api/v1/works/${work.id}/uploads`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ filename, role, sizeBytes: bytes.length }),
    });
    await expectStatus(create, 201, `create ${filename}`);
    const created = (await create.json()) as {
      id: string;
      chunkSizeBytes: number;
      missingChunks: number[];
    };
    for (const index of created.missingChunks) {
      const start = index * created.chunkSizeBytes;
      const end = Math.min(bytes.length, start + created.chunkSizeBytes);
      const part = bytes.subarray(start, end);
      const response = await fetch(
        `${base}/api/v1/works/${work.id}/uploads/${created.id}/chunks/${index}`,
        {
          method: 'PUT',
          headers: {
            ...cookieHeaders,
            'Content-Type': 'application/octet-stream',
            'X-CSRF-Token': session.csrfToken,
            'X-Chunk-Sha256': sha256(part),
          },
          body: part,
        },
      );
      await expectStatus(response, 200, `chunk ${filename}/${index}`);
    }
    const complete = await fetch(
      `${base}/api/v1/works/${work.id}/uploads/${created.id}/complete`,
      { method: 'POST', headers: jsonHeaders, body: '{}' },
    );
    await expectStatus(complete, 201, `complete ${filename}`);
    return (await complete.json()) as {
      media: {
        artifact: { id: string; sha256: string; mediaType: string };
        link: { filename: string; role: string };
      };
    };
  }

  const short = await uploadWhole('short.mp4', 'video', shortBytes);
  assert.equal(short.media.link.filename, 'short.mp4');
  assert.equal(short.media.artifact.mediaType, 'video/mp4');
  const audio = await uploadWhole('voice.wav', 'audio', audioBytes);
  assert.equal(audio.media.link.role, 'audio');
  assert.match(audio.media.artifact.mediaType, /^audio\//);

  const s3 = new S3ObjectClient({
    endpoint: s3Endpoint as string,
    region: process.env.TEST_S3_REGION ?? 'us-east-1',
    accessKeyId: s3AccessKey as string,
    secretAccessKey: s3SecretKey as string,
    forcePathStyle: true,
    timeoutMs: 15_000,
  });
  const bucket = `clipflow-api-${randomUUID().replaceAll('-', '')}`;
  await s3.createBucket(bucket);
  await s3.enableVersioning(bucket);
  const version1 = await s3.putObject(
    { bucket, key: 'sources/full.mp4' },
    fullBytes,
    'video/mp4',
  );
  const version2 = await s3.putObject(
    { bucket, key: 'sources/full.mp4' },
    shortBytes,
    'video/mp4',
  );
  const importBody = {
    bucket,
    key: 'sources/full.mp4',
    versionId: version1.versionId,
    expectedEtag: version1.etag,
    role: 'video',
    filename: 'from-s3.mp4',
  };
  const s3Response = await fetch(`${base}/api/v1/works/${work.id}/imports/s3`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(importBody),
  });
  await expectStatus(s3Response, 201, 'S3 import');
  const imported = (await s3Response.json()) as {
    artifact: { id: string; sha256: string; mediaType: string };
    link: { filename: string; role: string; origin: string; originRef: string };
    source: { versionId: string; etag: string };
    reused: boolean;
  };
  assert.equal(imported.reused, false);
  assert.equal(imported.artifact.sha256, sha256(fullBytes));
  assert.equal(imported.artifact.mediaType, 'video/mp4');
  assert.equal(imported.link.origin, 's3');
  assert.equal(imported.link.filename, 'from-s3.mp4');
  assert.equal(imported.source.versionId, version1.versionId);
  assert.ok(imported.link.originRef.includes('versionId='));

  const repeatedS3 = await fetch(`${base}/api/v1/works/${work.id}/imports/s3`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(importBody),
  });
  await expectStatus(repeatedS3, 201, 'repeat S3 import');
  const repeatedImported = (await repeatedS3.json()) as {
    artifact: { id: string };
    reused: boolean;
  };
  assert.equal(repeatedImported.reused, true);
  assert.equal(repeatedImported.artifact.id, imported.artifact.id);

  const wrongEtag = await fetch(`${base}/api/v1/works/${work.id}/imports/s3`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ ...importBody, expectedEtag: 'different' }),
  });
  assert.equal(wrongEtag.status, 409);
  const missingKey = await fetch(`${base}/api/v1/works/${work.id}/imports/s3`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      bucket,
      key: 'sources/missing.mp4',
      versionId: version2.versionId,
      role: 'video',
    }),
  });
  assert.equal(missingKey.status, 404);

  const clipArgsBefore = clipArgsFile
    ? await readFile(clipArgsFile, 'utf8').catch(() => '')
    : '';
  const clipBody = {
    sourceArtifactId: completed.media.artifact.id,
    model: 'moonshotai/kimi-k3.1-pro',
    fallbackModel: 'minimax/minimax-m4',
    idempotencyKey: `api-clip-${randomUUID()}`,
  };
  const forbidden = await fetch(`${base}/api/v1/works/${work.id}/clips`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ ...clipBody, model: 'google/gemini-3.8-flash' }),
  });
  assert.equal(forbidden.status, 400);
  if (clipArgsFile)
    assert.equal(
      await readFile(clipArgsFile, 'utf8').catch(() => ''),
      clipArgsBefore,
    );
  const wrongSource = await fetch(`${base}/api/v1/works/${work.id}/clips`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({
      ...clipBody,
      sourceArtifactId: audio.media.artifact.id,
      idempotencyKey: `api-clip-${randomUUID()}`,
    }),
  });
  assert.equal(wrongSource.status, 400);

  const clipResponse = await fetch(`${base}/api/v1/works/${work.id}/clips`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(clipBody),
  });
  await expectStatus(clipResponse, 201, 'clip run');
  const clip = (await clipResponse.json()) as {
    artifact: {
      id: string;
      sha256: string;
      sizeBytes: number;
      kind: string;
      mediaType: string;
    };
    link: {
      role: string;
      origin: string;
      originRef: string;
      metadata: Record<string, unknown>;
    };
    reused: boolean;
    engine: { name: string; version: string; revision: string };
    runId: string | null;
    requestedModel: string;
    model: string;
    provider: string;
    cost: { status: string };
    version: ClipVersion;
  };
  assert.equal(clip.reused, false);
  assert.equal(clip.artifact.kind, 'clip');
  assert.equal(clip.artifact.mediaType, 'video/mp4');
  assert.equal(clip.link.role, 'clip');
  assert.equal(clip.link.origin, 'clipyyy');
  assert.equal(clip.link.originRef, `clipyyy:key:${clipBody.idempotencyKey}`);
  assert.deepEqual(clip.engine, {
    name: 'clipyyy',
    version: '0.1.0',
    revision: 'fb45e2b0efc300e8f5a090618dc4f4a3c61016e2',
  });
  assert.equal(clip.requestedModel, 'moonshotai/kimi-k3.1-pro');
  assert.equal(clip.model, 'moonshotai/kimi-k3.1-pro');
  assert.equal(clip.provider, 'unknown');
  assert.deepEqual(clip.cost, { status: 'unknown' });
  assert.deepEqual(clip.link.metadata.boundaries, {
    startMs: 500,
    endMs: 2500,
    durationMs: 2000,
  });
  assert.equal(clip.version.revision, 1);
  assert.equal(clip.version.review, null);
  assert.equal(clip.version.provenance.kind, 'clipyyy');
  assert.equal(clip.version.snapshot.version.profile, null);
  assert.deepEqual(clip.version.snapshot.captions, null);
  assert.deepEqual(clip.version.snapshot.inputs, [
    {
      artifactId: completed.media.artifact.id,
      sha256: completed.media.artifact.sha256,
      sizeBytes: completed.media.artifact.sizeBytes,
    },
  ]);
  assert.deepEqual(clip.version.snapshot.render.editSpec, {
    schemaVersion: 1,
    kind: 'editSpec',
    sourceArtifactId: completed.media.artifact.id,
    outputDurationMs: 2000,
    profileRef: null,
    inputFiles: [
      {
        id: completed.media.artifact.id,
        sha256: completed.media.artifact.sha256,
        sizeBytes: completed.media.artifact.sizeBytes,
      },
    ],
    timeMap: [
      {
        inputFileId: completed.media.artifact.id,
        sourceStartMs: 500,
        sourceEndMs: 2500,
        outputStartMs: 0,
        outputEndMs: 2000,
      },
    ],
    effects: [],
  });
  assert.deepEqual(clip.version.snapshot.render.engine, clip.engine);
  assert.equal(
    clip.version.snapshot.render.fallbackModel,
    'minimax/minimax-m4',
  );
  assert.equal(
    clip.version.snapshot.render.requestedModel,
    'moonshotai/kimi-k3.1-pro',
  );
  assert.match(
    String(clip.version.snapshot.render.requestFingerprint),
    /^[0-9a-f]{64}$/,
  );

  const repeatedClip = await fetch(`${base}/api/v1/works/${work.id}/clips`, {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify(clipBody),
  });
  await expectStatus(repeatedClip, 201, 'repeat clip run');
  const repeatedClipResult = (await repeatedClip.json()) as {
    artifact: { id: string };
    reused: boolean;
    version: ClipVersion;
  };
  assert.equal(repeatedClipResult.reused, true);
  assert.equal(repeatedClipResult.artifact.id, clip.artifact.id);
  assert.equal(repeatedClipResult.version.id, clip.version.id);
  for (const conflictBody of [
    { ...clipBody, fallbackModel: 'deepseek/deepseek-v4.1-flash-1214' },
    { ...clipBody, options: { count: 2 } },
  ]) {
    const conflict = await fetch(`${base}/api/v1/works/${work.id}/clips`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify(conflictBody),
    });
    assert.equal(conflict.status, 409);
    assert.equal(
      ((await conflict.json()) as { code: string }).code,
      'IDEMPOTENCY_CONFLICT',
    );
  }
  const versionsResponse = await fetch(
    `${base}/api/v1/works/${work.id}/clip-versions`,
    { headers: cookieHeaders },
  );
  await expectStatus(versionsResponse, 200, 'clip versions');
  const versions = (await versionsResponse.json()) as ClipVersion[];
  assert.equal(versions.length, 1);
  assert.equal(versions[0]?.id, clip.version.id);

  if (clipArgsFile) {
    const args = (await readFile(clipArgsFile, 'utf8')).trim().split('\n');
    assert.equal(args[0], 'clip');
    assert.ok(args.includes('--model'));
    assert.equal(args[args.indexOf('--model') + 1], 'moonshotai/kimi-k3.1-pro');
    assert.ok(args.includes('--json'));
    assert.ok(args.includes('--out'));
    assert.ok(!args.includes('serve'));
  }
  if (clipEnvFile) {
    const lines = (await readFile(clipEnvFile, 'utf8')).trim().split('\n');
    const env = Object.fromEntries(
      lines.map((line) => {
        const position = line.indexOf('=');
        return [line.slice(0, position), line.slice(position + 1)];
      }),
    );
    assert.equal(env.CLIPYYY_LLM_MODEL, 'moonshotai/kimi-k3.1-pro');
    assert.equal(env.CLIPYYY_LLM_PROVIDER, 'openrouter');
    assert.ok(env.CLIPYYY_HOME?.includes('/clipyyy-home'));
  }

  const content = await fetch(
    `${base}/api/v1/artifacts/${clip.artifact.id}/content`,
    { headers: cookieHeaders },
  );
  await expectStatus(content, 200, 'clip content');
  assert.equal(content.headers.get('content-type'), 'video/mp4');
  assert.match(content.headers.get('content-disposition') ?? '', /^inline;/);
  assert.deepEqual(Buffer.from(await content.arrayBuffer()), verticalBytes);
  const download = await fetch(
    `${base}/api/v1/artifacts/${clip.artifact.id}/content?download=1`,
    { headers: cookieHeaders },
  );
  await expectStatus(download, 200, 'clip download');
  assert.match(
    download.headers.get('content-disposition') ?? '',
    /^attachment;/,
  );

  const listed = await fetch(`${base}/api/v1/works/${work.id}/artifacts`, {
    headers: cookieHeaders,
  });
  await expectStatus(listed, 200, 'list artifacts');
  const artifacts = (await listed.json()) as Array<{
    artifact: { id: string; sha256: string };
    link: { id: string; role: string };
  }>;
  assert.ok(artifacts.length >= 5);
  assert.ok(artifacts.some((item) => item.link.role === 'clip'));
  assert.ok(
    artifacts.some((item) => item.artifact.id === completed.media.artifact.id),
  );
  assert.ok(
    artifacts.some((item) => item.artifact.id === short.media.artifact.id),
  );
  assert.ok(
    artifacts.some((item) => item.artifact.id === audio.media.artifact.id),
  );
  assert.ok(
    artifacts.some((item) => item.artifact.id === imported.artifact.id),
  );
  assert.ok(!JSON.stringify(artifacts).includes('storageKey'));

  const metadata = await fetch(`${base}/api/v1/artifacts/${clip.artifact.id}`, {
    headers: cookieHeaders,
  });
  await expectStatus(metadata, 200, 'artifact metadata');
  const metadataView = (await metadata.json()) as Record<string, unknown>;
  assert.equal(metadataView.kind, 'clip');
  assert.equal(metadataView.mediaType, 'video/mp4');
  assert.equal('storageKey' in metadataView, false);
  assert.ok(metadataView.link);

  if (stateFile) {
    await writeFile(
      stateFile,
      JSON.stringify({
        workId: work.id,
        uploadSessionId: upload.id,
        fullArtifactId: completed.media.artifact.id,
        fullSha256: completed.media.artifact.sha256,
        shortArtifactId: short.media.artifact.id,
        shortSha256: short.media.artifact.sha256,
        audioArtifactId: audio.media.artifact.id,
        audioSha256: audio.media.artifact.sha256,
        clipArtifactId: clip.artifact.id,
        clipSha256: clip.artifact.sha256,
        s3ArtifactId: imported.artifact.id,
        s3Sha256: imported.artifact.sha256,
      }),
    );
  }
});

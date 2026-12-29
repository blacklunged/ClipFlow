import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

type Session = { cookie: string; csrfToken: string };

async function upload(
  base: string,
  session: Session,
  workId: string,
  filePath: string,
): Promise<{ artifactId: string; sha256: string }> {
  const bytes = await readFile(filePath);
  const created = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: session.cookie,
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify({
      filename: 'catalog.mp4',
      role: 'video',
      sizeBytes: bytes.length,
    }),
  });
  assert.equal(created.status, 201);
  let current = (await created.json()) as {
    id: string;
    missingChunks: number[];
    chunkSizeBytes: number;
  };
  for (const index of current.missingChunks) {
    const start = index * current.chunkSizeBytes;
    const response = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${current.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: session.cookie,
          'X-CSRF-Token': session.csrfToken,
        },
        body: bytes.subarray(start, start + current.chunkSizeBytes),
      },
    );
    assert.equal(response.status, 200);
    current = (await response.json()) as typeof current;
  }
  const completed = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${current.id}/complete`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: session.cookie,
        'X-CSRF-Token': session.csrfToken,
      },
      body: '{}',
    },
  );
  assert.equal(completed.status, 201);
  const body = (await completed.json()) as {
    media: { artifact: { id: string; sha256: string } };
  };
  return {
    artifactId: body.media.artifact.id,
    sha256: body.media.artifact.sha256,
  };
}

test('catalog API persists tags, immutable presets and idempotent batches', {
  skip:
    !process.env.TEST_API_URL ||
    !process.env.TEST_OPERATOR_TOKEN ||
    !process.env.TEST_VERTICAL_FIXTURE,
}, async () => {
  const base = process.env.TEST_API_URL as string;
  const login = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: process.env.TEST_OPERATOR_TOKEN }),
  });
  assert.equal(login.status, 201);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const csrfToken = ((await login.json()) as { csrfToken: string }).csrfToken;
  const session = { cookie, csrfToken };
  const headers = {
    'Content-Type': 'application/json',
    Cookie: cookie,
    'X-CSRF-Token': csrfToken,
  };
  const work = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Catalog API integration' }),
  });
  assert.equal(work.status, 201);
  const workId = ((await work.json()) as { id: string }).id;
  const source = await upload(
    base,
    session,
    workId,
    process.env.TEST_VERTICAL_FIXTURE as string,
  );

  const tagBody = JSON.stringify({
    artifactId: source.artifactId,
    namespace: 'content-kind',
    value: 'funny',
  });
  const firstTag = await fetch(`${base}/api/v1/works/${workId}/tags`, {
    method: 'POST',
    headers,
    body: tagBody,
  });
  assert.equal(firstTag.status, 201, await firstTag.clone().text());
  assert.equal(((await firstTag.json()) as { reused: boolean }).reused, false);
  const secondTag = await fetch(`${base}/api/v1/works/${workId}/tags`, {
    method: 'POST',
    headers,
    body: tagBody,
  });
  assert.equal(((await secondTag.json()) as { reused: boolean }).reused, true);
  const listedTags = await fetch(
    `${base}/api/v1/works/${workId}/tags?artifactId=${source.artifactId}`,
    { headers: { Cookie: cookie } },
  );
  assert.equal(listedTags.status, 200);
  assert.equal(((await listedTags.json()) as unknown[]).length, 1);

  const preset = {
    id: 'catalog-pass-through',
    processingPresetId: 'funny-direct-v1',
    processingPresetVersion: 1,
    renderProfile: 'youtube-shorts-pass-through-v1',
    layers: [],
    captions: { enabled: false, styleId: null },
    audioMix: null,
  };
  const firstPreset = await fetch(
    `${base}/api/v1/works/${workId}/render-presets`,
    { method: 'POST', headers, body: JSON.stringify(preset) },
  );
  assert.equal(firstPreset.status, 201, await firstPreset.clone().text());
  const presetResult = (await firstPreset.json()) as {
    reused: boolean;
    snapshot: { version: number };
  };
  assert.equal(presetResult.reused, false);
  assert.equal(presetResult.snapshot.version, 1);
  const repeatedPreset = await fetch(
    `${base}/api/v1/works/${workId}/render-presets`,
    { method: 'POST', headers, body: JSON.stringify(preset) },
  );
  assert.equal(
    ((await repeatedPreset.json()) as { reused: boolean }).reused,
    true,
  );

  const batchPayload = {
    presetId: 'catalog-pass-through',
    presetVersion: 1,
    inputs: [
      { artifactId: source.artifactId, sha256: source.sha256, role: 'source' },
    ],
  };
  const firstBatch = await fetch(
    `${base}/api/v1/works/${workId}/render-batches`,
    { method: 'POST', headers, body: JSON.stringify(batchPayload) },
  );
  assert.equal(firstBatch.status, 201, await firstBatch.clone().text());
  const batchResult = (await firstBatch.json()) as {
    reused: boolean;
    batch: { id: string; items: [{ requestKey: string }] };
  };
  assert.equal(batchResult.reused, false);
  const repeatedBatch = await fetch(
    `${base}/api/v1/works/${workId}/render-batches`,
    { method: 'POST', headers, body: JSON.stringify(batchPayload) },
  );
  const repeatedBatchResult =
    (await repeatedBatch.json()) as typeof batchResult;
  assert.equal(repeatedBatchResult.reused, true);
  assert.equal(repeatedBatchResult.batch.id, batchResult.batch.id);
  assert.equal(
    repeatedBatchResult.batch.items[0].requestKey,
    batchResult.batch.items[0].requestKey,
  );
});

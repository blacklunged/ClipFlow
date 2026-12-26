import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const audioFixture = process.env.TEST_AUDIO_FIXTURE;

async function expectStatus(
  response: Response,
  status: number,
  label: string,
): Promise<Response> {
  if (response.status !== status)
    assert.fail(
      `${label}: expected HTTP ${status}, got ${response.status}: ${await response.text()}`,
    );
  return response;
}

test('imports, edits and exports subtitles without creating a video', {
  skip: !base || !token || !audioFixture,
}, async () => {
  if (!base || !token || !audioFixture)
    throw new Error('API transcript settings required');
  const login = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  await expectStatus(login, 201, 'login');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const session = (await login.json()) as {
    actorId: string;
    csrfToken: string;
  };
  const headers = {
    'Content-Type': 'application/json',
    Cookie: cookie,
    'X-CSRF-Token': session.csrfToken,
  };
  const workResponse = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'A08 manual subtitles' }),
  });
  await expectStatus(workResponse, 201, 'create work');
  const work = (await workResponse.json()) as { id: string };

  const bytes = await readFile(audioFixture);
  const uploadResponse = await fetch(
    `${base}/api/v1/works/${work.id}/uploads`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'voice.wav',
        role: 'audio',
        sizeBytes: bytes.length,
      }),
    },
  );
  await expectStatus(uploadResponse, 201, 'create upload');
  const upload = (await uploadResponse.json()) as {
    id: string;
    missingChunks: number[];
    chunkSizeBytes: number;
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const response = await fetch(
      `${base}/api/v1/works/${work.id}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/octet-stream',
          'X-CSRF-Token': session.csrfToken,
        },
        body: bytes.subarray(start, start + upload.chunkSizeBytes),
      },
    );
    await expectStatus(response, 200, `upload chunk ${index}`);
  }
  const complete = await fetch(
    `${base}/api/v1/works/${work.id}/uploads/${upload.id}/complete`,
    { method: 'POST', headers, body: '{}' },
  );
  await expectStatus(complete, 201, 'complete upload');
  const completed = (await complete.json()) as {
    media: { artifact: { id: string } };
  };
  const sourceArtifactId = completed.media.artifact.id;
  const artifactCount = async () => {
    const response = await fetch(`${base}/api/v1/works/${work.id}/artifacts`, {
      headers: { Cookie: cookie },
    });
    await expectStatus(response, 200, 'list artifacts');
    return ((await response.json()) as unknown[]).length;
  };
  const before = await artifactCount();

  const importedResponse = await fetch(
    `${base}/api/v1/works/${work.id}/transcripts/import`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        format: 'srt',
        content: '1\n00:00:00,100 --> 00:00:00,900\nПривет, мир!\n',
        timeBase: 'fragment',
        fragmentStartMs: 100,
        audioArtifactId: sourceArtifactId,
      }),
    },
  );
  await expectStatus(importedResponse, 201, 'import transcript');
  const imported = (await importedResponse.json()) as {
    id: string;
    revision: number;
    segments: Array<{ startMs: number; endMs: number; text: string }>;
  };
  assert.equal(imported.revision, 1);
  assert.deepEqual(imported.segments, [
    { startMs: 200, endMs: 1_000, text: 'Привет, мир!' },
  ]);

  const split = [
    { startMs: 200, endMs: 600, text: 'Привет,' },
    { startMs: 600, endMs: 1_000, text: 'мир!' },
  ];
  const updatedResponse = await fetch(
    `${base}/api/v1/works/${work.id}/transcripts/${imported.id}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ expectedRevision: 1, segments: split }),
    },
  );
  await expectStatus(updatedResponse, 200, 'update transcript');
  const updated = (await updatedResponse.json()) as {
    revision: number;
    segments: typeof split;
  };
  assert.equal(updated.revision, 2);
  assert.deepEqual(updated.segments, split);

  const conflictResponse = await fetch(
    `${base}/api/v1/works/${work.id}/transcripts/${imported.id}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ expectedRevision: 1, segments: split }),
    },
  );
  await expectStatus(conflictResponse, 409, 'stale transcript revision');
  const conflict = (await conflictResponse.json()) as {
    code: string;
    currentRevision: number;
    current: { revision: number };
  };
  assert.equal(conflict.code, 'TRANSCRIPT_REVISION_CONFLICT');
  assert.equal(conflict.currentRevision, 2);
  assert.equal(conflict.current.revision, 2);

  const originalResponse = await fetch(
    `${base}/api/v1/works/${work.id}/transcripts/${imported.id}?revision=1`,
    { headers: { Cookie: cookie } },
  );
  await expectStatus(originalResponse, 200, 'read original revision');
  const original = (await originalResponse.json()) as {
    segments: typeof split;
  };
  assert.deepEqual(original.segments, [
    { startMs: 200, endMs: 1_000, text: 'Привет, мир!' },
  ]);

  const exportResponse = await fetch(
    `${base}/api/v1/works/${work.id}/transcripts/${imported.id}/export?format=srt&revision=1`,
    { headers: { Cookie: cookie } },
  );
  await expectStatus(exportResponse, 200, 'export original SRT');
  assert.match(exportResponse.headers.get('content-type') ?? '', /subrip/);
  const srt = await exportResponse.text();
  assert.match(srt, /00:00:00,200 --> 00:00:01,000/);
  assert.match(srt, /Привет, мир!/);
  assert.equal(await artifactCount(), before);
});

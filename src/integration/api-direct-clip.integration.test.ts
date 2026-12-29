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
      filename: 'direct.mp4',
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
  const result = (await completed.json()) as {
    media: { artifact: { id: string; sha256: string } };
  };
  return {
    artifactId: result.media.artifact.id,
    sha256: result.media.artifact.sha256,
  };
}

test('direct clip registration reuses the accepted artifact without recoding', {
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
    body: JSON.stringify({ title: 'Direct clip integration' }),
  });
  assert.equal(work.status, 201);
  const workId = ((await work.json()) as { id: string }).id;
  const source = await upload(
    base,
    session,
    workId,
    process.env.TEST_VERTICAL_FIXTURE as string,
  );
  const direct = () =>
    fetch(`${base}/api/v1/works/${workId}/direct-clips`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ artifactId: source.artifactId }),
    });
  const first = await direct();
  assert.equal(first.status, 201, await first.clone().text());
  const firstBody = (await first.json()) as {
    reused: boolean;
    version: { artifactId: string; sha256: string; id: string };
    compatibility: { profileId: string; compatible: boolean };
  };
  assert.equal(firstBody.reused, false);
  assert.equal(firstBody.version.artifactId, source.artifactId);
  assert.equal(firstBody.version.sha256, source.sha256);
  assert.equal(
    firstBody.compatibility.profileId,
    'youtube-shorts-pass-through-v1',
  );
  assert.equal(firstBody.compatibility.compatible, true);
  const second = await direct();
  assert.equal(second.status, 201);
  const secondBody = (await second.json()) as {
    reused: boolean;
    version: { id: string };
  };
  assert.equal(secondBody.reused, true);
  assert.equal(secondBody.version.id, firstBody.version.id);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

interface PersistedState {
  workId: string;
  uploadSessionId: string;
  fullArtifactId: string;
  fullSha256: string;
  shortArtifactId: string;
  shortSha256: string;
  audioArtifactId: string;
  audioSha256: string;
  clipArtifactId: string;
  clipSha256: string;
  s3ArtifactId: string;
  s3Sha256: string;
}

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

const base = process.env.TEST_API_URL;
const token = process.env.TEST_OPERATOR_TOKEN;
const stateFile = process.env.TEST_STATE_FILE;
const fullFixture = process.env.TEST_MEDIA_FIXTURE;
const shortFixture = process.env.TEST_SHORT_FIXTURE;
const audioFixture = process.env.TEST_AUDIO_FIXTURE;
const verticalFixture = process.env.TEST_VERTICAL_FIXTURE;

test('keeps completed uploads, originals and clips available after API restart', {
  skip:
    !base ||
    !token ||
    !stateFile ||
    !fullFixture ||
    !shortFixture ||
    !audioFixture ||
    !verticalFixture,
}, async () => {
  if (
    !base ||
    !token ||
    !stateFile ||
    !fullFixture ||
    !shortFixture ||
    !audioFixture ||
    !verticalFixture
  )
    throw new Error('restart settings required');
  const state = JSON.parse(await readFile(stateFile, 'utf8')) as PersistedState;
  const login = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  await expectStatus(login, 201, 'login after restart');
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie?.startsWith('clipflow_session='));
  const cookieHeaders = { Cookie: cookie as string };

  const workResponse = await fetch(`${base}/api/v1/works/${state.workId}`, {
    headers: cookieHeaders,
  });
  await expectStatus(workResponse, 200, 'work after restart');

  const uploadResponse = await fetch(
    `${base}/api/v1/works/${state.workId}/uploads/${state.uploadSessionId}`,
    { headers: cookieHeaders },
  );
  await expectStatus(uploadResponse, 200, 'upload session after restart');
  const upload = (await uploadResponse.json()) as {
    status: string;
    artifactId: string | null;
    missingChunks: number[];
  };
  assert.equal(upload.status, 'completed');
  assert.equal(upload.artifactId, state.fullArtifactId);
  assert.deepEqual(upload.missingChunks, []);

  const listResponse = await fetch(
    `${base}/api/v1/works/${state.workId}/artifacts`,
    { headers: cookieHeaders },
  );
  await expectStatus(listResponse, 200, 'artifact list after restart');
  const listed = (await listResponse.json()) as Array<{
    artifact: { id: string; sha256: string };
    link: { role: string; origin: string; artifactId: string };
  }>;
  assert.ok(listed.length >= 5);
  assert.ok(!JSON.stringify(listed).includes('storageKey'));
  assert.ok(
    listed.some(
      (item) => item.link.origin === 's3' && item.link.role === 'video',
    ),
  );

  const cases = [
    {
      label: 'full original',
      artifactId: state.fullArtifactId,
      expectedSha: state.fullSha256,
      fixture: fullFixture,
      mediaType: 'video/mp4',
    },
    {
      label: 'short source',
      artifactId: state.shortArtifactId,
      expectedSha: state.shortSha256,
      fixture: shortFixture,
      mediaType: 'video/mp4',
    },
    {
      label: 'audio source',
      artifactId: state.audioArtifactId,
      expectedSha: state.audioSha256,
      fixture: audioFixture,
      mediaType: 'audio/wav',
    },
    {
      label: 'clip result',
      artifactId: state.clipArtifactId,
      expectedSha: state.clipSha256,
      fixture: verticalFixture,
      mediaType: 'video/mp4',
    },
  ];
  for (const item of cases) {
    const metadataResponse = await fetch(
      `${base}/api/v1/artifacts/${item.artifactId}`,
      { headers: cookieHeaders },
    );
    await expectStatus(metadataResponse, 200, `${item.label} metadata`);
    const metadata = (await metadataResponse.json()) as Record<string, unknown>;
    assert.equal(metadata.id, item.artifactId);
    assert.equal(metadata.sha256, item.expectedSha);
    assert.equal(metadata.mediaType, item.mediaType);
    assert.equal('storageKey' in metadata, false);

    const contentResponse = await fetch(
      `${base}/api/v1/artifacts/${item.artifactId}/content`,
      { headers: cookieHeaders },
    );
    await expectStatus(contentResponse, 200, `${item.label} content`);
    assert.equal(contentResponse.headers.get('content-type'), item.mediaType);
    const bytes = Buffer.from(await contentResponse.arrayBuffer());
    assert.equal(sha256(bytes), item.expectedSha);
    assert.deepEqual(bytes, await readFile(item.fixture));
  }

  const clipMetadata = await fetch(
    `${base}/api/v1/artifacts/${state.clipArtifactId}`,
    { headers: cookieHeaders },
  );
  await expectStatus(clipMetadata, 200, 'clip metadata after restart');
  const clip = (await clipMetadata.json()) as {
    kind: string;
    link: {
      role: string;
      origin: string;
      metadata: Record<string, unknown>;
    };
  };
  assert.equal(clip.kind, 'clip');
  assert.equal(clip.link.role, 'clip');
  assert.equal(clip.link.origin, 'clipyyy');
  assert.equal(clip.link.metadata.sourceArtifactId, state.fullArtifactId);
  assert.deepEqual(clip.link.metadata.engine, {
    name: 'clipyyy',
    version: '0.1.0',
    revision: 'fb45e2b0efc300e8f5a090618dc4f4a3c61016e2',
  });
  assert.equal(clip.link.metadata.model, 'moonshotai/kimi-k3.1-pro');
  assert.equal(clip.link.metadata.provider, 'unknown');
  assert.deepEqual(clip.link.metadata.cost, { status: 'unknown' });
  assert.deepEqual(clip.link.metadata.boundaries, {
    startMs: 500,
    endMs: 2500,
    durationMs: 2000,
  });
});

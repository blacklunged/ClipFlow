import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

type JsonObject = Record<string, unknown>;

type Session = {
  actorId: string;
  csrfToken: string;
  cookie: string;
};

async function uploadVideo(
  base: string,
  session: Session,
  workId: string,
  filePath: string,
): Promise<string> {
  const bytes = await readFile(filePath);
  const filename = filePath.split('/').at(-1) ?? 'video.mp4';
  const headers = {
    'Content-Type': 'application/json',
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };
  const created = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename, role: 'video', sizeBytes: bytes.length }),
  });
  assert.equal(created.status, 201);
  let upload = (await created.json()) as {
    id: string;
    missingChunks: number[];
    chunkSizeBytes: number;
    status: string;
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const end = Math.min(bytes.length, start + upload.chunkSizeBytes);
    const put = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: session.cookie,
          'X-CSRF-Token': session.csrfToken,
        },
        body: bytes.subarray(start, end),
      },
    );
    assert.equal(put.status, 200);
    upload = (await put.json()) as typeof upload;
  }
  const completed = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
    {
      method: 'POST',
      headers,
      body: '{}',
    },
  );
  assert.equal(completed.status, 201);
  const result = (await completed.json()) as {
    media: { artifact: { id: string } };
  };
  return result.media.artifact.id;
}

function originalFrameTimestampsMs(filePath: string): number[] {
  const output = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_frames',
      '-show_entries',
      'frame=best_effort_timestamp_time',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ],
    { encoding: 'utf8' },
  );
  const values = output
    .split(/\r?\n/)
    .map((line) => /^\s*(-?\d+(?:\.\d+)?)/.exec(line)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .filter(Number.isFinite);
  assert.ok(values.length > 2);
  const first = values[0] as number;
  return values.map((value) => Math.max(0, Math.round((value - first) * 1000)));
}

test('API preserves highlight revisions, conflicts, drafts and exact VFR frames', {
  skip:
    !process.env.TEST_API_URL ||
    !process.env.TEST_OPERATOR_TOKEN ||
    !process.env.TEST_MEDIA_FIXTURE ||
    !process.env.TEST_SHORT_FIXTURE ||
    !process.env.TEST_VFR_FIXTURE,
}, async () => {
  const base = process.env.TEST_API_URL as string;
  const token = process.env.TEST_OPERATOR_TOKEN as string;
  const login = await fetch(`${base}/api/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  assert.equal(login.status, 201);
  const cookie = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const loginBody = (await login.json()) as {
    actorId: string;
    csrfToken: string;
  };
  const session: Session = {
    actorId: loginBody.actorId,
    csrfToken: loginBody.csrfToken,
    cookie,
  };
  const headers = {
    'Content-Type': 'application/json',
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };

  const workResponse = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'A05 highlights integration' }),
  });
  assert.equal(workResponse.status, 201);
  const work = (await workResponse.json()) as { id: string };
  assert.equal(
    (await fetch(`${base}/api/v1/works/${work.id}/highlights`)).status,
    401,
  );
  assert.equal(
    (
      await fetch(`${base}/api/v1/works/${work.id}/highlights`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: session.cookie },
        body: JSON.stringify({
          sourceDurationMs: 10_000,
          startMs: 0,
          endMs: 1_000,
        }),
      })
    ).status,
    403,
  );

  const fullArtifactId = await uploadVideo(
    base,
    session,
    work.id,
    process.env.TEST_MEDIA_FIXTURE as string,
  );
  const shortArtifactId = await uploadVideo(
    base,
    session,
    work.id,
    process.env.TEST_SHORT_FIXTURE as string,
  );
  const vfrArtifactId = await uploadVideo(
    base,
    session,
    work.id,
    process.env.TEST_VFR_FIXTURE as string,
  );

  const firstResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sourceArtifactId: fullArtifactId,
        startMs: 1_000,
        punchlineMs: 2_000,
        endMs: 3_000,
        leadMs: 500,
      }),
    },
  );
  assert.equal(firstResponse.status, 201);
  const first = (await firstResponse.json()) as {
    id: string;
    revision: number;
    sourceArtifactId: string;
    punchlineMs: number | null;
    draft: boolean;
  };
  assert.equal(first.revision, 1);
  assert.equal(first.draft, false);
  assert.equal(first.sourceArtifactId, fullArtifactId);
  assert.equal(first.punchlineMs, 2_000);

  const secondResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sourceArtifactId: fullArtifactId,
        startMs: 3_000,
        punchlineMs: null,
        endMs: 4_000,
      }),
    },
  );
  assert.equal(secondResponse.status, 201);
  const second = (await secondResponse.json()) as {
    id: string;
    punchlineMs: number | null;
  };
  assert.notEqual(second.id, first.id);
  assert.equal(second.punchlineMs, null);

  const movedResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights/${first.id}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ expectedRevision: 1, startMs: 2_000 }),
    },
  );
  assert.equal(movedResponse.status, 200);
  const moved = (await movedResponse.json()) as {
    revision: number;
    startMs: number;
    punchlineMs: number | null;
  };
  assert.equal(moved.revision, 2);
  assert.equal(moved.startMs, 2_000);
  assert.equal(moved.punchlineMs, null);

  const staleResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights/${first.id}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ expectedRevision: 1, endMs: 4_000 }),
    },
  );
  assert.equal(staleResponse.status, 409);
  const stale = (await staleResponse.json()) as JsonObject;
  assert.equal(stale.code, 'HIGHLIGHT_REVISION_CONFLICT');
  assert.equal(stale.currentRevision, 2);
  assert.equal((stale.current as JsonObject).id, first.id);

  const conflictCopyResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sourceArtifactId: fullArtifactId,
        startMs: 1_000,
        punchlineMs: 2_000,
        endMs: 4_000,
        leadMs: 500,
      }),
    },
  );
  assert.equal(conflictCopyResponse.status, 201);
  const conflictCopy = (await conflictCopyResponse.json()) as { id: string };
  assert.notEqual(conflictCopy.id, first.id);

  const draftResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sourceDurationMs: 180_000,
        startMs: 120_000,
        punchlineMs: 140_000,
        endMs: 165_000,
        leadMs: 500,
      }),
    },
  );
  assert.equal(draftResponse.status, 201);
  const draft = (await draftResponse.json()) as {
    id: string;
    revision: number;
    draft: boolean;
  };
  assert.equal(draft.draft, true);

  const exportedResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights/export`,
    { headers: { Cookie: session.cookie } },
  );
  assert.equal(exportedResponse.status, 200);
  const manifest = (await exportedResponse.json()) as {
    kind: string;
    selections: Array<{ id: string }>;
  };
  assert.equal(manifest.kind, 'highlights');
  assert.ok(manifest.selections.length >= 4);
  const importedResponse = await fetch(
    `${base}/api/v1/works/${work.id}/highlights/import`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(manifest),
    },
  );
  assert.equal(importedResponse.status, 201);
  const imported = (await importedResponse.json()) as Array<{
    id: string;
    origin: string;
  }>;
  assert.equal(imported.length, manifest.selections.length);
  const originalIds = new Set(manifest.selections.map((item) => item.id));
  assert.ok(imported.every((item) => !originalIds.has(item.id)));
  assert.ok(imported.every((item) => item.origin === 'import'));

  const draftOnlyWorkResponse = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'A05 JSON without media' }),
  });
  assert.equal(draftOnlyWorkResponse.status, 201);
  const draftOnlyWork = (await draftOnlyWorkResponse.json()) as { id: string };
  const portable = {
    schemaVersion: 1,
    kind: 'highlights',
    timeBase: 'source',
    mediaRef: 'main',
    durationMs: 180_000,
    selections: [
      {
        id: 'scene-1',
        startMs: 120_000,
        endMs: 165_000,
        punchlineMs: 140_000,
      },
    ],
  };
  const noMediaImport = await fetch(
    `${base}/api/v1/works/${draftOnlyWork.id}/highlights/import`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(portable),
    },
  );
  assert.equal(noMediaImport.status, 201);
  const noMediaScenes = (await noMediaImport.json()) as Array<{
    draft: boolean;
    punchlineMs: number | null;
    sourceDurationMs: number;
  }>;
  assert.equal(noMediaScenes[0]?.draft, true);
  assert.equal(noMediaScenes[0]?.punchlineMs, 140_000);
  assert.equal(noMediaScenes[0]?.sourceDurationMs, 180_000);

  const shortBinding = await fetch(
    `${base}/api/v1/works/${work.id}/highlights/${draft.id}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        expectedRevision: draft.revision,
        sourceArtifactId: shortArtifactId,
      }),
    },
  );
  assert.equal(shortBinding.status, 422);
  assert.equal(
    ((await shortBinding.json()) as JsonObject).code,
    'HIGHLIGHT_EXCEEDS_SOURCE_DURATION',
  );
  const afterRejectedBind = await fetch(
    `${base}/api/v1/works/${work.id}/highlights`,
    { headers: { Cookie: session.cookie } },
  );
  assert.equal(afterRejectedBind.status, 200);
  const scenesAfterRejectedBind = (await afterRejectedBind.json()) as Array<{
    id: string;
    draft: boolean;
    revision: number;
  }>;
  const unchangedDraft = scenesAfterRejectedBind.find(
    (scene) => scene.id === draft.id,
  );
  assert.equal(unchangedDraft?.draft, true);
  assert.equal(unchangedDraft?.revision, 1);

  const timestamps = originalFrameTimestampsMs(
    process.env.TEST_VFR_FIXTURE as string,
  );
  const gapIndex = timestamps.findIndex(
    (value, index) =>
      index > 0 && value - (timestamps[index - 1] as number) > 100,
  );
  assert.ok(gapIndex > 0, 'VFR fixture must contain a timestamp gap');
  const previousTimestamp = timestamps[gapIndex - 1] as number;
  const nextTimestamp = timestamps[gapIndex] as number;
  const frameQuery = (positionMs: number, direction: string) =>
    new URLSearchParams({
      sourceArtifactId: vfrArtifactId,
      positionMs: String(positionMs),
      direction,
    }).toString();
  const nextFrameUrl = `${base}/api/v1/works/${work.id}/highlights/frames?${frameQuery(previousTimestamp, 'next')}`;
  const firstNext = await fetch(nextFrameUrl, {
    headers: { Cookie: session.cookie },
  });
  assert.equal(firstNext.status, 200);
  assert.equal(firstNext.headers.get('content-type'), 'image/jpeg');
  assert.equal(
    Number(firstNext.headers.get('x-clipflow-frame-timestamp-ms')),
    nextTimestamp,
  );
  assert.equal(firstNext.headers.get('x-clipflow-frame-cached'), 'false');
  const firstBytes = Buffer.from(await firstNext.arrayBuffer());
  assert.equal(firstBytes[0], 0xff);
  assert.equal(firstBytes[1], 0xd8);
  const secondNext = await fetch(nextFrameUrl, {
    headers: { Cookie: session.cookie },
  });
  assert.equal(secondNext.status, 200);
  assert.equal(secondNext.headers.get('x-clipflow-frame-cached'), 'true');
  assert.deepEqual(Buffer.from(await secondNext.arrayBuffer()), firstBytes);
  const previousFrame = await fetch(
    `${base}/api/v1/works/${work.id}/highlights/frames?${frameQuery(nextTimestamp, 'previous')}`,
    { headers: { Cookie: session.cookie } },
  );
  assert.equal(previousFrame.status, 200);
  assert.equal(
    Number(previousFrame.headers.get('x-clipflow-frame-timestamp-ms')),
    previousTimestamp,
  );
});

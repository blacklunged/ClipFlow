import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

type Session = {
  cookie: string;
  csrfToken: string;
};

async function uploadVideo(
  base: string,
  session: Session,
  workId: string,
  filePath: string,
): Promise<string> {
  const bytes = await readFile(filePath);
  const created = await fetch(`${base}/api/v1/works/${workId}/uploads`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: session.cookie,
      'X-CSRF-Token': session.csrfToken,
    },
    body: JSON.stringify({
      filename: 'standup.mp4',
      role: 'video',
      sizeBytes: bytes.length,
    }),
  });
  assert.equal(created.status, 201);
  let upload = (await created.json()) as {
    id: string;
    missingChunks: number[];
    chunkSizeBytes: number;
  };
  for (const index of upload.missingChunks) {
    const start = index * upload.chunkSizeBytes;
    const response = await fetch(
      `${base}/api/v1/works/${workId}/uploads/${upload.id}/chunks/${index}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          Cookie: session.cookie,
          'X-CSRF-Token': session.csrfToken,
        },
        body: bytes.subarray(start, start + upload.chunkSizeBytes),
      },
    );
    assert.equal(response.status, 200);
    upload = (await response.json()) as typeof upload;
  }
  const completed = await fetch(
    `${base}/api/v1/works/${workId}/uploads/${upload.id}/complete`,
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
  return ((await completed.json()) as { media: { artifact: { id: string } } })
    .media.artifact.id;
}

test('accepts, deduplicates, edits and renders clipyyy candidates from the original', {
  skip:
    !process.env.TEST_API_URL ||
    !process.env.TEST_OPERATOR_TOKEN ||
    !process.env.TEST_CANDIDATE_FIXTURE,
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
    Cookie: session.cookie,
    'X-CSRF-Token': session.csrfToken,
  };

  const createdWork = await fetch(`${base}/api/v1/works`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'A14 clip candidate selection' }),
  });
  assert.equal(createdWork.status, 201);
  const workId = ((await createdWork.json()) as { id: string }).id;
  const sourceArtifactId = await uploadVideo(
    base,
    session,
    workId,
    process.env.TEST_CANDIDATE_FIXTURE as string,
  );
  const selectionInput = {
    sourceArtifactId,
    options: {
      count: 2,
      minSeconds: 5,
      maxSeconds: 10,
      aspect: '9:16',
      language: 'ru',
      whisperModel: 'small',
    },
  };
  const selectedResponse = await fetch(
    `${base}/api/v1/works/${workId}/clip-selections`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(selectionInput),
    },
  );
  assert.equal(
    selectedResponse.status,
    201,
    await selectedResponse.clone().text(),
  );
  const selected = (await selectedResponse.json()) as {
    acceptedCount: number;
    accepted: Array<{
      id: string;
      revision: number;
      origin: string;
      sourceArtifactId: string;
      startMs: number;
      hookStartMs: number;
      punchlineMs: number;
      lastSentenceEndMs: number;
      endMs: number;
      candidateId: string;
      framing: {
        mode: 'face' | 'center' | 'manual';
        sourceWidth: number;
        sourceHeight: number;
        boxes: Array<{
          startMs: number;
          x: number;
          y: number;
          width: number;
          height: number;
        }>;
      };
    }>;
    duplicates: unknown[];
    rejected: unknown[];
  };
  assert.equal(selected.acceptedCount, 2);
  assert.equal(selected.accepted.length, 2);
  assert.deepEqual(selected.duplicates, []);
  assert.deepEqual(selected.rejected, []);
  assert.equal(selected.accepted[0]?.origin, 'clipyyy');
  assert.equal(selected.accepted[0]?.candidateId, 'clip-1');
  assert.equal(selected.accepted[0]?.punchlineMs, 650);

  const first = selected.accepted[0];
  const second = selected.accepted[1];
  assert.ok(first && second);
  const editedFraming = {
    mode: 'manual' as const,
    sourceWidth: 360,
    sourceHeight: 640,
    boxes: [{ startMs: 250, x: 70, y: 0, width: 203, height: 360 }],
  };
  const editedResponse = await fetch(
    `${base}/api/v1/works/${workId}/highlights/${first.id}`,
    {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        expectedRevision: first.revision,
        hookStartMs: 300,
        punchlineMs: 675,
        lastSentenceEndMs: 925,
        endMs: 975,
        framing: editedFraming,
      }),
    },
  );
  assert.equal(editedResponse.status, 200);
  const edited = (await editedResponse.json()) as typeof first;
  assert.equal(edited.revision, first.revision + 1);
  assert.equal(edited.lastSentenceEndMs, 925);
  assert.deepEqual(edited.framing, editedFraming);

  const repeatedResponse = await fetch(
    `${base}/api/v1/works/${workId}/clip-selections`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(selectionInput),
    },
  );
  assert.equal(repeatedResponse.status, 201);
  const repeated = (await repeatedResponse.json()) as {
    acceptedCount: number;
    accepted: unknown[];
    duplicates: Array<{
      matchedHighlightId: string;
    }>;
  };
  assert.equal(repeated.acceptedCount, 0);
  assert.equal(repeated.accepted.length, 0);
  assert.equal(repeated.duplicates.length, 2);

  const transcriptResponse = await fetch(
    `${base}/api/v1/works/${workId}/transcripts/import`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        format: 'srt',
        content: '1\n00:00:00,250 --> 00:00:00,900\nПривет, мир!\n',
        timeBase: 'source',
        audioArtifactId: sourceArtifactId,
      }),
    },
  );
  assert.equal(transcriptResponse.status, 201);
  const transcript = (await transcriptResponse.json()) as {
    id: string;
    revision: number;
  };

  const renderFirst = await fetch(`${base}/api/v1/works/${workId}/renders`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sourceArtifactId,
      startMs: edited.startMs,
      endMs: edited.endMs,
      profile: 'vertical-1080-v1',
      layout: { kind: 'cover', focusX: 0.5, focusY: 0.5, zoom: 1 },
      framing: edited.framing,
      captions: {
        transcriptId: transcript.id,
        revision: transcript.revision,
      },
      captionStyle: {
        fontId: 'lato',
        fontSize: 48,
        wordHighlight: true,
      },
      idempotencyKey: 'candidate-first-render',
    }),
  });
  assert.equal(renderFirst.status, 201);
  const renderedFirst = (await renderFirst.json()) as {
    artifact: { id: string };
    link: {
      origin: string;
      metadata: {
        sourceArtifactId: string;
        captionStyle: {
          fontId: string;
          fontSize: number;
          wordHighlight: boolean;
        };
        editSpec: {
          sourceArtifactId: string;
          effects: Array<Record<string, unknown>>;
        };
      };
    };
  };
  assert.equal(renderedFirst.link.origin, 'render');
  assert.equal(renderedFirst.link.metadata.sourceArtifactId, sourceArtifactId);
  assert.equal(
    renderedFirst.link.metadata.editSpec.sourceArtifactId,
    sourceArtifactId,
  );
  assert.equal(renderedFirst.link.metadata.captionStyle.fontId, 'lato');
  assert.ok(
    renderedFirst.link.metadata.editSpec.effects.some(
      (effect) => effect.kind === 'crop',
    ),
  );

  const renderSecond = await fetch(`${base}/api/v1/works/${workId}/renders`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sourceArtifactId,
      startMs: second.startMs,
      endMs: second.endMs,
      profile: 'vertical-360-preview',
      layout: {
        kind: 'square',
        centerX: 0.5,
        centerY: 0.421875,
        sizeByWidth: 0.8333333333333334,
        focusX: 0.5,
        focusY: 0.5,
        zoom: 1,
        background: { kind: 'blur' },
      },
      framing: second.framing,
      idempotencyKey: 'candidate-second-render',
    }),
  });
  assert.equal(renderSecond.status, 201);
  const renderedSecond = (await renderSecond.json()) as {
    artifact: { id: string };
  };
  assert.notEqual(renderedSecond.artifact.id, renderedFirst.artifact.id);
});

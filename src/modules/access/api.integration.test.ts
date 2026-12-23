import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import postgres from 'postgres';

test('API stores a manual work and guards work and artifact reads', {
  skip:
    !process.env.TEST_API_URL ||
    !process.env.TEST_DATABASE_URL ||
    !process.env.TEST_OPERATOR_TOKEN,
}, async () => {
  const base = process.env.TEST_API_URL as string;
  const token = process.env.TEST_OPERATOR_TOKEN as string;
  const db = postgres(process.env.TEST_DATABASE_URL as string);
  const noSession = await fetch(`${base}/api/v1/works/missing`);
  assert.equal(noSession.status, 401);
  const artifactId = `artifact-${randomUUID()}`;
  assert.equal(
    (await fetch(`${base}/api/v1/artifacts/${artifactId}`)).status,
    401,
  );
  try {
    const login = await fetch(`${base}/api/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(login.status, 201);
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie?.startsWith('clipflow_session='));
    const session = (await login.json()) as {
      actorId: string;
      csrfToken: string;
    };
    const headers = {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': session.csrfToken,
    };
    const unrelated = await fetch(`${base}/api/v1/artifacts/${artifactId}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(unrelated.status, 404);
    const denied = await fetch(`${base}/api/v1/works`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Denied' }),
    });
    assert.equal(denied.status, 403);
    const created = await fetch(`${base}/api/v1/works`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Scene' }),
    });
    assert.equal(created.status, 201);
    const work = (await created.json()) as { id: string; revision: number };
    assert.equal(work.revision, 1);
    const falseSuccess = await fetch(
      `${base}/api/v1/works/${work.id}/imports`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          expectedRevision: 1,
          result: {
            id: `step-${randomUUID()}`,
            revision: 1,
            kind: 'pipelineStep',
            schemaVersion: 1,
            actorId: session.actorId,
            inputRefs: [],
            validationStatus: 'accepted',
            payload: {
              schemaVersion: 1,
              kind: 'pipelineStep',
              id: 'step-x',
              workId: work.id,
              operation: 'manualReview',
              mode: 'manual',
              status: 'accepted',
              inputRefs: [],
            },
          },
        }),
      },
    );
    assert.equal(falseSuccess.status, 400);
    const checksum = '0'.repeat(64);
    const result = {
      id: artifactId,
      revision: 1,
      kind: 'artifact',
      schemaVersion: 1,
      actorId: session.actorId,
      inputRefs: [],
      validationStatus: 'accepted',
      payload: {
        schemaVersion: 1,
        kind: 'artifact',
        id: artifactId,
        mediaType: 'video/mp4',
        sizeBytes: 1,
        sha256: checksum,
      },
    };
    const missingArtifact = await fetch(
      `${base}/api/v1/works/${work.id}/imports`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedRevision: 1, result }),
      },
    );
    assert.equal(missingArtifact.status, 409);
    await db`INSERT INTO artifacts (id, kind, schema_version, storage_key, sha256, size_bytes, media_type, validation_status)
      VALUES (${artifactId}, 'video', 1, ${`test/${artifactId}`}, ${checksum}, 1, 'video/mp4', 'accepted')`;
    const imported = await fetch(`${base}/api/v1/works/${work.id}/imports`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ expectedRevision: 1, result }),
    });
    assert.equal(imported.status, 201);
    const view = (await imported.json()) as {
      revision: number;
      results: unknown[];
    };
    assert.equal(view.revision, 2);
    assert.equal(view.results.length, 1);
    const stale = await fetch(`${base}/api/v1/works/${work.id}/imports`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ expectedRevision: 1, result }),
    });
    assert.equal(stale.status, 409);
    const exported = await fetch(`${base}/api/v1/works/${work.id}/exports`, {
      method: 'POST',
      headers,
    });
    assert.equal(exported.status, 201);
    const manifest = (await exported.json()) as { work: { revision: number } };
    assert.equal(manifest.work.revision, 2);
    const metadata = await fetch(`${base}/api/v1/artifacts/${artifactId}`, {
      headers: { Cookie: cookie },
    });
    assert.equal(metadata.status, 200);
    const value = (await metadata.json()) as Record<string, unknown>;
    assert.equal(value.sha256, checksum);
    assert.equal('storageKey' in value, false);
  } finally {
    await db.end();
  }
});

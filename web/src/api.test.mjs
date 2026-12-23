import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClipFlowApi, manualStep } from './api.ts';

test('session, create, import and export use cookie and CSRF', async () => {
  const calls = [];
  const request = async (path, init) => {
    calls.push({ path, init });
    return new Response(
      JSON.stringify(
        path.endsWith('/session')
          ? { actorId: 'operator-1', csrfToken: 'csrf-1' }
          : path.endsWith('/exports')
            ? { schemaVersion: 1 }
            : {
                id: 'work-1',
                revision: path.endsWith('/imports') ? 2 : 1,
                title: 'Test',
                ownerId: 'operator-1',
                results: [],
              },
      ),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const api = new ClipFlowApi(request);
  const session = await api.session('token-1');
  const work = await api.createWork('Test', session.csrfToken);
  const result = manualStep(
    work.id,
    session.actorId,
    'manualReview',
    'result-1',
  );
  assert.equal(result.validationStatus, 'candidate');
  assert.equal(result.payload.status, 'waiting');
  const updated = await api.importResult(
    work.id,
    work.revision,
    result,
    session.csrfToken,
  );
  await api.exportWork(work.id, session.csrfToken);
  assert.equal(updated.revision, 2);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].init.credentials, 'include');
  for (const call of calls.slice(1))
    assert.equal(call.init.headers['X-CSRF-Token'], 'csrf-1');
  assert.equal(JSON.parse(calls[2].init.body).result.payload.workId, 'work-1');
});

test('failed API response cannot be treated as saved', async () => {
  const api = new ClipFlowApi(
    async () =>
      new Response(JSON.stringify({ message: 'Revision conflict' }), {
        status: 412,
      }),
  );
  await assert.rejects(
    api.importResult(
      'work-1',
      1,
      manualStep('work-1', 'operator-1', 'manualReview', 'result-1'),
      'csrf',
    ),
    /Revision conflict/,
  );
  assert.throws(
    () => manualStep('work-1', 'operator-1', ' ', 'result-1'),
    /Укажите/,
  );
});

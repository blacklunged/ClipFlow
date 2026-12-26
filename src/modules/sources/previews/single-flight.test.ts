import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SingleFlight } from './single-flight.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

test('keeps shared work alive when the first waiter aborts', async () => {
  const flight = new SingleFlight();
  const started = deferred<void>();
  const release = deferred<void>();
  let operationSignal: AbortSignal | undefined;
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const first = flight.run(
    'same-key',
    async (signal) => {
      operationSignal = signal;
      started.resolve();
      await release.promise;
      return 'shared-result';
    },
    { signal: firstAbort.signal },
  );
  await started.promise;
  const second = flight.run('same-key', () => 'unexpected', {
    signal: secondAbort.signal,
  });

  firstAbort.abort();
  await assert.rejects(() => first);
  assert.equal(operationSignal?.aborted, false);
  release.resolve();
  assert.deepEqual(await second, { value: 'shared-result', shared: true });
});

test('rejects only the later canceled waiter', async () => {
  const flight = new SingleFlight();
  const started = deferred<void>();
  const release = deferred<void>();
  let operationSignal: AbortSignal | undefined;
  const first = flight.run('same-key', async (signal) => {
    operationSignal = signal;
    started.resolve();
    await release.promise;
    return 'first-result';
  });
  await started.promise;
  const secondAbort = new AbortController();
  const second = flight.run('same-key', () => 'unexpected', {
    signal: secondAbort.signal,
  });

  secondAbort.abort();
  await assert.rejects(() => second);
  assert.equal(operationSignal?.aborted, false);
  release.resolve();
  assert.deepEqual(await first, { value: 'first-result', shared: false });
});

test('aborts shared work only after every waiter cancels', async () => {
  const flight = new SingleFlight();
  const started = deferred<void>();
  let operationSignal: AbortSignal | undefined;
  const operation = async (signal: AbortSignal) => {
    operationSignal = signal;
    started.resolve();
    return await new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), {
        once: true,
      });
    });
  };
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  const first = flight.run('same-key', operation, {
    signal: firstAbort.signal,
  });
  await started.promise;
  const second = flight.run('same-key', operation, {
    signal: secondAbort.signal,
  });

  firstAbort.abort();
  await assert.rejects(() => first);
  assert.equal(operationSignal?.aborted, false);
  secondAbort.abort();
  await assert.rejects(() => second);
  assert.equal(operationSignal?.aborted, true);
  assert.equal(flight.size, 0);

  assert.deepEqual(await flight.run('same-key', () => 'fresh'), {
    value: 'fresh',
    shared: false,
  });
});

test('does not start work for an already aborted waiter', async () => {
  const flight = new SingleFlight();
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(() =>
    flight.run(
      'same-key',
      () => {
        calls += 1;
        return 'unexpected';
      },
      { signal: controller.signal },
    ),
  );
  assert.equal(calls, 0);
});

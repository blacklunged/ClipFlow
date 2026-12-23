import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { OperatorSession } from './session.js';

test('session requires a valid cookie and CSRF token and expires', () => {
  let now = 1000;
  const session = new OperatorSession('operator-1', 'test-token', () => now);
  let setCookie = '';
  const response = {
    setHeader: (_name: string, value: string) => {
      setCookie = value;
    },
  } as ServerResponse;
  assert.throws(() => session.login('wrong-token', response));
  const login = session.login('test-token', response);
  const cookie = setCookie.split(';')[0];
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  const request = {
    headers: { cookie, 'x-csrf-token': login.csrfToken },
  } as unknown as IncomingMessage;
  assert.equal(session.require(request, true).actorId, 'operator-1');
  assert.throws(() =>
    session.require({ headers: { cookie } } as IncomingMessage, true),
  );
  assert.throws(() =>
    session.require({
      headers: { cookie: `${cookie}tampered` },
    } as IncomingMessage),
  );
  now += 12 * 60 * 60 * 1000;
  assert.throws(() => session.require(request));
});

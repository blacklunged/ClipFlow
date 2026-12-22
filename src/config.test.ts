import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiPort } from './config.js';

describe('apiPort', () => {
  it('uses the default and accepts a configured port', () => {
    assert.equal(apiPort(undefined), 3000);
    assert.equal(apiPort('8080'), 8080);
  });

  it('rejects invalid and out-of-range ports', () => {
    assert.throws(() => apiPort('0'));
    assert.throws(() => apiPort('65536'));
    assert.throws(() => apiPort('abc'));
  });
});

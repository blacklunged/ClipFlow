import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiPort, positiveInteger } from './config.js';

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

describe('positiveInteger', () => {
  it('uses a fallback and accepts bounded positive configuration values', () => {
    assert.equal(positiveInteger(undefined, 1024, 'SIZE'), 1024);
    assert.equal(positiveInteger('4096', 1024, 'SIZE', 8192), 4096);
  });

  it('rejects zero, fractions and values above the limit', () => {
    assert.throws(() => positiveInteger('0', 1024, 'SIZE'));
    assert.throws(() => positiveInteger('1.5', 1024, 'SIZE'));
    assert.throws(() => positiveInteger('9000', 1024, 'SIZE', 8192));
    assert.throws(() => positiveInteger('abc', 1024, 'SIZE'));
  });
});

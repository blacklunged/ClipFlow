import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseManualResult } from './manual.ts';

test('manual card accepts a note without ASR', () => {
  assert.deepEqual(
    parseManualResult('{"kind":"manualNote","note":"  Проверить паузу "}'),
    {
      kind: 'manualNote',
      note: 'Проверить паузу',
    },
  );
});

test('manual card rejects malformed or incomplete data', () => {
  assert.throws(() => parseManualResult('{'), SyntaxError);
  assert.throws(
    () => parseManualResult('{"kind":"manualNote","note":" "}'),
    /Нужен JSON/,
  );
});

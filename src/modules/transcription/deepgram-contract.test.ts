import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  DEEPGRAM_ASR_CONTRACT,
  DeepgramContractError,
  inspectDeepgramResponse,
} from './deepgram-contract.js';

function loadResponse(): unknown {
  return JSON.parse(
    readFileSync('docs/contracts/examples/asr-deepgram-response.json', 'utf8'),
  );
}

function asObject(value: unknown): Record<string, unknown> {
  assert.ok(
    value !== null && typeof value === 'object' && !Array.isArray(value),
  );
  return value as Record<string, unknown>;
}

function primaryAlternative(value: unknown): Record<string, unknown> {
  const results = asObject(asObject(value).results);
  assert.ok(Array.isArray(results.channels));
  const channel = asObject(results.channels[0]);
  assert.ok(Array.isArray(channel.alternatives));
  return asObject(channel.alternatives[0]);
}

test('Deepgram contract fixes Russian Nova-3 pre-recorded defaults', () => {
  assert.equal(
    DEEPGRAM_ASR_CONTRACT.endpoint,
    'https://api.deepgram.com/v1/listen',
  );
  assert.equal(DEEPGRAM_ASR_CONTRACT.model, 'nova-3');
  assert.equal(DEEPGRAM_ASR_CONTRACT.language, 'ru');
  assert.equal(DEEPGRAM_ASR_CONTRACT.multilingualLanguage, 'multi');
  assert.equal(DEEPGRAM_ASR_CONTRACT.request.contentType, 'audio/wav');
  assert.equal(DEEPGRAM_ASR_CONTRACT.request.smartFormat, true);
  assert.equal(DEEPGRAM_ASR_CONTRACT.request.utterances, true);
  assert.equal(DEEPGRAM_ASR_CONTRACT.request.utteranceSplitSeconds, 0.8);
  assert.equal(DEEPGRAM_ASR_CONTRACT.request.mipOptOut, true);
});

test('sanitized fixture validates Russian words and semantic utterances', () => {
  const inspection = inspectDeepgramResponse(loadResponse());
  assert.equal(inspection.state, 'complete');
  assert.deepEqual(inspection.issues, []);
  assert.equal(
    inspection.metadata.request_id,
    '00000000-0000-4000-8000-000000000001',
  );
  assert.equal(inspection.metadata.duration, 1.42);
  assert.equal(inspection.transcript, 'Добрый день. Это тест.');
  assert.equal(inspection.words.length, 4);
  assert.equal(inspection.utterances.length, 1);
  assert.deepEqual(inspection.words[0], {
    word: 'добрый',
    start: 0.1,
    end: 0.38,
    confidence: 0.971,
    punctuated_word: 'Добрый',
  });
  for (const word of inspection.words) {
    assert.ok(word.start >= 0);
    assert.ok(word.end >= word.start);
    assert.ok(word.confidence >= 0 && word.confidence <= 1);
  }
});

test('partial and empty cases stay distinct from malformed responses', () => {
  const partialValue = structuredClone(loadResponse());
  const partialResults = asObject(asObject(partialValue).results);
  delete partialResults.utterances;
  const partial = inspectDeepgramResponse(partialValue);
  assert.equal(partial.state, 'partial');
  assert.deepEqual(partial.issues, ['MISSING_UTTERANCES']);

  const emptyValue = structuredClone(loadResponse());
  const emptyAlternative = primaryAlternative(emptyValue);
  emptyAlternative.transcript = '';
  emptyAlternative.words = [];
  const emptyResults = asObject(asObject(emptyValue).results);
  emptyResults.utterances = [];
  const empty = inspectDeepgramResponse(emptyValue);
  assert.equal(empty.state, 'empty');
  assert.deepEqual(empty.issues, []);
  assert.equal(empty.transcript, '');
  assert.deepEqual(empty.words, []);

  const malformedValue = structuredClone(loadResponse());
  const malformedWord = primaryAlternative(malformedValue);
  assert.ok(Array.isArray(malformedWord.words));
  const firstWord = asObject(malformedWord.words[0]);
  firstWord.confidence = 1.1;
  assert.throws(
    () => inspectDeepgramResponse(malformedValue),
    (error: unknown) =>
      error instanceof DeepgramContractError &&
      error.code === 'INVALID_DEEPGRAM_RESPONSE' &&
      error.field === 'results.channels.0.alternatives.0.words.0.confidence',
  );
});

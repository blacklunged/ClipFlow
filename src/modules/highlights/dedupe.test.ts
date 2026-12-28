import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareCandidates,
  findCandidateMatch,
  normalizedText,
} from './dedupe.js';

const sentences = [
  { startMs: 10_000, endMs: 14_000, text: 'Сначала всё шло хорошо!' },
  { startMs: 14_000, endMs: 20_000, text: 'Потом случилась шутка.' },
];

test('normalizes Russian text before comparing original sentences', () => {
  assert.equal(
    normalizedText(sentences),
    'сначала все шло хорошо потом случилась шутка',
  );
});

test('shifted clip boundaries do not turn one punchline into two', () => {
  const original = {
    candidateId: 'first',
    punchlineStartMs: 14_000,
    lastSentenceEndMs: 20_000,
    sentences,
  };
  const shifted = {
    candidateId: 'second',
    punchlineStartMs: 14_300,
    lastSentenceEndMs: 20_200,
    sentences,
  };
  const match = compareCandidates(shifted, original);
  assert.equal(match?.kind, 'duplicate');
  assert.equal(match?.matchedCandidateId, 'first');
});

test('a nearly identical joke is a boundary match, while a separate punchline is unique', () => {
  const original = {
    candidateId: 'first',
    punchlineStartMs: 14_000,
    lastSentenceEndMs: 20_000,
    sentences,
  };
  const near = {
    candidateId: 'near',
    punchlineStartMs: 14_000,
    lastSentenceEndMs: 20_000,
    sentences: [
      { startMs: 10_000, endMs: 14_000, text: 'Сначала всё шло хорошо' },
      { startMs: 14_000, endMs: 20_000, text: 'Потом вышла шутка!' },
    ],
  };
  const distinct = {
    candidateId: 'distinct',
    punchlineStartMs: 40_000,
    lastSentenceEndMs: 45_000,
    sentences: [
      { startMs: 35_000, endMs: 45_000, text: 'Совершенно другой текст' },
    ],
  };
  assert.equal(compareCandidates(near, original)?.kind, 'boundary');
  assert.equal(findCandidateMatch(distinct, [original]), null);
});

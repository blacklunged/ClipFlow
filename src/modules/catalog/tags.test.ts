import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CatalogValidationError,
  dedupeTags,
  matchesTagFilter,
  mayTriggerExpensiveRun,
  normalizeTagNamespace,
  parseTag,
  tagIdentityKey,
} from './index.js';

const createdAt = '2026-12-29T10:00:00.000Z';

test('parseTag normalizes namespace case and value whitespace', () => {
  const tag = parseTag({
    namespace: '  Genre ',
    value: '  Stand   Up ',
    source: 'operator',
    createdBy: 'user-1',
    createdAt,
  });
  assert.equal(tag.namespace, 'genre');
  assert.equal(tag.value, 'Stand Up');
  assert.equal(tag.confidence, null);
});

test('parseTag rejects invalid namespace and control characters', () => {
  assert.throws(() => normalizeTagNamespace('-bad-'), CatalogValidationError);
  assert.throws(
    () => normalizeTagNamespace('has space'),
    CatalogValidationError,
  );
  assert.throws(
    () =>
      parseTag({
        namespace: 'genre',
        value: 'bad\u0000value',
        source: 'operator',
        createdBy: 'user-1',
        createdAt,
      }),
    CatalogValidationError,
  );
});

test('model source requires confidence and operator rejects it', () => {
  assert.throws(
    () =>
      parseTag({
        namespace: 'tone',
        value: 'funny',
        source: 'model',
        createdBy: 'model-1',
        createdAt,
      }),
    CatalogValidationError,
  );
  assert.throws(
    () =>
      parseTag({
        namespace: 'tone',
        value: 'funny',
        source: 'operator',
        createdBy: 'user-1',
        createdAt,
        confidence: 0.5,
      }),
    CatalogValidationError,
  );
  const suggested = parseTag({
    namespace: 'tone',
    value: 'funny',
    source: 'model',
    createdBy: 'model-1',
    createdAt,
    confidence: 0.9,
  });
  assert.equal(suggested.confidence, 0.9);
});

test('tagIdentityKey is case-insensitive for namespace', () => {
  const a = parseTag({
    namespace: 'GENRE',
    value: 'Drama',
    source: 'operator',
    createdBy: 'user-1',
    createdAt,
  });
  const b = parseTag({
    namespace: 'genre',
    value: 'Drama',
    source: 'import',
    createdBy: 'importer',
    createdAt,
  });
  assert.equal(tagIdentityKey(a), tagIdentityKey(b));
});

test('dedupeTags keeps one entry per identity and reports reuse', () => {
  const existing = [
    parseTag({
      namespace: 'genre',
      value: 'Drama',
      source: 'operator',
      createdBy: 'u',
      createdAt,
    }),
  ];
  const incoming = [
    parseTag({
      namespace: 'GENRE',
      value: 'Drama',
      source: 'import',
      createdBy: 'i',
      createdAt,
    }),
  ];
  const first = dedupeTags(existing, incoming);
  assert.equal(first.tags.length, 1);
  assert.equal(first.reused, true);
  const added = dedupeTags(existing, [
    parseTag({
      namespace: 'tone',
      value: 'funny',
      source: 'operator',
      createdBy: 'u',
      createdAt,
    }),
  ]);
  assert.equal(added.tags.length, 2);
  assert.equal(added.reused, false);
});

test('matchesTagFilter filters by namespace and optional value', () => {
  const tags = [
    parseTag({
      namespace: 'genre',
      value: 'Drama',
      source: 'operator',
      createdBy: 'u',
      createdAt,
    }),
  ];
  assert.equal(matchesTagFilter(tags, { namespace: 'genre' }), true);
  assert.equal(
    matchesTagFilter(tags, { namespace: 'genre', value: 'Drama' }),
    true,
  );
  assert.equal(
    matchesTagFilter(tags, { namespace: 'genre', value: 'drama' }),
    false,
  );
  assert.equal(
    matchesTagFilter(tags, { namespace: 'genre', value: 'comedy' }),
    false,
  );
  assert.equal(matchesTagFilter(tags, { namespace: 'tone' }), false);
});

test('automatic suggestions do not trigger expensive runs', () => {
  assert.equal(mayTriggerExpensiveRun({ source: 'model' }), false);
  assert.equal(mayTriggerExpensiveRun({ source: 'operator' }), true);
});

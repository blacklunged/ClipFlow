import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ManualResult, WorkView } from '../pipeline/work.js';
import { RevisionConflict } from '../pipeline/work.js';
import type { ArtifactWithLink } from '../sources/work-artifacts.js';
import { resolveCaptionStyle } from '../clips/captions/caption-fonts.js';
import { TranscriptionError } from './errors.js';
import { TranscriptionService } from './service.js';

const checksum = 'a'.repeat(64);
const source: ArtifactWithLink = {
  artifact: {
    id: 'video-1',
    storageKey: '/private/video.mp4',
    sizeBytes: 10,
    sha256: checksum,
    kind: 'video',
    mediaType: 'video/mp4',
  },
  link: {
    id: 'link-1',
    workId: 'work-1',
    artifactId: 'video-1',
    role: 'video',
    origin: 'upload',
    originRef: null,
    filename: 'video.mp4',
    actorId: 'operator-1',
    metadata: { probe: { durationMs: 180_000 } },
    createdAt: '2026-12-26T10:00:00.000Z',
  },
};

class MemoryWorks {
  private view: WorkView = {
    id: 'work-1',
    title: 'Subtitles',
    ownerId: 'operator-1',
    revision: 1,
    results: [],
  };

  async get(id: string, actorId: string): Promise<WorkView | null> {
    return id === 'work-1' && actorId === 'operator-1'
      ? structuredClone(this.view)
      : null;
  }

  async addManualResult(
    workId: string,
    actorId: string,
    expectedRevision: number,
    result: ManualResult,
  ): Promise<number> {
    const current = await this.get(workId, actorId);
    assert.ok(current);
    if (current.revision !== expectedRevision)
      throw new RevisionConflict(current.revision);
    this.view.results.push(structuredClone(result));
    this.view.revision += 1;
    return this.view.revision;
  }
}

test('imports a timed subtitle into an immutable work result', async () => {
  const works = new MemoryWorks();
  const service = new TranscriptionService(
    works,
    { list: async () => [source] },
    () => 'transcript-1',
  );
  const imported = await service.import('work-1', 'operator-1', {
    format: 'srt',
    content: '1\n00:02:00,000 --> 00:02:02,000\nПривет, мир!\n',
    timeBase: 'source',
    audioArtifactId: 'video-1',
  });
  assert.deepEqual(imported, {
    id: 'transcript-1',
    revision: 1,
    audioArtifactId: 'video-1',
    timeBase: 'source',
    segments: [{ startMs: 120_000, endMs: 122_000, text: 'Привет, мир!' }],
  });
  assert.deepEqual(await service.list('work-1', 'operator-1'), [imported]);
  const view = await works.get('work-1', 'operator-1');
  assert.equal(view?.results.length, 1);
  assert.deepEqual(view?.results[0]?.inputRefs, [
    {
      kind: 'artifact',
      id: 'video-1',
      checksum: { algorithm: 'sha256', hex: checksum },
    },
  ]);
  const exported = await service.export(
    'work-1',
    'operator-1',
    'transcript-1',
    'srt',
    { startMs: 121_000, endMs: 123_000 },
  );
  assert.equal(exported.revision, 1);
  assert.deepEqual(exported.cues, [
    { startMs: 0, endMs: 1_000, text: 'Привет, мир!' },
  ]);
  assert.match(exported.content, /00:00:00,000 --> 00:00:01,000/);
  const ass = await service.export(
    'work-1',
    'operator-1',
    'transcript-1',
    'ass',
  );
  assert.equal(ass.format, 'ass');
  assert.match(ass.content, /Style: Caption,DejaVu Sans/);
  assert.match(ass.content, /Dialogue: 0,0:02:00\.00,0:02:02\.00/);
  const split = [
    { startMs: 120_000, endMs: 121_000, text: 'Привет,' },
    { startMs: 121_000, endMs: 122_000, text: 'мир!' },
  ];
  const updated = await service.update('work-1', 'operator-1', 'transcript-1', {
    expectedRevision: 1,
    segments: split,
  });
  assert.equal(updated.revision, 2);
  assert.deepEqual(updated.segments, split);
  assert.deepEqual(
    (await service.get('work-1', 'operator-1', 'transcript-1', 1)).segments,
    [{ startMs: 120_000, endMs: 122_000, text: 'Привет, мир!' }],
  );
  await assert.rejects(
    service.update('work-1', 'operator-1', 'transcript-1', {
      expectedRevision: 1,
      segments: split,
    }),
    (error: unknown) =>
      error instanceof TranscriptionError &&
      error.code === 'TRANSCRIPT_REVISION_CONFLICT' &&
      error.details?.currentRevision === 2,
  );
  await assert.rejects(
    service.update('work-1', 'operator-1', 'transcript-1', {
      expectedRevision: 2,
      segments: [{ startMs: 179_000, endMs: 181_000, text: 'За границей' }],
    }),
    (error: unknown) =>
      error instanceof TranscriptionError &&
      error.code === 'INVALID_TIME_RANGE',
  );
  await assert.rejects(
    service.export('work-1', 'operator-1', 'transcript-1', 'vtt'),
    /INVALID_TRANSCRIPT_EXPORT/,
  );
  await assert.rejects(
    service.import('work-1', 'operator-1', {
      format: 'srt',
      content: '1\n00:00:00,000 --> 00:00:01,000\nТекст\n',
      timeBase: 'source',
      audioArtifactId: 'missing',
    }),
    /SOURCE_NOT_FOUND/,
  );
});

test('loads trusted caption words only for the exact unchanged source revision', async () => {
  const works = new MemoryWorks();
  const calls: number[] = [];
  const service = new TranscriptionService(
    works,
    { list: async () => [source] },
    () => 'transcript-run-1',
    {
      load: async (input) => {
        calls.push(input.revision);
        return [
          {
            cueIndex: 0,
            words: [{ startMs: 10_000, endMs: 10_400, text: 'Слово' }],
          },
        ];
      },
    },
  );
  const transcript = await service.import('work-1', 'operator-1', {
    format: 'srt',
    content: '1\n00:00:10,000 --> 00:00:11,000\nСлово\n',
    timeBase: 'source',
    audioArtifactId: 'video-1',
  });
  const original = await service.loadInsertCaptionSource(
    'work-1',
    'operator-1',
    transcript.id,
    1,
  );
  assert.deepEqual(original.transcript, transcript);
  assert.equal(original.trustedWords.length, 1);

  const edited = await service.update('work-1', 'operator-1', transcript.id, {
    expectedRevision: 1,
    segments: [{ startMs: 10_000, endMs: 10_900, text: 'Исправлено' }],
  });
  const changed = await service.loadInsertCaptionSource(
    'work-1',
    'operator-1',
    transcript.id,
    edited.revision,
  );
  assert.equal(changed.trustedWords.length, 0);
  assert.deepEqual(calls, [1]);
});

test('uses word timings only for the unchanged caption revision', async () => {
  const works = new MemoryWorks();
  const service = new TranscriptionService(
    works,
    { list: async () => [source] },
    () => 'transcript-run-2',
    {
      load: async () => [
        {
          cueIndex: 0,
          words: [
            { startMs: 10_000, endMs: 10_400, text: 'Привет,' },
            { startMs: 10_400, endMs: 10_900, text: 'мир!' },
          ],
        },
      ],
    },
  );
  const transcript = await service.import('work-1', 'operator-1', {
    format: 'srt',
    content: '1\n00:00:10,000 --> 00:00:11,000\nПривет, мир!\n',
    timeBase: 'source',
    audioArtifactId: 'video-1',
  });
  const style = resolveCaptionStyle({
    fontId: 'dejavu-sans',
    fontSize: 64,
    wordHighlight: true,
  });
  const original = await service.export(
    'work-1',
    'operator-1',
    transcript.id,
    'ass',
    { style },
  );
  assert.match(original.content, /\\c&H000000FF&/);

  await service.update('work-1', 'operator-1', transcript.id, {
    expectedRevision: 1,
    segments: [{ startMs: 10_000, endMs: 10_900, text: 'Привет, друг!' }],
  });
  const edited = await service.export(
    'work-1',
    'operator-1',
    transcript.id,
    'ass',
    { style },
  );
  assert.doesNotMatch(edited.content, /\\c&H000000FF&/);
});

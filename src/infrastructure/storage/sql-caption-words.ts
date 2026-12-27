import type { Sql } from 'postgres';
import {
  buildTranscriptCacheKey,
  type TranscriptCacheIdentity,
  type TranscriptTimeRange,
} from '../../modules/transcription/cache-coverage.js';
import type { CaptionWordsPort } from '../../modules/transcription/caption-words.js';
import { mergeClipyyyChunks } from '../../modules/transcription/clipyyy-normalization.js';
import type { TranscriptSegment } from '../../modules/transcription/importers.js';
import { SqlTranscriptCache } from './sql-transcript-cache.js';

interface RecognitionSnapshot {
  readonly identity: TranscriptCacheIdentity;
  readonly interval: TranscriptTimeRange;
}

interface RecognitionRunPayload {
  readonly kind: 'clipyyy-transcript-v1';
  readonly snapshot: RecognitionSnapshot;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseSnapshot(value: unknown): RecognitionRunPayload | undefined {
  if (!isRecord(value) || value.kind !== 'clipyyy-transcript-v1')
    return undefined;
  const snapshot = value.snapshot;
  if (!isRecord(snapshot)) return undefined;
  const identity = snapshot.identity;
  const interval = snapshot.interval;
  if (
    !isRecord(identity) ||
    typeof identity.sourceArtifactId !== 'string' ||
    !isRecord(interval) ||
    !Number.isSafeInteger(interval.startMs) ||
    !Number.isSafeInteger(interval.endMs) ||
    (interval.startMs as number) < 0 ||
    (interval.endMs as number) <= (interval.startMs as number)
  )
    return undefined;
  return {
    kind: 'clipyyy-transcript-v1',
    snapshot: {
      identity: identity as unknown as TranscriptCacheIdentity,
      interval: {
        startMs: interval.startMs as number,
        endMs: interval.endMs as number,
      },
    },
  };
}

function sameSegments(
  left: readonly TranscriptSegment[],
  right: readonly TranscriptSegment[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (cue, index) =>
        cue.startMs === right[index]?.startMs &&
        cue.endMs === right[index]?.endMs &&
        cue.text === right[index]?.text,
    )
  );
}

function groupWords(
  words: readonly TranscriptSegment[],
  cues: readonly TranscriptSegment[],
) {
  const grouped = cues.map((): TranscriptSegment[] => []);
  const invalidCueIndices = new Set<number>();
  for (const word of words) {
    const owners = cues
      .map((cue, cueIndex) => ({ cue, cueIndex }))
      .filter(
        ({ cue }) => cue.startMs <= word.startMs && word.endMs <= cue.endMs,
      );
    if (owners.length !== 1) {
      for (const { cueIndex } of cues
        .map((cue, cueIndex) => ({ cue, cueIndex }))
        .filter(
          ({ cue }) => cue.startMs < word.endMs && cue.endMs > word.startMs,
        ))
        invalidCueIndices.add(cueIndex);
      continue;
    }
    const cueIndex = owners[0]?.cueIndex;
    const cueWords = cueIndex === undefined ? undefined : grouped[cueIndex];
    const previous = cueWords?.at(-1);
    if (previous && word.startMs < previous.endMs) {
      invalidCueIndices.add(cueIndex);
      continue;
    }
    cueWords?.push({ ...word });
  }
  return grouped.flatMap((cueWords, cueIndex) =>
    cueWords.length > 0 && !invalidCueIndices.has(cueIndex)
      ? [{ cueIndex, words: cueWords }]
      : [],
  );
}

/** Loads word timings only from the exact successful A09 run named by the transcript revision. */
export class SqlCaptionWords implements CaptionWordsPort {
  private readonly cache: SqlTranscriptCache;

  constructor(private readonly db: Sql) {
    this.cache = new SqlTranscriptCache(db);
  }

  async load(input: {
    workId: string;
    actorId: string;
    transcriptId: string;
    revision: number;
    audioArtifactId: string;
    cues: readonly TranscriptSegment[];
  }) {
    if (input.revision !== 1 || !input.transcriptId.startsWith('transcript-'))
      return [];
    const runId = input.transcriptId.slice('transcript-'.length);
    if (!runId) return [];
    const runs = await this.db<
      {
        request_payload: unknown;
        status: string;
        accepted_result_ref: unknown;
      }[]
    >`
      SELECT r.request_payload, s.status, s.accepted_result_ref
      FROM pipeline_runs r
      JOIN pipeline_steps s ON s.run_id = r.id AND s.stage = 'transcribe'
      WHERE r.id = ${runId} AND r.work_id = ${input.workId}
        AND r.initiator_id = ${input.actorId} AND r.operation = 'transcribe'
      LIMIT 1`;
    const run = runs[0];
    if (run?.status !== 'succeeded' || !isRecord(run?.accepted_result_ref))
      return [];
    if (
      run.accepted_result_ref.id !== input.transcriptId ||
      run.accepted_result_ref.revision !== 1
    )
      return [];
    const parsed = parseSnapshot(run.request_payload);
    if (
      !parsed ||
      parsed.snapshot.identity.sourceArtifactId !== input.audioArtifactId
    )
      return [];

    let cacheKey: string;
    try {
      cacheKey = buildTranscriptCacheKey(parsed.snapshot.identity);
    } catch {
      return [];
    }
    const interval = parsed.snapshot.interval;
    const cached = await this.cache.list(input.workId, cacheKey, interval);
    const chunks = cached.map((entry) => entry.chunk);
    let merged: ReturnType<typeof mergeClipyyyChunks>;
    try {
      merged = mergeClipyyyChunks(chunks, interval);
    } catch {
      return [];
    }
    if (
      merged.resultState !== 'complete' ||
      merged.conflicts.length > 0 ||
      merged.words.some(
        (word) =>
          !chunks.some((chunk) =>
            chunk.words.some(
              (rawWord) =>
                rawWord.startMs === word.startMs &&
                rawWord.endMs === word.endMs &&
                rawWord.text === word.text,
            ),
          ),
      ) ||
      !sameSegments(input.cues, merged.segments)
    )
      return [];
    return groupWords(merged.words, input.cues) ?? [];
  }
}

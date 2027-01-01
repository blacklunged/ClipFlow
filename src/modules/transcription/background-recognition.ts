import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { Sql, TransactionSql } from 'postgres';
import type { PipelineRunService, PipelineRunView } from '../pipeline/run.js';
import {
  type PipelineStepStateService,
  PipelineStepTransitionError,
} from '../pipeline/step-state.js';
import type { WorkRepository } from '../pipeline/work.js';
import {
  PipelineExecutionError,
  type PipelineStepExecutionContext,
  type PipelineStepOutput,
} from '../pipeline/worker-runner.js';
import {
  AudioExtractionError,
  type AudioExtractionMedia,
  selectAudioTrack,
} from '../sources/audio-extraction.js';
import type { WorkArtifactRepository } from '../sources/work-artifacts.js';
import {
  buildTranscriptCacheKey,
  lookupTranscriptCoverage,
  type TranscriptTimeRange,
} from './cache-coverage.js';
import {
  CLIPYYY_NORMALIZATION_VERSION,
  mergeClipyyyChunks,
  type NormalizedClipyyyChunk,
  normalizeClipyyyChunk,
} from './clipyyy-normalization.js';
import {
  CLIPYYY_ASR_IDENTITY,
  ClipyyyAsrError,
  type ClipyyyAsrPort,
  type ClipyyyAsrResources,
} from './clipyyy-profile.js';
import {
  LOCAL_ASR_COST,
  type RecognitionOperationPayload,
  type RecognitionOperationsPort,
  type RecognitionScopeSnapshot,
} from './recognition-scope.js';
import { RecognitionError } from './recognition-types.js';

const OPERATION = 'transcribe';
const CHUNK_MS = 120_000;

interface CachedChunk {
  chunk: NormalizedClipyyyChunk;
  audioSha256: string;
}

interface RecognitionCache {
  list(
    workId: string,
    key: string,
    range: TranscriptTimeRange,
  ): Promise<CachedChunk[]>;
  insert(
    tx: TransactionSql,
    workId: string,
    key: string,
    entry: CachedChunk,
  ): Promise<void>;
}

interface RecognitionOutput {
  resultState: NonNullable<RecognitionOperationPayload['resultState']>;
  conflictCount: number;
  resources: NonNullable<RecognitionOperationPayload['resources']>;
}

function findCoverage(
  snapshot: RecognitionScopeSnapshot,
  chunks: CachedChunk[],
) {
  const { identity, interval } = snapshot;
  const cacheKey = buildTranscriptCacheKey(identity);
  const lookup = lookupTranscriptCoverage({
    identity,
    intervals: [interval],
    records: chunks.map(({ chunk }) => ({
      id: `${cacheKey}:${chunk.coverage.startMs}:${chunk.coverage.endMs}`,
      cacheKey,
      coverage: [chunk.coverage],
      resultState: chunk.words.length === 0 ? 'empty' : 'complete',
    })),
  });
  const { matchingRecords, ...coverage } = lookup;
  return {
    ...coverage,
    cacheHit: coverage.missingIntervals.length === 0,
    matchingRecordIds: matchingRecords.map(({ id }) => id),
  };
}

function operationView(run: PipelineRunView): RecognitionOperationPayload {
  const step = run.steps[0];
  const output = step.latestAttempt?.progress.recognition as
    | RecognitionOutput
    | undefined;
  const ref = step.acceptedResultRef;
  return {
    id: run.id,
    status: run.status,
    resultRef: ref ? { transcriptId: ref.id, revision: ref.revision } : null,
    error: step.latestAttempt?.failureCode
      ? { code: step.latestAttempt.failureCode }
      : null,
    resultState: output?.resultState ?? null,
    conflictCount: output?.conflictCount ?? 0,
    resources: output?.resources ?? null,
    directCost: LOCAL_ASR_COST,
    amortizedCost: 'unknown',
    manualImportAvailable: true,
  };
}

export class BackgroundRecognitionService implements RecognitionOperationsPort {
  constructor(
    private readonly runs: PipelineRunService,
    private readonly steps: PipelineStepStateService,
    private readonly cache: RecognitionCache,
    private readonly media: Pick<ClipyyyAsrPort, 'unavailableReason'>,
  ) {}

  unavailableReason() {
    return this.media.unavailableReason();
  }

  async coverage(workId: string, snapshot: RecognitionScopeSnapshot) {
    return findCoverage(
      snapshot,
      await this.cache.list(
        workId,
        buildTranscriptCacheKey(snapshot.identity),
        snapshot.interval,
      ),
    );
  }

  async enqueue(
    workId: string,
    actorId: string,
    key: string,
    snapshot: RecognitionScopeSnapshot,
  ) {
    if (!key.trim() || key.length > 128 || !/^[!-~]+$/.test(key))
      throw new RecognitionError(
        'INVALID_RECOGNITION_REQUEST',
        'idempotencyKey',
      );
    const created = await this.runs.create({
      workId,
      initiatorId: actorId,
      operation: OPERATION,
      stage: OPERATION,
      requestKey: key,
      requestFingerprint: createHash('sha256')
        .update(JSON.stringify(snapshot))
        .digest('hex'),
      requestPayload: { kind: 'clipyyy-transcript-v1', snapshot },
      inputRefs: [{ id: snapshot.identity.sourceArtifactId, revision: 1 }],
    });
    return { created: created.created, operation: operationView(created.run) };
  }

  async get(workId: string, actorId: string, operationId: string) {
    return operationView(await this.scopedRun(workId, actorId, operationId));
  }

  async cancel(workId: string, actorId: string, operationId: string) {
    const run = await this.scopedRun(workId, actorId, operationId);
    if (['succeeded', 'failed', 'skipped', 'cancelled'].includes(run.status))
      return operationView(run);
    try {
      await this.steps.cancel(run.steps[0].id);
    } catch (error) {
      if (
        !(error instanceof PipelineStepTransitionError) ||
        error.code !== 'INVALID_TRANSITION'
      )
        throw error;
    }
    return this.get(workId, actorId, operationId);
  }

  private async scopedRun(
    workId: string,
    actorId: string,
    operationId: string,
  ) {
    const run = await this.runs.get(operationId, actorId);
    if (
      run?.workId !== workId ||
      run.operation !== OPERATION ||
      run.steps.length !== 1
    )
      throw new RecognitionError('RECOGNITION_OPERATION_NOT_FOUND');
    return run;
  }
}

async function hashAudio(path: string, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path, { signal }))
    hash.update(bytes);
  return hash.digest('hex');
}

export class BackgroundRecognitionHandler {
  constructor(
    private readonly db: Sql,
    private readonly links: Pick<WorkArtifactRepository, 'list'>,
    private readonly works: Pick<WorkRepository, 'appendAutomaticResult'>,
    private readonly extraction: AudioExtractionMedia,
    private readonly media: ClipyyyAsrPort,
    private readonly cache: RecognitionCache,
  ) {}

  async execute(
    context: PipelineStepExecutionContext,
  ): Promise<PipelineStepOutput> {
    try {
      return await this.recognize(context);
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (error instanceof PipelineExecutionError) throw error;
      if (
        error instanceof ClipyyyAsrError ||
        error instanceof AudioExtractionError
      ) {
        const code =
          error instanceof AudioExtractionError
            ? `ASR_AUDIO_${error.code}`
            : error.code;
        throw new PipelineExecutionError({ category: 'permanent', code });
      }
      throw error;
    }
  }

  private async recognize({
    stepId,
    attemptId,
    signal,
  }: PipelineStepExecutionContext): Promise<PipelineStepOutput> {
    const [run] = await this.db<
      {
        id: string;
        work_id: string;
        initiator_id: string;
        request_fingerprint: string;
        request_payload: { kind?: string; snapshot?: RecognitionScopeSnapshot };
      }[]
    >`
      SELECT r.id, r.work_id, r.initiator_id, r.request_fingerprint, r.request_payload
      FROM pipeline_runs r JOIN pipeline_steps s ON s.run_id = r.id
      WHERE s.id = ${stepId} AND r.operation = ${OPERATION}`;
    const snapshot = run?.request_payload?.snapshot;
    if (run?.request_payload?.kind !== 'clipyyy-transcript-v1' || !snapshot)
      throw new ClipyyyAsrError('ASR_INVALID_JOB');
    const { work_id: workId, initiator_id: actorId } = run;
    const { identity, interval } = snapshot;
    const source = (await this.links.list(workId, actorId)).find(
      ({ link, artifact }) =>
        artifact.id === identity.sourceArtifactId &&
        artifact.sha256 === identity.sourceSha256 &&
        (link.role === 'audio' || link.role === 'video'),
    );
    if (!source) throw new ClipyyyAsrError('ASR_SOURCE_UNAVAILABLE');

    const cacheKey = buildTranscriptCacheKey(identity);
    const cached = await this.cache.list(workId, cacheKey, interval);
    const { missingIntervals } = findCoverage(snapshot, cached);
    const remainingAudioMs = missingIntervals.reduce(
      (total, { startMs, endMs }) => total + endMs - startMs,
      0,
    );
    if (remainingAudioMs > 0) {
      await this.db`
        UPDATE pipeline_attempts
        SET progress = progress || jsonb_build_object(
          'recognitionTiming', jsonb_build_object(
            'remainingAudioMs', ${remainingAudioMs}::bigint,
            'processedAudioMs', 0,
            'elapsedMs', 0
          ))
        WHERE id = ${attemptId} AND status = 'running'`;
    }
    const fresh: CachedChunk[] = [];
    const resources: ClipyyyAsrResources = {
      wallMs: 0,
      cpuMs: 0,
      peakRssBytes: 0,
      diskBytes: 0,
    };
    if (missingIntervals.length > 0) {
      const installedProfile = buildTranscriptCacheKey({
        ...identity,
        asr: CLIPYYY_ASR_IDENTITY,
        normalizationVersion: CLIPYYY_NORMALIZATION_VERSION,
      });
      if (installedProfile !== cacheKey)
        throw new ClipyyyAsrError('ASR_PROFILE_CHANGED');
      const unavailable = await this.media.unavailableReason();
      if (unavailable) throw new ClipyyyAsrError(unavailable);
      const inspection = await this.extraction.inspectSource(
        source.artifact.storageKey,
        signal,
      );
      const track = selectAudioTrack(inspection.tracks, {
        streamIndex: identity.streamIndex,
      });
      if (track.trackIndex !== identity.trackIndex)
        throw new ClipyyyAsrError('ASR_SOURCE_TRACK_CHANGED');
      if (interval.endMs > inspection.durationMs)
        throw new ClipyyyAsrError('ASR_SOURCE_DURATION_CHANGED');
      const chunks: TranscriptTimeRange[] = [];
      for (const range of missingIntervals) {
        for (
          let startMs = range.startMs;
          startMs < range.endMs;
          startMs += CHUNK_MS
        )
          chunks.push({
            startMs,
            endMs: Math.min(startMs + CHUNK_MS, range.endMs),
          });
      }
      for (let index = 0; index < chunks.length; ) {
        signal.throwIfAborted();
        const batch = await this.media.withChunkWorkers(
          chunks.length - index,
          signal,
          (workers, threads) =>
            Promise.allSettled(
              chunks.slice(index, index + workers).map(async (coverage) => {
                const audio = await this.extraction.extract({
                  sourcePath: source.artifact.storageKey,
                  sourceStartTimeMs: inspection.startTimeMs,
                  streamIndex: track.streamIndex,
                  ...coverage,
                  signal,
                });
                try {
                  const audioSha256 = await hashAudio(audio.filePath, signal);
                  const bytes = (await stat(audio.filePath)).size;
                  const result = await this.media.transcribe(
                    audio.filePath,
                    signal,
                    threads,
                  );
                  let chunk: NormalizedClipyyyChunk;
                  try {
                    chunk = normalizeClipyyyChunk(result.response, coverage);
                  } catch {
                    throw new ClipyyyAsrError('ASR_INVALID_RESPONSE');
                  }
                  const entry = { chunk, audioSha256 };
                  signal.throwIfAborted();
                  await this.db.begin(async (tx) => {
                    await this.cache.insert(tx, workId, cacheKey, entry);
                    await tx`
                        UPDATE pipeline_attempts
                        SET progress = jsonb_set(progress, '{recognitionTiming}',
                          (progress->'recognitionTiming') || jsonb_build_object(
                            'processedAudioMs',
                            (progress->'recognitionTiming'->>'processedAudioMs')::bigint
                              + ${coverage.endMs - coverage.startMs}::bigint,
                            'elapsedMs',
                            (extract(epoch from clock_timestamp() - created_at) * 1000)::bigint
                          ))
                        WHERE id = ${attemptId} AND status = 'running'`;
                  });
                  return {
                    entry,
                    ...result.resources,
                    diskBytes: result.resources.diskBytes + bytes,
                  };
                } finally {
                  await audio.cleanup();
                }
              }),
            ),
        );
        let batchWallMs = 0;
        let batchRssBytes = 0;
        let batchDiskBytes = 0;
        for (const result of batch) {
          if (result.status === 'rejected') throw result.reason;
          const value = result.value;
          fresh.push(value.entry);
          batchWallMs = Math.max(batchWallMs, value.wallMs);
          batchRssBytes += value.peakRssBytes;
          batchDiskBytes += value.diskBytes;
          resources.cpuMs += value.cpuMs;
        }
        resources.wallMs += batchWallMs;
        resources.peakRssBytes = Math.max(
          resources.peakRssBytes,
          batchRssBytes,
        );
        resources.diskBytes = Math.max(resources.diskBytes, batchDiskBytes);
        index += batch.length;
      }
    }
    signal.throwIfAborted();
    const merged = mergeClipyyyChunks(
      [...cached, ...fresh].map(({ chunk }) => chunk),
      interval,
    );
    const previous =
      fresh.length === 0
        ? (
            await this.db<{ ref: { id: string; revision: number } }[]>`
        SELECT s.accepted_result_ref AS ref
        FROM pipeline_runs r
        JOIN pipeline_steps s ON s.run_id = r.id
        WHERE r.work_id = ${workId} AND r.initiator_id = ${actorId}
          AND r.operation = ${OPERATION} AND r.request_fingerprint = ${run.request_fingerprint}
          AND s.status = 'succeeded'
          AND EXISTS (
            SELECT 1 FROM pipeline_attempts a
            WHERE a.step_id = s.id AND a.status = 'succeeded'
              AND a.progress->'recognition'->>'resultState' = ${merged.resultState}
          )
        ORDER BY r.created_at, r.id LIMIT 1`
          )[0]?.ref
        : undefined;
    const id = `transcript-${run.id}`;
    return {
      resultRef: previous ?? { id, revision: 1 },
      persist: async (tx) => {
        signal.throwIfAborted();
        if (!previous)
          await this.works.appendAutomaticResult(tx, workId, actorId, {
            id,
            revision: 1,
            kind: 'transcript',
            schemaVersion: 1,
            actorId,
            validationStatus: 'accepted',
            inputRefs: [
              {
                kind: 'artifact',
                id: source.artifact.id,
                checksum: { algorithm: 'sha256', hex: source.artifact.sha256 },
              },
            ],
            payload: {
              id,
              revision: 1,
              schemaVersion: 1,
              kind: 'transcript',
              audioArtifactId: source.artifact.id,
              timeBase: 'source',
              segments: merged.segments,
            },
          });
        const [{ count }] = await tx<{ count: number }[]>`
          SELECT count(*)::int AS count FROM pipeline_attempts
          WHERE step_id = ${stepId} AND failure_code IS NOT NULL`;
        const output: RecognitionOutput = {
          resultState: merged.resultState,
          conflictCount: merged.conflicts.length,
          resources: { ...resources, errorCount: count },
        };
        await tx`
          UPDATE pipeline_attempts SET progress = progress || ${tx.json({ recognition: output })}
          WHERE id = ${attemptId}`;
      },
    };
  }
}

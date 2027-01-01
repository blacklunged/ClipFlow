import { randomUUID } from 'node:crypto';
import { type ContractError, parseTranscript } from '../../contracts/index.js';
import {
  CaptionLayoutError,
  generateAss,
  hasUntimedCaptionCues,
  prepareCaptionCues,
} from '../clips/captions/ass.js';
import {
  type CaptionStyleSettings,
  type ResolvedCaptionStyle,
  resolveCaptionStyle,
} from '../clips/captions/caption-fonts.js';
import {
  type CaptionRange,
  formatSrt,
  projectCaptionRange,
  projectCaptionRangeWithWords,
} from '../clips/captions/projection.js';
import { scalePlaybackTimeMs } from '../clips/composition/playback.js';
import type {
  ManualResult,
  WorkRepository,
  WorkView,
} from '../pipeline/work.js';
import { RevisionConflict } from '../pipeline/work.js';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from '../sources/work-artifacts.js';
import type {
  CaptionWordsPort,
  TrustedCaptionCueWords,
  TrustedCaptionWord,
} from './caption-words.js';
import { TranscriptionError } from './errors.js';
import {
  parseTranscriptImport,
  type TranscriptImportFormat,
  type TranscriptSegment,
  type TranscriptTimeBase,
  validateTranscriptSegments,
} from './importers.js';

export interface TranscriptView {
  id: string;
  revision: number;
  audioArtifactId: string;
  timeBase: 'source';
  segments: TranscriptSegment[];
}

export interface ImportTranscriptInput {
  format: TranscriptImportFormat;
  content: string;
  timeBase: TranscriptTimeBase;
  fragmentStartMs?: number;
  audioArtifactId: string;
}

export interface TranscriptExportOptions {
  revision?: number;
  startMs?: number;
  endMs?: number;
  style?: Partial<CaptionStyleSettings>;
  playbackSpeed?: number;
}

export interface TranscriptExport {
  format: 'srt' | 'ass';
  revision: number;
  content: string;
  cues: TranscriptSegment[];
  style?: ResolvedCaptionStyle;
  untimedCues?: boolean;
  cueWords?: readonly (readonly TrustedCaptionWord[] | undefined)[];
}

function parseStoredTranscript(result: ManualResult): TranscriptView {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseTranscript(result.payload);
  } catch (error) {
    throw new TranscriptionError(
      'INVALID_TRANSCRIPT',
      'stored',
      { resultId: result.id, revision: result.revision },
      { cause: error as ContractError },
    );
  }
  return {
    id: parsed.id as string,
    revision: parsed.revision as number,
    audioArtifactId: parsed.audioArtifactId as string,
    timeBase: parsed.timeBase as 'source',
    segments: parsed.segments as TranscriptSegment[],
  };
}

function latestTranscripts(work: WorkView): TranscriptView[] {
  const latest = new Map<string, TranscriptView>();
  for (const result of work.results) {
    if (result.kind !== 'transcript') continue;
    const transcript = parseStoredTranscript(result);
    const previous = latest.get(transcript.id);
    if (!previous || previous.revision < transcript.revision)
      latest.set(transcript.id, transcript);
  }
  return [...latest.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
}

function inputRef(file: ArtifactWithLink) {
  return {
    kind: 'artifact',
    id: file.artifact.id,
    checksum: { algorithm: 'sha256', hex: file.artifact.sha256 },
  };
}

function sourceDurationMs(file: ArtifactWithLink): number | null {
  const probe = file.link.metadata.probe;
  if (!probe || typeof probe !== 'object' || Array.isArray(probe)) return null;
  const durationMs = (probe as Record<string, unknown>).durationMs;
  return Number.isSafeInteger(durationMs) && (durationMs as number) > 0
    ? (durationMs as number)
    : null;
}

export class TranscriptionService {
  constructor(
    private readonly works: Pick<WorkRepository, 'get' | 'addManualResult'>,
    private readonly links: Pick<WorkArtifactRepository, 'list'>,
    private readonly newId: () => string = () => `transcript-${randomUUID()}`,
    private readonly captionWords?: CaptionWordsPort,
  ) {}

  async loadInsertCaptionSource(
    workId: string,
    actorId: string,
    transcriptId: string,
    revision: number,
  ): Promise<{
    transcript: TranscriptView;
    trustedWords: readonly TrustedCaptionCueWords[];
  }> {
    const transcript = await this.get(workId, actorId, transcriptId, revision);
    if (
      !this.captionWords ||
      transcript.revision !== 1 ||
      !transcript.id.startsWith('transcript-')
    )
      return { transcript, trustedWords: [] };
    const trustedWords = await this.captionWords.load({
      workId,
      actorId,
      transcriptId: transcript.id,
      revision: transcript.revision,
      audioArtifactId: transcript.audioArtifactId,
      cues: transcript.segments,
    });
    return { transcript, trustedWords };
  }

  async list(workId: string, actorId: string): Promise<TranscriptView[]> {
    const work = await this.works.get(workId, actorId);
    if (!work) throw new TranscriptionError('WORK_NOT_FOUND');
    return latestTranscripts(work);
  }

  async get(
    workId: string,
    actorId: string,
    transcriptId: string,
    revision?: number,
  ): Promise<TranscriptView> {
    const work = await this.works.get(workId, actorId);
    if (!work) throw new TranscriptionError('WORK_NOT_FOUND');
    const matches = work.results
      .filter(
        (result) => result.kind === 'transcript' && result.id === transcriptId,
      )
      .map(parseStoredTranscript)
      .filter((item) => revision === undefined || item.revision === revision)
      .sort((left, right) => right.revision - left.revision);
    if (!matches[0]) throw new TranscriptionError('TRANSCRIPT_NOT_FOUND');
    return matches[0];
  }

  async hasUntimedWords(
    workId: string,
    actorId: string,
    transcriptId: string,
    revision: number,
    range: CaptionRange,
  ): Promise<boolean> {
    const { transcript, trustedWords } = await this.loadInsertCaptionSource(
      workId,
      actorId,
      transcriptId,
      revision,
    );
    const { cues, cueWords } = projectCaptionRangeWithWords(
      transcript.segments,
      range,
      trustedWords,
      true,
    );
    return hasUntimedCaptionCues(cues, cueWords);
  }

  async export(
    workId: string,
    actorId: string,
    transcriptId: string,
    format: string,
    options: TranscriptExportOptions = {},
  ): Promise<TranscriptExport> {
    if (format !== 'srt' && format !== 'ass')
      throw new TranscriptionError('INVALID_TRANSCRIPT_EXPORT', 'format');
    if (
      options.revision !== undefined &&
      (!Number.isSafeInteger(options.revision) || options.revision < 1)
    )
      throw new TranscriptionError('INVALID_TRANSCRIPT_EXPORT', 'revision');
    const hasStart = options.startMs !== undefined;
    const hasEnd = options.endMs !== undefined;
    if (hasStart !== hasEnd)
      throw new TranscriptionError(
        'INVALID_TRANSCRIPT_EXPORT',
        hasStart ? 'endMs' : 'startMs',
      );
    const transcript = await this.get(
      workId,
      actorId,
      transcriptId,
      options.revision,
    );
    let cues = transcript.segments;
    let cueWords: Array<readonly TrustedCaptionWord[] | undefined> = [];
    const style =
      format === 'ass' ? resolveCaptionStyle(options.style) : undefined;
    if (hasStart && hasEnd) {
      const range: CaptionRange = {
        startMs: options.startMs as number,
        endMs: options.endMs as number,
      };
      try {
        if (style?.wordHighlight || style?.splitLongCues || style?.singleWord) {
          const source = await this.loadInsertCaptionSource(
            workId,
            actorId,
            transcriptId,
            transcript.revision,
          );
          const projected = projectCaptionRangeWithWords(
            transcript.segments,
            range,
            source.trustedWords,
            style.singleWord,
          );
          cues = projected.cues;
          cueWords = projected.cueWords;
        } else {
          cues = projectCaptionRange(transcript.segments, range);
        }
      } catch (error) {
        throw new TranscriptionError('INVALID_TIME_RANGE', 'range', undefined, {
          cause: error,
        });
      }
    } else if (
      style?.wordHighlight ||
      style?.splitLongCues ||
      style?.singleWord
    ) {
      const source = await this.loadInsertCaptionSource(
        workId,
        actorId,
        transcriptId,
        transcript.revision,
      );
      cueWords = transcript.segments.map(
        (_, cueIndex) =>
          source.trustedWords.find((entry) => entry.cueIndex === cueIndex)
            ?.words,
      );
    }
    const speed = options.playbackSpeed ?? 1;
    if (format === 'ass' && speed !== 1) {
      function retime(cue: TranscriptSegment): TranscriptSegment {
        return {
          ...cue,
          startMs: scalePlaybackTimeMs(cue.startMs, speed),
          endMs: scalePlaybackTimeMs(cue.endMs, speed),
        };
      }
      cues = cues.map(retime);
      cueWords = cueWords.map((words) => words?.map(retime));
    }
    const untimedCues =
      style?.singleWord && hasUntimedCaptionCues(cues, cueWords);
    let content: string;
    if (format === 'srt') content = formatSrt(cues);
    else {
      try {
        if (style?.splitLongCues) {
          const prepared = prepareCaptionCues(cues, cueWords, style);
          cues = prepared.segments;
          cueWords = prepared.words;
        }
        content = generateAss(cues, style, cueWords);
      } catch (error) {
        if (error instanceof CaptionLayoutError)
          throw new TranscriptionError(
            'CAPTION_TOO_WIDE',
            'segments',
            { segmentIndex: error.segmentIndex },
            { cause: error },
          );
        throw error;
      }
    }
    return {
      format,
      revision: transcript.revision,
      content,
      cues,
      ...(style ? { style } : {}),
      ...(untimedCues ? { untimedCues } : {}),
      ...(style?.singleWord ? { cueWords } : {}),
    };
  }

  async import(
    workId: string,
    actorId: string,
    value: unknown,
  ): Promise<TranscriptView> {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      throw new TranscriptionError('INVALID_IMPORT_REQUEST');
    const input = value as Partial<ImportTranscriptInput> &
      Record<string, unknown>;
    const allowed = [
      'format',
      'content',
      'timeBase',
      'fragmentStartMs',
      'audioArtifactId',
    ];
    if (
      Object.keys(input).some((key) => !allowed.includes(key)) ||
      !['srt', 'vtt', 'json'].includes(input.format ?? '') ||
      typeof input.content !== 'string' ||
      (input.timeBase !== 'source' && input.timeBase !== 'fragment') ||
      typeof input.audioArtifactId !== 'string' ||
      !input.audioArtifactId.trim()
    )
      throw new TranscriptionError('INVALID_IMPORT_REQUEST');
    const work = await this.works.get(workId, actorId);
    if (!work) throw new TranscriptionError('WORK_NOT_FOUND');
    const files = await this.links.list(workId, actorId);
    const source = files.find(
      (item) =>
        item.artifact.id === input.audioArtifactId &&
        (item.link.role === 'video' || item.link.role === 'audio'),
    );
    if (!source) throw new TranscriptionError('SOURCE_NOT_FOUND');

    const segments = parseTranscriptImport(
      input.format as TranscriptImportFormat,
      input.content as string,
      {
        timeBase: input.timeBase as TranscriptTimeBase,
        ...(input.fragmentStartMs === undefined
          ? {}
          : { fragmentStartMs: input.fragmentStartMs as number }),
      },
    );
    const id = this.newId();
    const result: ManualResult = {
      id,
      revision: 1,
      kind: 'transcript',
      schemaVersion: 1,
      actorId,
      inputRefs: [inputRef(source)],
      validationStatus: 'accepted',
      payload: {
        schemaVersion: 1,
        kind: 'transcript',
        id,
        revision: 1,
        audioArtifactId: source.artifact.id,
        timeBase: 'source',
        segments,
      },
    };
    await this.append(workId, actorId, result);
    return {
      id,
      revision: 1,
      audioArtifactId: source.artifact.id,
      timeBase: 'source',
      segments,
    };
  }

  async update(
    workId: string,
    actorId: string,
    transcriptId: string,
    value: unknown,
  ): Promise<TranscriptView> {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      throw new TranscriptionError('INVALID_TRANSCRIPT_UPDATE');
    const input = value as Record<string, unknown>;
    if (
      Object.keys(input).some(
        (key) => !['expectedRevision', 'segments'].includes(key),
      ) ||
      typeof input.expectedRevision !== 'number' ||
      !Number.isSafeInteger(input.expectedRevision) ||
      input.expectedRevision < 1 ||
      !Array.isArray(input.segments)
    )
      throw new TranscriptionError('INVALID_TRANSCRIPT_UPDATE');
    const expectedRevision = input.expectedRevision;
    const segments = validateTranscriptSegments(input.segments);
    const files = await this.links.list(workId, actorId);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const work = await this.works.get(workId, actorId);
      if (!work) throw new TranscriptionError('WORK_NOT_FOUND');
      const current = await this.get(workId, actorId, transcriptId);
      if (current.revision !== expectedRevision)
        throw new TranscriptionError(
          'TRANSCRIPT_REVISION_CONFLICT',
          'expectedRevision',
          { currentRevision: current.revision, current },
        );
      const source = files.find(
        (item) => item.artifact.id === current.audioArtifactId,
      );
      if (!source) throw new TranscriptionError('SOURCE_NOT_FOUND');
      const durationMs = sourceDurationMs(source);
      const lastSegment = segments[segments.length - 1];
      if (
        durationMs !== null &&
        lastSegment !== undefined &&
        lastSegment.endMs > durationMs
      )
        throw new TranscriptionError(
          'INVALID_TIME_RANGE',
          `segments.${segments.length - 1}.endMs`,
          { sourceDurationMs: durationMs },
        );
      const revision = current.revision + 1;
      const result: ManualResult = {
        id: transcriptId,
        revision,
        kind: 'transcript',
        schemaVersion: 1,
        actorId,
        inputRefs: [inputRef(source)],
        validationStatus: 'accepted',
        payload: {
          schemaVersion: 1,
          kind: 'transcript',
          id: transcriptId,
          revision,
          audioArtifactId: current.audioArtifactId,
          timeBase: 'source',
          segments,
        },
      };
      try {
        await this.works.addManualResult(
          workId,
          actorId,
          work.revision,
          result,
        );
        return {
          id: transcriptId,
          revision,
          audioArtifactId: current.audioArtifactId,
          timeBase: 'source',
          segments,
        };
      } catch (error) {
        if (error instanceof RevisionConflict && attempt < 2) continue;
        throw new TranscriptionError(
          'TRANSCRIPT_REVISION_CONFLICT',
          'expectedRevision',
          { currentRevision: current.revision, current },
          { cause: error },
        );
      }
    }
    throw new TranscriptionError('TRANSCRIPT_REVISION_CONFLICT');
  }

  private async append(
    workId: string,
    actorId: string,
    result: ManualResult,
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const work = await this.works.get(workId, actorId);
      if (!work) throw new TranscriptionError('WORK_NOT_FOUND');
      try {
        await this.works.addManualResult(
          workId,
          actorId,
          work.revision,
          result,
        );
        return;
      } catch (error) {
        if (error instanceof RevisionConflict && attempt < 2) continue;
        throw new TranscriptionError(
          'TRANSCRIPT_REVISION_CONFLICT',
          undefined,
          { currentRevision: work.revision },
          { cause: error },
        );
      }
    }
  }
}

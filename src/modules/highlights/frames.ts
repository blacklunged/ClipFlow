import type {
  HighlightSourceCatalog,
  HighlightSourceInfo,
  HighlightWorkAccess,
} from './repository.js';

export type HighlightFrameDirection = 'previous' | 'next';

export class HighlightFrameError extends Error {
  constructor(
    readonly code:
      | 'WORK_NOT_FOUND'
      | 'SOURCE_NOT_FOUND'
      | 'INVALID_FRAME_REQUEST'
      | 'FRAME_NOT_FOUND'
      | 'FRAME_EXTRACTION_FAILED',
    readonly field?: string,
  ) {
    super(code);
  }
}

export type ExtractedHighlightFrame = Readonly<{
  sourceArtifactId: string;
  timestampMs: number;
  frameIndex: number;
  totalFrames: number;
  mediaType: 'image/jpeg';
  bytes: Buffer;
  cached: boolean;
}>;

export interface HighlightFrameExtractor {
  extract(
    source: HighlightSourceInfo,
    positionMs: number,
    direction: HighlightFrameDirection,
    signal?: AbortSignal,
    context?: HighlightFrameContext,
  ): Promise<ExtractedHighlightFrame>;
}

export interface HighlightFrameContext {
  readonly workId: string;
  readonly actorId: string;
}

export function selectFrameIndex(
  timestampsMs: readonly number[],
  positionMs: number,
  direction: HighlightFrameDirection,
): number | null {
  if (timestampsMs.length === 0) return null;
  let low = 0;
  let high = timestampsMs.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((timestampsMs[middle] as number) < positionMs) low = middle + 1;
    else high = middle;
  }
  if (direction === 'previous') {
    if (low < timestampsMs.length && timestampsMs[low] === positionMs)
      return low > 0 ? low - 1 : null;
    return low > 0 ? low - 1 : null;
  }
  if (low < timestampsMs.length && timestampsMs[low] === positionMs)
    return low + 1 < timestampsMs.length ? low + 1 : null;
  return low < timestampsMs.length ? low : null;
}

export class HighlightFrameService {
  constructor(
    private readonly extractor: HighlightFrameExtractor,
    private readonly works: HighlightWorkAccess,
    private readonly sources: HighlightSourceCatalog,
  ) {}

  async frame(
    workId: string,
    actorId: string,
    sourceArtifactId: string,
    positionMs: number,
    direction: HighlightFrameDirection,
    signal?: AbortSignal,
  ): Promise<ExtractedHighlightFrame> {
    if (!(await this.works.hasWork(workId, actorId)))
      throw new HighlightFrameError('WORK_NOT_FOUND');
    if (
      typeof sourceArtifactId !== 'string' ||
      sourceArtifactId.trim().length === 0
    )
      throw new HighlightFrameError(
        'INVALID_FRAME_REQUEST',
        'sourceArtifactId',
      );
    if (!Number.isSafeInteger(positionMs) || positionMs < 0)
      throw new HighlightFrameError('INVALID_FRAME_REQUEST', 'positionMs');
    if (direction !== 'previous' && direction !== 'next')
      throw new HighlightFrameError('INVALID_FRAME_REQUEST', 'direction');
    const source = await this.sources.findVideo(
      workId,
      sourceArtifactId,
      actorId,
    );
    if (!source) throw new HighlightFrameError('SOURCE_NOT_FOUND');
    if (source.durationMs !== null && positionMs > source.durationMs)
      throw new HighlightFrameError('INVALID_FRAME_REQUEST', 'positionMs');
    return this.extractor.extract(source, positionMs, direction, signal, {
      workId,
      actorId,
    });
  }
}

import type { PreviewKind } from '../../../contracts/preview.js';

export type PreviewErrorCode =
  | 'WORK_NOT_FOUND'
  | 'SOURCE_NOT_FOUND'
  | 'INVALID_PREVIEW_REQUEST'
  | 'FRAME_NOT_FOUND'
  | 'FRAME_INDEX_LIMIT_EXCEEDED'
  | 'FRAME_EXTRACTION_FAILED'
  | 'WINDOW_OUT_OF_RANGE'
  | 'WINDOW_TOO_SHORT'
  | 'WINDOW_LIMIT_EXCEEDED'
  | 'SOURCE_DURATION_UNAVAILABLE'
  | 'PREVIEW_NOT_FOUND'
  | 'PREVIEW_STORAGE_ERROR'
  | 'PREVIEW_GENERATION_FAILED'
  | 'ABORTED';

export interface PreviewErrorDetails {
  readonly limitMs?: number;
  readonly minimumMs?: number;
  readonly durationMs?: number;
  readonly kind?: PreviewKind;
  readonly reason?: string;
}

export class PreviewError extends Error {
  constructor(
    readonly code: PreviewErrorCode,
    readonly field?: string,
    readonly details: PreviewErrorDetails = {},
  ) {
    super(code);
  }
}

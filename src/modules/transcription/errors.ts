export type TranscriptionErrorCode =
  | 'INVALID_IMPORT_REQUEST'
  | 'UNTIMED_TEXT'
  | 'INVALID_TRANSCRIPT'
  | 'INVALID_TIME_RANGE'
  | 'EMPTY_TRANSCRIPT'
  | 'WORK_NOT_FOUND'
  | 'SOURCE_NOT_FOUND'
  | 'TRANSCRIPT_NOT_FOUND'
  | 'TRANSCRIPT_REVISION_CONFLICT'
  | 'INVALID_TRANSCRIPT_UPDATE'
  | 'INVALID_TRANSCRIPT_EXPORT'
  | 'INVALID_CAPTION_REQUEST'
  | 'CAPTION_TOO_WIDE'
  | 'CAPTIONS_EMPTY_IN_RANGE';

export class TranscriptionError extends Error {
  constructor(
    readonly code: TranscriptionErrorCode,
    readonly field?: string,
    readonly details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

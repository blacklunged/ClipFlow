import {
  AUDIO_EXTRACTION_PROFILE,
  AUDIO_EXTRACTION_VERSION,
} from '../sources/audio-extraction.js';
import type { TranscriptAsrIdentity } from './cache-coverage.js';

export const CLIPYYY_ASR_REVISION = 'fb45e2b0efc300e8f5a090618dc4f4a3c61016e2';
export const CLIPYYY_ASR_LANGUAGE = 'ru';
export const CLIPYYY_ASR_MODEL = 'small';
export const WHISPER_SMALL_REVISION =
  '536b0662742c02347bc0e980a01041f333bce120';

export const CLIPYYY_ASR_IDENTITY = {
  provider: 'clipyyy',
  endpoint: 'clipyyy.transcribe',
  model: CLIPYYY_ASR_MODEL,
  options: {
    engineRevision: CLIPYYY_ASR_REVISION,
    modelRevision: WHISPER_SMALL_REVISION,
    extractionProfile: AUDIO_EXTRACTION_PROFILE,
    extractionVersion: AUDIO_EXTRACTION_VERSION,
    sampleRateHz: 16000,
    channels: 1,
    wordTimestamps: true,
    vadFilter: true,
    conditionOnPreviousText: false,
  },
} satisfies TranscriptAsrIdentity;

export interface ClipyyyAsrResources {
  wallMs: number;
  cpuMs: number;
  peakRssBytes: number;
  diskBytes: number;
}

export interface ClipyyyAsrPort {
  unavailableReason(): Promise<string | null>;
  withChunkWorkers<T>(
    remaining: number,
    signal: AbortSignal,
    run: (workers: number, threadsPerWorker: number) => Promise<T>,
  ): Promise<T>;
  transcribe(
    file: string,
    signal: AbortSignal,
    cpuThreads: number,
  ): Promise<{
    response: unknown;
    resources: ClipyyyAsrResources;
  }>;
}

export class ClipyyyAsrError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ClipyyyAsrError';
  }
}

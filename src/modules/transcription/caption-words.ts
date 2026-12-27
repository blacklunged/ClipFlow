import type { TranscriptSegment } from './importers.js';

export interface TrustedCaptionWord extends TranscriptSegment {}

export interface TrustedCaptionCueWords {
  readonly cueIndex: number;
  readonly words: readonly TrustedCaptionWord[];
}

export interface LoadCaptionWordsInput {
  readonly workId: string;
  readonly actorId: string;
  readonly transcriptId: string;
  readonly revision: number;
  readonly audioArtifactId: string;
  readonly cues: readonly TranscriptSegment[];
}

export interface CaptionWordsPort {
  load(
    input: LoadCaptionWordsInput,
  ): Promise<readonly TrustedCaptionCueWords[]>;
}

export type HighlightOrigin = 'manual' | 'import' | 'clipyyy';

export interface HighlightSentence {
  startMs: number;
  endMs: number;
  text: string;
}

export interface HighlightFramingBox {
  startMs: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HighlightFramingMap {
  mode: 'face' | 'center' | 'manual';
  sourceWidth: number;
  sourceHeight: number;
  boxes: HighlightFramingBox[];
}

export interface HighlightScene {
  id: string;
  workId: string;
  revision: number;
  sourceArtifactId: string | null;
  timeBase: 'source';
  unit: 'ms';
  sourceDurationMs: number;
  startMs: number;
  punchlineMs: number | null;
  endMs: number;
  leadMs: number;
  hookStartMs: number | null;
  lastSentenceEndMs: number | null;
  sentences: HighlightSentence[];
  framing: HighlightFramingMap | null;
  candidateId: string | null;
  selectionRunId: string | null;
  draft: boolean;
  origin: HighlightOrigin;
  actorId: string;
  createdAt: string;
}

export type HighlightCandidateMetadata = Pick<
  HighlightScene,
  | 'hookStartMs'
  | 'lastSentenceEndMs'
  | 'sentences'
  | 'framing'
  | 'candidateId'
  | 'selectionRunId'
>;

export type HighlightRevisionInput = Omit<
  HighlightScene,
  'revision' | 'createdAt' | 'draft' | keyof HighlightCandidateMetadata
> &
  Partial<HighlightCandidateMetadata>;

export class HighlightRevisionConflictError extends Error {
  constructor(readonly currentRevision: number) {
    super('HIGHLIGHT_REVISION_CONFLICT');
  }
}

export class HighlightIdConflictError extends Error {
  constructor() {
    super('HIGHLIGHT_ID_CONFLICT');
  }
}

export class HighlightNotFoundError extends Error {
  constructor() {
    super('HIGHLIGHT_NOT_FOUND');
  }
}

export interface HighlightRepository {
  list(workId: string, actorId: string): Promise<HighlightScene[]>;
  findLatest(
    workId: string,
    highlightId: string,
    actorId: string,
  ): Promise<HighlightScene | undefined>;
  create(scene: HighlightRevisionInput): Promise<HighlightScene>;
  createBatch(
    scenes: readonly HighlightRevisionInput[],
  ): Promise<HighlightScene[]>;
  append(
    scene: HighlightRevisionInput,
    expectedRevision: number,
  ): Promise<HighlightScene>;
}

export interface HighlightWorkAccess {
  hasWork(id: string, actorId: string): Promise<boolean>;
}

export interface HighlightSourceInfo {
  id: string;
  sha256: string;
  storageKey: string;
  durationMs: number | null;
  startTimeMs: number | null;
  displayWidth: number | null;
  displayHeight: number | null;
}

export interface HighlightSourceCatalog {
  findVideo(
    workId: string,
    artifactId: string,
    actorId: string,
  ): Promise<HighlightSourceInfo | undefined>;
}

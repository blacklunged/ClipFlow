export type HighlightOrigin = 'manual' | 'import';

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
  draft: boolean;
  origin: HighlightOrigin;
  actorId: string;
  createdAt: string;
}

export type HighlightRevisionInput = Omit<
  HighlightScene,
  'revision' | 'createdAt' | 'draft'
>;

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
}

export interface HighlightSourceCatalog {
  findVideo(
    workId: string,
    artifactId: string,
    actorId: string,
  ): Promise<HighlightSourceInfo | undefined>;
}

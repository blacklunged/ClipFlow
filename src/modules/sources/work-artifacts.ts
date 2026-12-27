import type { AcceptedObject } from './accepted-object.js';

export type MediaRole = 'video' | 'audio' | 'image' | 'clip';
export type MediaOrigin =
  'upload' | 's3' | 'clipyyy' | 'render' | 'remoteFile' | 'extractedAudio';

export interface WorkArtifact {
  id: string;
  workId: string;
  artifactId: string;
  role: MediaRole;
  origin: MediaOrigin;
  originRef: string | null;
  filename: string;
  actorId: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ArtifactWithLink {
  artifact: AcceptedObject;
  link: WorkArtifact;
}

export interface CreateWorkArtifact {
  id: string;
  workId: string;
  artifactId: string;
  role: MediaRole;
  origin: MediaOrigin;
  originRef: string | null;
  filename: string;
  actorId: string;
  metadata: Record<string, unknown>;
}

export class DuplicateWorkArtifactError extends Error {
  constructor() {
    super('DUPLICATE_WORK_ARTIFACT');
  }
}

export interface WorkArtifactRepository {
  findByOrigin(
    workId: string,
    origin: MediaOrigin,
    originRef: string,
  ): Promise<ArtifactWithLink | undefined>;
  create(input: CreateWorkArtifact): Promise<ArtifactWithLink>;
  list(workId: string, actorId: string): Promise<ArtifactWithLink[]>;
  get(
    workId: string,
    linkId: string,
    actorId: string,
  ): Promise<ArtifactWithLink | undefined>;
}

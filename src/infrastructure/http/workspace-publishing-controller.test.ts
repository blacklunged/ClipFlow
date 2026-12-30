import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import test from 'node:test';
import { NotFoundException } from '@nestjs/common';
import type { Sql } from 'postgres';
import type { OperatorSession } from '../../modules/access/session.js';
import type { ClipLibrary } from '../../modules/clips/library/library.js';
import type { MediaThumbnailService } from '../media/media-thumbnail.js';
import type { ArtifactContentReader } from '../storage/artifact-content-reader.js';
import type { SqlArtifactRegistry } from '../storage/sql-artifact-registry.js';
import type {
  ArtifactBytesRemover,
  SqlWorkspacePublishing,
} from '../storage/sql-workspace-publishing.js';
import { WorkspacePublishingController } from './workspace-publishing-controller.js';

class TestResponse extends EventEmitter {
  writableEnded = false;
  readonly headers = new Map<string, string | number>();
  body: Buffer | undefined;

  setHeader(name: string, value: string | number) {
    this.headers.set(name, value);
    return this;
  }

  end(body?: Buffer) {
    this.body = body;
    this.writableEnded = true;
    return this;
  }
}

function controllerFor(
  options: { found: boolean },
  calls: { actorId?: string; artifactId?: string; query?: string[] },
) {
  const db = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.query = [...strings];
    if (strings.join('').includes('from clip_versions v')) {
      calls.actorId = String(values[0]);
      if (options.found) return [{ artifactId: 'clip-artifact' }];
    }
    return [];
  };
  const session = {
    require: () => ({ actorId: 'owner-1' }),
  };
  const thumbnails = {
    get: async (_actorId: string, artifactId: string) => {
      calls.artifactId = artifactId;
      return {
        bytes: Buffer.from('poster'),
        mediaType: 'image/jpeg' as const,
        etag: 'etag',
        width: 216,
        height: 384,
      };
    },
  };
  const controller = new WorkspacePublishingController(
    session as unknown as OperatorSession,
    db as unknown as Sql,
    {} as ClipLibrary,
    {} as SqlWorkspacePublishing,
    {} as ArtifactBytesRemover,
    {} as SqlArtifactRegistry,
    {} as ArtifactContentReader,
    thumbnails as unknown as MediaThumbnailService,
  );
  return controller;
}

test('clip-version thumbnail is owner-scoped and served without caching', async () => {
  const calls: { actorId?: string; artifactId?: string; query?: string[] } = {};
  const controller = controllerFor({ found: true }, calls);
  const response = new TestResponse();

  await controller.thumbnailVersion(
    {} as IncomingMessage,
    'version-1',
    response as unknown as ServerResponse,
  );

  assert.equal(calls.actorId, 'owner-1');
  assert.equal(calls.artifactId, 'clip-artifact');
  assert.match(calls.query?.join('') ?? '', /w\.owner_id/);
  assert.match(calls.query?.join('') ?? '', /clip_version_media_removals/);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(response.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(response.body?.toString(), 'poster');
});

test('clip-version thumbnail rejects a missing, foreign, or removed version', async () => {
  const calls: { actorId?: string; artifactId?: string; query?: string[] } = {};
  const controller = controllerFor({ found: false }, calls);
  const response = new TestResponse();

  await assert.rejects(
    controller.thumbnailVersion(
      {} as IncomingMessage,
      'version-1',
      response as unknown as ServerResponse,
    ),
    (error: unknown) => error instanceof NotFoundException,
  );
  assert.equal(calls.artifactId, undefined);
});

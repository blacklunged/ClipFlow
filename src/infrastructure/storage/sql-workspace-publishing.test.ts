import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sql } from 'postgres';
import {
  type ArtifactBytesRemover,
  SqlWorkspacePublishing,
} from './sql-workspace-publishing.js';

type QueryCall = {
  text: string;
  values: unknown[];
};

function database(options: { shared?: boolean; active?: boolean } = {}) {
  const calls: QueryCall[] = [];
  let removalStatus: 'pending' | 'deleted' | null = null;
  const invoke = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const text = strings.join('?');
    calls.push({ text, values });
    if (
      text.includes('from clip_versions v') &&
      text.includes('for update of v, a')
    )
      return [
        {
          versionId: 'version-1',
          artifactId: 'artifact-1',
          sha256: 'a'.repeat(64),
          linkId: 'link-1',
          approved: true,
        },
      ];
    if (
      text.includes('from clip_version_media_removals') &&
      text.includes('for update')
    )
      return removalStatus
        ? [
            {
              status: removalStatus,
              artifactId: 'artifact-1',
              removedAt: new Date('2026-12-30T00:00:00Z'),
            },
          ]
        : [];
    if (text.includes('as active'))
      return [{ active: options.active ?? false }];
    if (text.includes('as used')) return [{ used: options.shared ?? false }];
    if (text.includes('insert into clip_version_media_removals')) {
      removalStatus = values.includes('detached') ? 'deleted' : 'pending';
      return [
        {
          status: values.includes('detached') ? 'detached' : 'pending',
          artifactId: 'artifact-1',
          removedAt: new Date('2026-12-30T00:00:00Z'),
        },
      ];
    }
    if (text.includes('update clip_version_media_removals')) {
      removalStatus = 'deleted';
      return [{ removedAt: new Date('2026-12-30T00:00:00Z') }];
    }
    return [];
  };
  const fake = Object.assign(invoke, {
    begin: (callback: (tx: unknown) => Promise<unknown>) => callback(fake),
    json: (value: unknown) => value,
  });
  return {
    sql: fake as unknown as Sql,
    calls,
    get status() {
      return removalStatus;
    },
  };
}

const remover = (calls: string[]): ArtifactBytesRemover => ({
  async removeAcceptedArtifact(artifactId) {
    calls.push(artifactId);
  },
});

test('final clip media removal records a pending tombstone then completes byte removal', async () => {
  const db = database();
  const removed: string[] = [];
  const service = new SqlWorkspacePublishing(db.sql);

  const result = await service.removeClipMedia(
    'owner-1',
    'version-1',
    remover(removed),
  );

  assert.equal(removed[0], 'artifact-1');
  assert.equal(result.status, 'deleted');
  assert.equal(result.sharedObjectRetained, false);
  assert.equal(db.status, 'deleted');
  assert.ok(
    db.calls.findIndex((call) =>
      call.text.includes('insert into clip_version_media_removals'),
    ) <
      db.calls.findIndex((call) =>
        call.text.includes('update clip_version_media_removals'),
      ),
  );
});

test('shared object removal detaches one version and keeps bytes', async () => {
  const db = database({ shared: true });
  const removed: string[] = [];
  const service = new SqlWorkspacePublishing(db.sql);

  const result = await service.removeClipMedia(
    'owner-1',
    'version-1',
    remover(removed),
  );

  assert.deepEqual(removed, []);
  assert.equal(result.status, 'detached');
  assert.equal(result.sharedObjectRetained, true);
});

test('active processing or scheduled publication blocks clip media removal', async () => {
  const db = database({ active: true });
  const removed: string[] = [];
  const service = new SqlWorkspacePublishing(db.sql);

  await assert.rejects(
    service.removeClipMedia('owner-1', 'version-1', remover(removed)),
    (error: unknown) =>
      error instanceof Error && error.message === 'MEDIA_REMOVAL_CONFLICT',
  );
  assert.deepEqual(removed, []);
});

test('pending removal retries the idempotent byte remover', async () => {
  const db = database();
  const removed: string[] = [];
  const service = new SqlWorkspacePublishing(db.sql);
  const failingRemover: ArtifactBytesRemover = {
    async removeAcceptedArtifact() {
      throw new Error('temporary storage failure');
    },
  };

  await assert.rejects(
    service.removeClipMedia('owner-1', 'version-1', failingRemover),
  );
  assert.equal(db.status, 'pending');
  const result = await service.removeClipMedia(
    'owner-1',
    'version-1',
    remover(removed),
  );

  assert.equal(removed[0], 'artifact-1');
  assert.equal(result.status, 'deleted');
});

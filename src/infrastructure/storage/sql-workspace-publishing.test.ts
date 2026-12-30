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
  const referenceCheck = db.calls.find((call) => call.text.includes('as used'));
  assert.match(referenceCheck?.text ?? '', /render_presets/);
  assert.match(referenceCheck?.text ?? '', /preset\.snapshot/);
  assert.doesNotMatch(referenceCheck?.text ?? '', /jsonb_build_object/);
  assert.match(JSON.stringify(referenceCheck?.values), /audioMix/);
  assert.match(referenceCheck?.text ?? '', /workspace_runs/);
  assert.match(referenceCheck?.text ?? '', /workspace_run_scenes/);
  assert.doesNotMatch(referenceCheck?.text ?? '', /clip_version_id/);
  const activeCheck = db.calls.find((call) => call.text.includes('as active'));
  assert.match(activeCheck?.text ?? '', /workspace_runs/);
  assert.match(activeCheck?.text ?? '', /workspace_run_scenes/);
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

test('channel setup persists explicit YouTube identity without requiring a work', async () => {
  const queries: string[] = [];
  const fake = async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    queries.push(text);
    if (text.includes('select id from social_accounts'))
      return [{ id: 'channel-1' }];
    if (text.includes('from social_accounts a'))
      return [
        {
          id: 'channel-1',
          platform: 'youtube',
          externalChannelId: 'UC_example',
          displayName: 'Example channel',
          status: 'authorization_required',
          channelUrl: null,
          currentCampaign: null,
          publicationCount: 0,
        },
      ];
    return [];
  };
  const sql = Object.assign(fake, {
    begin: (callback: (tx: unknown) => Promise<unknown>) => callback(sql),
    json: (value: unknown) => value,
  }) as unknown as Sql;
  const service = new SqlWorkspacePublishing(sql);

  const channel = await service.createChannel({
    externalChannelId: 'UC_example',
    displayName: 'Example channel',
    channelUrl: null,
  });

  assert.equal(channel.platform, 'youtube');
  assert.equal(channel.status, 'authorization_required');
  assert.ok(queries.some((query) => query.includes("'youtube'")));
  assert.ok(queries.every((query) => !query.includes('from works')));
});

test('manual publication retries return the existing version, account, and URL record', async () => {
  let inserts = 0;
  let idempotentLookup = false;
  const fake = async (strings: TemplateStringsArray) => {
    const text = strings.join('?');
    if (text.includes('select 1 from social_accounts'))
      return [{ id: 'channel-1' }];
    if (text.includes('cross join lateral'))
      return [
        {
          id: 'version-1',
          title: 'clip.mp4',
          campaign: 'Winter',
          approved: true,
          removed: true,
        },
      ];
    if (
      text.includes('from manual_publications') &&
      text.includes('where clip_version_id')
    ) {
      idempotentLookup = true;
      return [{ id: 'publication-existing' }];
    }
    if (text.includes('insert into manual_publications')) {
      inserts += 1;
      return [];
    }
    if (text.includes('from manual_publications mp'))
      return [
        {
          id: 'publication-existing',
          versionId: 'version-1',
          accountId: 'channel-1',
          channelName: 'Example channel',
          channelUrl: 'https://youtube.test/channel',
          externalChannelId: 'UC_example',
          publishedUrl: 'https://youtube.test/watch?v=clip',
          publishedAt: new Date('2026-12-29T10:00:00Z'),
          title: 'clip.mp4',
          campaign: 'Winter',
          mediaRemoved: true,
          origin: 'manual',
        },
      ];
    return [];
  };
  const sql = Object.assign(fake, {
    begin: (callback: (tx: unknown) => Promise<unknown>) => callback(sql),
    json: (value: unknown) => value,
  }) as unknown as Sql;
  const service = new SqlWorkspacePublishing(sql);
  const input = {
    versionId: 'version-1',
    accountId: 'channel-1',
    publishedUrl: 'https://youtube.test/watch?v=clip',
    publishedAt: '2026-12-29T10:00:00.000Z',
  };

  const first = await service.createManualPublication('owner-1', input);
  const retry = await service.createManualPublication('owner-1', input);

  assert.equal(inserts, 0);
  assert.equal(idempotentLookup, true);
  assert.equal(first.id, 'publication-existing');
  assert.equal(retry.id, first.id);
});

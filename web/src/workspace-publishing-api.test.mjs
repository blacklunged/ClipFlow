import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clipVersionDownloadUrl,
  clipVersionThumbnailUrl,
  createChannel,
  createManualPublication,
  listReviewQueue,
  removeClipMedia,
  updateChannel,
} from './workspace-publishing-api.ts';

function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(run)
    .finally(() => {
      globalThis.fetch = original;
    });
}

test('review queue sends state and encoded search parameters', async () => {
  await withFetch(
    async (input, init) => {
      assert.equal(
        String(input),
        '/api/v1/publishing/review?state=pending&query=standup+one',
      );
      assert.equal(init?.credentials, 'include');
      return Response.json([]);
    },
    async () => {
      const result = await listReviewQueue({}, 'pending', 'standup one');
      assert.deepEqual(result, []);
    },
  );
});

test('manual publication sends CSRF token and record fields', async () => {
  await withFetch(
    async (input, init) => {
      assert.equal(String(input), '/api/v1/publishing/publications');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('X-CSRF-Token'), 'csrf');
      assert.deepEqual(JSON.parse(init?.body), {
        versionId: 'v-1',
        accountId: 'channel-1',
        publishedUrl: 'https://example.test/video',
        publishedAt: '2026-12-30T10:00:00.000Z',
      });
      return Response.json({ id: 'publication-1' });
    },
    async () => {
      const result = await createManualPublication(
        {
          versionId: 'v-1',
          accountId: 'channel-1',
          publishedUrl: 'https://example.test/video',
          publishedAt: '2026-12-30T10:00:00.000Z',
        },
        'csrf',
      );
      assert.equal(result.id, 'publication-1');
    },
  );
});

test('channel changes and media removal use authenticated mutations', async () => {
  const calls = [];
  await withFetch(
    async (input, init) => {
      calls.push({ url: String(input), init });
      return Response.json({ status: 'ok' });
    },
    async () => {
      await updateChannel(
        'channel/a',
        {
          channelUrl: 'https://example.test/channel',
          currentCampaign: 'winter',
        },
        'csrf',
      );
      await removeClipMedia('version/1', 'csrf');
    },
  );
  assert.equal(calls[0].url, '/api/v1/publishing/channels/channel%2Fa');
  assert.equal(calls[0].init.method, 'PATCH');
  assert.equal(
    calls[1].url,
    '/api/v1/publishing/clip-versions/version%2F1/media',
  );
  assert.equal(calls[1].init.method, 'DELETE');
  assert.equal(
    clipVersionDownloadUrl('version/1'),
    '/api/v1/publishing/clip-versions/version%2F1/content?download=1',
  );
  assert.equal(
    clipVersionThumbnailUrl('version/1'),
    '/api/v1/publishing/clip-versions/version%2F1/thumbnail',
  );
});

test('channel setup is a CSRF protected local request with explicit YouTube identity', async () => {
  await withFetch(
    async (input, init) => {
      assert.equal(String(input), '/api/v1/publishing/channels');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('X-CSRF-Token'), 'csrf');
      assert.deepEqual(JSON.parse(init?.body), {
        externalChannelId: 'UC_example',
        displayName: 'Example channel',
        channelUrl: null,
      });
      return Response.json({ id: 'channel-1', platform: 'youtube' });
    },
    async () => {
      const result = await createChannel(
        {
          externalChannelId: 'UC_example',
          displayName: 'Example channel',
          channelUrl: null,
        },
        'csrf',
      );
      assert.equal(result.id, 'channel-1');
    },
  );
});

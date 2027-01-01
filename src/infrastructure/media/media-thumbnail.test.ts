import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { MediaCatalogService } from '../../modules/sources/media-catalog.js';
import type { ObjectMaterializer } from '../../modules/sources/object-materializer.js';
import type { SourcePreviewService } from '../../modules/sources/previews/source-preview-service.js';
import type { FfmpegExecutor } from './ffmpeg-executor.js';
import {
  MediaThumbnailError,
  MediaThumbnailService,
} from './media-thumbnail.js';

test('image thumbnails are downscaled, cached by content and actor scoped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-media-thumbnail-test-'));
  const sourcePath = join(root, 'input.png');
  await writeFile(sourcePath, Buffer.from('image fixture'));
  let ffmpegCalls = 0;
  let argumentsUsed: readonly string[] = [];
  const catalog = {
    getStoredMedia: async (actorId: string) =>
      actorId === 'operator-1'
        ? {
            artifact: {
              id: 'artifact-1',
              storageKey: sourcePath,
              backend: 'local' as const,
              sizeBytes: 13,
              sha256: 'a'.repeat(64),
              mediaType: 'image/png',
            },
            link: { workId: 'work-1' },
          }
        : null,
  };
  const materializer = {
    materialize: async () => sourcePath,
  } as ObjectMaterializer;
  const ffmpeg = {
    run: async (args: readonly string[]) => {
      ffmpegCalls += 1;
      argumentsUsed = args;
      await writeFile(args.at(-1) as string, Buffer.from('small-jpeg'));
      return {};
    },
  } as unknown as FfmpegExecutor;
  const service = new MediaThumbnailService(
    catalog as unknown as MediaCatalogService,
    materializer,
    {} as SourcePreviewService,
    ffmpeg,
  );
  try {
    const first = await service.get('operator-1', 'artifact-1');
    const repeated = await service.get('operator-1', 'artifact-1');
    assert.equal(first.mediaType, 'image/jpeg');
    assert.equal(first.width, 384);
    assert.equal(first.height, 216);
    assert.equal(first.bytes.toString(), 'small-jpeg');
    assert.equal(repeated.etag, first.etag);
    assert.equal(ffmpegCalls, 1);
    assert.ok(
      argumentsUsed.some((argument) => argument.includes('scale=384:216')),
    );
    await assert.rejects(
      service.get('other-operator', 'artifact-1'),
      (error) =>
        error instanceof MediaThumbnailError &&
        error.code === 'MEDIA_NOT_FOUND',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('clips and scene thumbnails seek directly without building a source frame index', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-clip-thumbnail-test-'));
  const sourcePath = join(root, 'clip.mp4');
  await writeFile(sourcePath, Buffer.from('video fixture'));
  let previewCalls = 0;
  let ffmpegOptions: Record<string, unknown> | undefined;
  let argumentsUsed: readonly string[] = [];
  let role = 'clip';
  const catalog = {
    getStoredMedia: async () => ({
      artifact: {
        id: 'clip-artifact',
        storageKey: sourcePath,
        backend: 'local' as const,
        sizeBytes: 13,
        sha256: 'b'.repeat(64),
        mediaType: 'video/mp4',
      },
      link: { workId: 'work-1', role },
    }),
  };
  const materializer = {
    materialize: async () => sourcePath,
  } as ObjectMaterializer;
  const previews = {
    thumbnails: async () => {
      previewCalls += 1;
      throw new Error('clip role must use FFmpeg directly');
    },
  } as unknown as SourcePreviewService;
  const ffmpeg = {
    run: async (args: readonly string[], options: Record<string, unknown>) => {
      argumentsUsed = args;
      ffmpegOptions = options;
      await writeFile(args.at(-1) as string, Buffer.from('small-jpeg'));
      return {};
    },
  } as unknown as FfmpegExecutor;
  const service = new MediaThumbnailService(
    catalog as unknown as MediaCatalogService,
    materializer,
    previews,
    ffmpeg,
  );
  try {
    const result = await service.get('operator-1', 'clip-artifact');
    assert.equal(result.width, 216);
    assert.equal(result.height, 384);
    assert.equal(result.mediaType, 'image/jpeg');
    assert.equal(previewCalls, 0);
    assert.equal(ffmpegOptions?.timeoutMs, 30_000);
    assert.ok(argumentsUsed.includes('0.5'));
    assert.ok(
      argumentsUsed.some((argument) => argument.includes('scale=216:384')),
    );
    role = 'video';
    const scene = await service.get(
      'operator-1',
      'clip-artifact',
      undefined,
      5_472_740,
    );
    assert.equal(scene.width, 384);
    assert.equal(scene.height, 216);
    assert.equal(argumentsUsed[argumentsUsed.indexOf('-ss') + 1], '5472.74');
    assert.equal(previewCalls, 0);
    const anotherScene = await service.get(
      'operator-1',
      'clip-artifact',
      undefined,
      5_516_000,
    );
    assert.notEqual(anotherScene.etag, scene.etag);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

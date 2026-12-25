import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PreviewError } from '../../modules/sources/previews/preview-error.js';
import type {
  PreviewCacheInsertResult,
  PreviewCacheRecord,
  PreviewCacheRepository,
  PreviewSource,
} from '../../modules/sources/previews/preview-media.js';
import { SourcePreviewService } from '../../modules/sources/previews/source-preview-service.js';
import { SourceWindowService } from '../../modules/sources/previews/source-window-service.js';
import { sendPreviewBytes } from '../http/range-stream.js';
import { FilePreviewBlobStore } from '../storage/sql-preview-cache.js';
import {
  FfmpegSourcePreview,
  runPreviewProcess,
} from './ffmpeg-source-preview.js';
import { FfmpegSourceWindow } from './ffmpeg-source-window.js';

const enabled = process.env.TEST_PREVIEW_FFMPEG === '1';

class MemoryCache implements PreviewCacheRepository {
  private readonly byKey = new Map<string, PreviewCacheRecord>();
  private readonly byId = new Map<string, PreviewCacheRecord>();

  async findByCacheKey(cacheKey: string) {
    return this.byKey.get(cacheKey);
  }

  async findById(id: string) {
    return this.byId.get(id);
  }

  async insertReady(
    record: PreviewCacheRecord,
  ): Promise<PreviewCacheInsertResult> {
    const existing = this.byKey.get(record.cacheKey);
    if (existing) return { record: existing, inserted: false };
    this.byKey.set(record.cacheKey, record);
    this.byId.set(record.id, record);
    return { record, inserted: true };
  }
}

function run(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

async function durationMs(filePath: string): Promise<number> {
  const output = await run('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=duration',
    '-of',
    'default=noprint_wrappers=1:nokey=1',
    filePath,
  ]);
  return Math.round(Number(output.trim()) * 1000);
}

async function frameColors(
  filePath: string,
  rawPath: string,
): Promise<Array<{ red: number; green: number; blue: number }>> {
  await run('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    filePath,
    '-vf',
    'scale=1:1,format=rgb24',
    '-fps_mode',
    'passthrough',
    '-f',
    'rawvideo',
    rawPath,
  ]);
  const bytes = await readFile(rawPath);
  assert.ok(bytes.byteLength >= 3 && bytes.byteLength % 3 === 0);
  const colors: Array<{ red: number; green: number; blue: number }> = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 3)
    colors.push({
      red: bytes[offset] ?? 0,
      green: bytes[offset + 1] ?? 0,
      blue: bytes[offset + 2] ?? 0,
    });
  return colors;
}

function assertDominantColor(
  actual: { red: number; green: number; blue: number },
  color: 'red' | 'green' | 'blue' | 'yellow',
): void {
  if (color === 'red') {
    assert.ok(actual.red > 160 && actual.red > actual.green * 2);
    assert.ok(actual.red > actual.blue * 2);
  } else if (color === 'green') {
    assert.ok(actual.green > 160 && actual.green > actual.red * 2);
    assert.ok(actual.green > actual.blue * 2);
  } else if (color === 'blue') {
    assert.ok(actual.blue > 160 && actual.blue > actual.red * 2);
    assert.ok(actual.blue > actual.green * 2);
  } else {
    assert.ok(actual.red > 160 && actual.green > 160);
    assert.ok(actual.blue < 80);
  }
}

function source(
  filePath: string,
  sourceDurationMs: number,
  hasAudio: boolean,
): PreviewSource {
  return {
    id: 'artifact-video',
    sha256: 'a'.repeat(64),
    storageKey: filePath,
    mediaType: 'video/mp4',
    durationMs: sourceDurationMs,
    startTimeMs: 0,
    width: 1280,
    height: 720,
    hasAudio,
  };
}

test('real FFmpeg VFR frames, thumbnails and bounded source windows', {
  skip: !enabled,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-preview-smoke-'));
  const fixture = join(root, 'vfr.mp4');
  const silent = join(root, 'silent.mp4');
  try {
    const sourceFrameFilter = [
      "select='eq(n,0)+eq(n,9)+eq(n,13)+eq(n,19)'",
      "setpts='if(eq(N,0),0,if(eq(N,1),9,if(eq(N,2),13,19)))'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill:enable='lt(t,0.8)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=lime:t=fill:enable='gte(t,0.8)*lt(t,1.2)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,1.2)*lt(t,1.7)'",
      "drawbox=x=0:y=0:w=iw:h=ih:color=yellow:t=fill:enable='gte(t,1.7)'",
    ].join(',');
    await run('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1280x720:rate=10:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-vf',
      sourceFrameFilter,
      '-fps_mode',
      'passthrough',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '35',
      '-bf',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-video_track_timescale',
      '90000',
      '-c:a',
      'aac',
      '-b:a',
      '48k',
      '-shortest',
      fixture,
    ]);
    await run('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      fixture,
      '-an',
      '-c:v',
      'copy',
      silent,
    ]);
    const fixtureDurationMs = await durationMs(fixture);
    const silentDurationMs = await durationMs(silent);
    const fixtureSource = source(fixture, fixtureDurationMs, true);
    const storage = new FilePreviewBlobStore(join(root, 'previews'));
    const cache = new MemoryCache();
    let sequence = 0;
    const newId = () => `preview-${++sequence}`;
    const workAccess = {
      hasWork: async (workId: string, actorId: string) =>
        workId === 'work-1' && actorId === 'operator-1',
    };
    const sources = { findVideo: async () => fixtureSource };
    const previewMedia = new FfmpegSourcePreview({ tempDirectory: root });
    const previews = new SourcePreviewService({
      workAccess,
      sources,
      cache,
      storage,
      media: previewMedia,
      newId,
    });

    const previous = await previews.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'previous',
    });
    assert.equal(previous.timestampMs, 0);
    assert.equal(previous.frameIndex, 0);
    assert.equal(previous.sourceArtifactId, 'artifact-video');
    const next = await previews.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'next',
    });
    assert.equal(next.timestampMs, 1300);
    assert.equal(next.frameIndex, 2);
    assert.equal(next.sourceArtifactId, 'artifact-video');
    const repeatedFrame = await previews.frame({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionMs: 900,
      direction: 'next',
    });
    assert.equal(repeatedFrame.cached, true);
    assert.equal(repeatedFrame.previewId, next.previewId);

    const thumbnails = await previews.thumbnails({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      positionsMs: [0, 1000],
      width: 640,
      height: 360,
    });
    assert.deepEqual(
      thumbnails.map((item) => item.actualTimestampMs),
      [0, 1300],
    );
    assert.deepEqual(
      thumbnails.map((item) => [item.width, item.height]),
      [
        [640, 360],
        [640, 360],
      ],
    );

    let windowProcessCalls = 0;
    const windowMedia = new FfmpegSourceWindow({
      tempDirectory: root,
      processRunner: async (command, args, options) => {
        windowProcessCalls += 1;
        return runPreviewProcess(command, args, options);
      },
    });
    const windows = new SourceWindowService({
      workAccess,
      sources,
      cache,
      storage,
      media: windowMedia,
      newId,
    });
    const start = await windows.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: -500,
      endMs: 750,
    });
    assert.deepEqual(start.actual, { startMs: 0, endMs: 750 });
    assert.equal(start.offsetMs, 0);
    assert.equal(start.sourceArtifactId, 'artifact-video');
    assert.equal(start.quality.hasAudio, true);
    assert.ok((start.quality.videoBitrateKbps ?? 0) > 0);
    assert.ok((start.quality.audioBitrateKbps ?? 0) > 0);
    assert.ok(start.sizeBytes > 0);
    const startRecord = await cache.findById(start.previewId);
    assert.ok(startRecord);
    const startFrames = await frameColors(
      join(root, 'previews', startRecord.storageKey),
      join(root, 'start-first.rgb'),
    );
    assert.equal(startFrames.length, 1);
    const startFrame = startFrames[0];
    assert.ok(startFrame);
    assertDominantColor(startFrame, 'red');

    const middle = await windows.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 500,
      endMs: 1500,
    });
    assert.deepEqual(middle.actual, { startMs: 500, endMs: 1500 });
    assert.equal(middle.offsetMs, 500);
    assert.equal(middle.durationMs, 1000);
    assert.equal(middle.sourceArtifactId, 'artifact-video');
    assert.ok(middle.quality.width <= 640);
    assert.ok(middle.quality.height <= 360);
    const middleRecord = await cache.findById(middle.previewId);
    assert.ok(middleRecord);
    const middleFrames = await frameColors(
      join(root, 'previews', middleRecord.storageKey),
      join(root, 'middle-first.rgb'),
    );
    assert.equal(middleFrames.length, 2);
    const middleFirst = middleFrames[0];
    const middleLast = middleFrames[1];
    assert.ok(middleFirst && middleLast);
    assertDominantColor(middleFirst, 'green');
    assertDominantColor(middleLast, 'blue');

    const end = await windows.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: fixtureDurationMs - 300,
      endMs: fixtureDurationMs + 500,
    });
    assert.equal(end.actual.endMs, fixtureDurationMs);
    assert.equal(end.offsetMs, fixtureDurationMs - 300);
    assert.equal(end.durationMs, 300);
    assert.equal(end.sourceArtifactId, 'artifact-video');
    const endRecord = await cache.findById(end.previewId);
    assert.ok(endRecord);
    const endFrames = await frameColors(
      join(root, 'previews', endRecord.storageKey),
      join(root, 'end-first.rgb'),
    );
    assert.equal(endFrames.length, 1);
    const endFrame = endFrames[0];
    assert.ok(endFrame);
    assertDominantColor(endFrame, 'yellow');

    const callsBeforeReuse = windowProcessCalls;
    const repeatedWindow = await windows.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 500,
      endMs: 1500,
    });
    assert.equal(repeatedWindow.cached, true);
    assert.equal(repeatedWindow.previewId, middle.previewId);
    assert.equal(windowProcessCalls, callsBeforeReuse);

    await assert.rejects(
      () =>
        windows.createWindow({
          workId: 'work-1',
          actorId: 'operator-1',
          sourceArtifactId: 'artifact-video',
          startMs: 0,
          endMs: fixtureDurationMs,
        }),
      (error: unknown) =>
        error instanceof PreviewError &&
        error.code === 'WINDOW_LIMIT_EXCEEDED' &&
        error.details.reason === 'full_source',
    );

    const mp4 = await storage.read(middleRecord.storageKey);
    const moov = mp4.indexOf(Buffer.from('moov'));
    const mdat = mp4.indexOf(Buffer.from('mdat'));
    assert.ok(moov >= 0 && mdat >= 0 && moov < mdat);

    const content = await windows.openWindowContent(
      'work-1',
      'operator-1',
      middle.previewId,
    );
    const server = createServer((request, response) => {
      void sendPreviewBytes(request, response, content).catch(() => {
        response.destroy();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('no server port');
      const url = `http://127.0.0.1:${address.port}/window`;
      const fullResponse = await fetch(url);
      assert.equal(fullResponse.status, 200);
      assert.equal(
        (await fullResponse.arrayBuffer()).byteLength,
        middle.sizeBytes,
      );
      const rangeResponse = await fetch(url, {
        headers: { Range: 'bytes=0-3' },
      });
      assert.equal(rangeResponse.status, 206);
      assert.equal((await rangeResponse.arrayBuffer()).byteLength, 4);
      const invalidResponse = await fetch(url, {
        headers: { Range: `bytes=${middle.sizeBytes}-` },
      });
      assert.equal(invalidResponse.status, 416);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }

    const silentMedia = new FfmpegSourceWindow({ tempDirectory: root });
    const silentSource = {
      ...source(silent, silentDurationMs, false),
      sha256: 'b'.repeat(64),
    };
    const silentWindows = new SourceWindowService({
      workAccess,
      sources: {
        findVideo: async () => silentSource,
      },
      cache,
      storage,
      media: silentMedia,
      newId,
    });
    const silentWindow = await silentWindows.createWindow({
      workId: 'work-1',
      actorId: 'operator-1',
      sourceArtifactId: 'artifact-video',
      startMs: 500,
      endMs: 1500,
    });
    assert.equal(silentWindow.quality.hasAudio, false);
    assert.equal(silentWindow.quality.audioBitrateKbps, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

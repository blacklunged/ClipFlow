import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAudioFilter,
  buildVideoFilter,
  RENDER_PROFILES,
  RenderValidationError,
  validateRenderRequest,
} from './clip-renderer.js';

const probe = {
  formatName: 'mov,mp4',
  durationMs: 10000,
  startTimeMs: 0,
  sizeBytes: 1,
  bitRate: null,
  streams: [
    {
      kind: 'video' as const,
      codec: 'h264',
      startTimeMs: 0,
      durationMs: 10000,
      width: 1920,
      height: 1080,
      frameRate: 30,
      averageFrameRate: 30,
      variableFrameRate: false,
      sampleAspectRatio: '1:1',
      displayAspectRatio: '16:9',
      rotationDegrees: 0,
      channels: null,
      sampleRate: null,
      index: 0,
      attachedPicture: false,
    },
  ],
};

test('builds exact half-open video and audio trims', () => {
  const video = buildVideoFilter(
    RENDER_PROFILES['vertical-360-preview'],
    1234,
    4567,
    probe.streams[0],
  );
  assert.match(video, /trim=start=1\.234:end=4\.567/);
  assert.match(video, /setpts=PTS-STARTPTS/);
  assert.equal(
    buildAudioFilter(1234, 4567),
    'atrim=start=1.234:end=4.567,asetpts=PTS-STARTPTS',
  );
  assert.match(buildAudioFilter(1234, 4567, false), /anullsrc=r=48000/);
});

test('applies rotation once and preserves a square-pixel letterboxed frame', () => {
  const rotated = {
    ...probe,
    streams: [
      { ...probe.streams[0], rotationDegrees: 90, sampleAspectRatio: '4:3' },
    ],
  };
  const filter = buildVideoFilter(
    RENDER_PROFILES['vertical-360-preview'],
    0,
    1000,
    rotated.streams[0],
  );
  assert.match(filter, /transpose=cclock/);
  assert.equal((filter.match(/transpose=/g) ?? []).length, 1);
  assert.ok(
    filter.indexOf('scale=iw*sar:ih') < filter.indexOf('transpose=cclock'),
  );
  assert.match(filter, /setsar=1/);
  assert.match(filter, /scale=360:640:force_original_aspect_ratio=decrease/);
  assert.match(filter, /pad=360:640:\(ow-iw\)\/2:\(oh-ih\)\/2:color=black/);
});

test('rejects invalid render boundaries', async () => {
  await assert.throws(
    () =>
      validateRenderRequest({
        inputPath: 'x',
        outputPath: 'y',
        startMs: -1,
        endMs: 2,
      }),
    (error: unknown) =>
      error instanceof RenderValidationError && error.field === 'startMs',
  );
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FfmpegDecoder } from '../infrastructure/media/ffmpeg-decoder.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import {
  MediaValidationError,
  RoleMediaValidator,
} from '../modules/sources/media-validator.js';

const fullFixture = process.env.TEST_MEDIA_FIXTURE;
const verticalFixture = process.env.TEST_VERTICAL_FIXTURE;
const audioFixture = process.env.TEST_AUDIO_FIXTURE;
const silentFixture = process.env.TEST_SILENT_FIXTURE;
const sarFixture = process.env.TEST_SAR_FIXTURE;
const bannerFixture = process.env.TEST_BANNER_FIXTURE;
const brokenPngFixture = process.env.TEST_BROKEN_PNG_FIXTURE;
const brokenClipFixture = process.env.TEST_BROKEN_CLIP_FIXTURE;

test('real ffprobe and ffmpeg normalize media and reject damaged files', {
  skip:
    !fullFixture ||
    !verticalFixture ||
    !audioFixture ||
    !silentFixture ||
    !sarFixture ||
    !bannerFixture ||
    !brokenPngFixture ||
    !brokenClipFixture,
}, async () => {
  if (
    !fullFixture ||
    !verticalFixture ||
    !audioFixture ||
    !silentFixture ||
    !sarFixture ||
    !bannerFixture ||
    !brokenPngFixture ||
    !brokenClipFixture
  )
    throw new Error('media fixtures required');
  const probe = new FfprobeMediaProbe();
  const decoder = new FfmpegDecoder();
  const validator = new RoleMediaValidator(probe, decoder);

  const full = await probe.probe(fullFixture);
  assert.ok((full.durationMs ?? 0) >= 4_900);
  assert.ok((full.durationMs ?? 0) <= 5_200);
  assert.ok(Math.abs(full.startTimeMs ?? 0) <= 100);
  assert.deepEqual(full.streams.map((stream) => stream.kind).sort(), [
    'audio',
    'video',
  ]);
  const fullVideo = full.streams.find((stream) => stream.kind === 'video');
  assert.equal(fullVideo?.width, 640);
  assert.equal(fullVideo?.height, 360);
  assert.equal(fullVideo?.variableFrameRate, false);

  const sar = await probe.probe(sarFixture);
  const sarVideo = sar.streams.find((stream) => stream.kind === 'video');
  assert.equal(sarVideo?.sampleAspectRatio, '4:3');
  assert.equal(sarVideo?.displayAspectRatio, '64:27');

  const acceptedVideo = await validator.validate(fullFixture, 'video');
  assert.equal(acceptedVideo.kind, 'video');
  assert.deepEqual(acceptedVideo.metadata.warnings, []);

  const silentVideo = await validator.validate(silentFixture, 'video');
  assert.deepEqual(silentVideo.metadata.warnings, ['NO_AUDIO_STREAM']);

  const acceptedAudio = await validator.validate(audioFixture, 'audio');
  assert.equal(acceptedAudio.kind, 'audio');
  assert.equal(acceptedAudio.mediaType, 'audio/wav');
  await assert.rejects(
    () => validator.validate(audioFixture, 'video'),
    (error: unknown) =>
      error instanceof MediaValidationError && error.code === 'NO_VIDEO_STREAM',
  );

  const banner = await validator.validate(bannerFixture, 'image');
  assert.equal(banner.kind, 'image');
  assert.equal(banner.mediaType, 'image/png');
  await assert.rejects(
    () => validator.validate(brokenPngFixture, 'image'),
    (error: unknown) =>
      error instanceof MediaValidationError &&
      (error.code === 'CORRUPT_MEDIA' || error.code === 'DECODE_FAILED'),
  );

  const clip = await validator.validate(verticalFixture, 'clip');
  assert.equal(clip.kind, 'clip');
  assert.deepEqual(clip.metadata.warnings, []);
  await assert.rejects(
    () => validator.validate(brokenClipFixture, 'clip'),
    (error: unknown) =>
      error instanceof MediaValidationError && error.code === 'DECODE_FAILED',
  );
});

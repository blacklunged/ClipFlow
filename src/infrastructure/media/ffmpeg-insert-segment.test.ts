import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RENDER_PROFILES } from '../../modules/clips/render/clip-renderer.js';
import type { MediaStreamSummary } from '../../modules/sources/media-probe.js';
import { buildInsertSegmentFilter } from './ffmpeg-insert-segment.js';

const videoStream: MediaStreamSummary = {
  index: 2,
  kind: 'video',
  codec: 'h264',
  startTimeMs: 120,
  durationMs: 1500,
  width: 720,
  height: 1280,
  frameRate: 25,
  averageFrameRate: 25,
  variableFrameRate: false,
  sampleAspectRatio: '4:3',
  displayAspectRatio: '3:4',
  rotationDegrees: 90,
  channels: null,
  sampleRate: null,
  attachedPicture: false,
};

test('normalizes an inserted stream with rotation, SAR, contain, even canvas, and 30 fps', () => {
  const filter = buildInsertSegmentFilter(
    1,
    videoStream,
    RENDER_PROFILES['vertical-360-preview'],
  );

  assert.equal(
    filter,
    '[1:2]setpts=PTS-STARTPTS,fps=30,setpts=PTS-STARTPTS,scale=iw*sar:ih:flags=lanczos,setsar=1,transpose=cclock,scale=360:640:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=360:640:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[insert]',
  );
  assert.doesNotMatch(filter, /force_original_aspect_ratio=increase|crop=/);
});

test('supports the full vertical profile and caller-selected output labels', () => {
  const filter = buildInsertSegmentFilter(
    2,
    { ...videoStream, rotationDegrees: 0, sampleAspectRatio: null },
    RENDER_PROFILES['vertical-1080-v1'],
    'normalized_ad',
  );

  assert.match(filter, /scale=1080:1920:force_original_aspect_ratio=decrease/);
  assert.match(filter, /pad=1080:1920:/);
  assert.match(filter, /\[normalized_ad\]$/);
});

test('rejects invalid input and stream labels instead of building a filter graph', () => {
  assert.throws(
    () =>
      buildInsertSegmentFilter(
        -1,
        videoStream,
        RENDER_PROFILES['vertical-360-preview'],
      ),
    /INVALID_INSERT_SEGMENT: inputIndex/,
  );
  assert.throws(
    () =>
      buildInsertSegmentFilter(
        1,
        { ...videoStream, attachedPicture: true },
        RENDER_PROFILES['vertical-360-preview'],
      ),
    /INVALID_INSERT_SEGMENT: stream/,
  );
  assert.throws(
    () =>
      buildInsertSegmentFilter(
        1,
        videoStream,
        RENDER_PROFILES['vertical-360-preview'],
        'insert];[0:v',
      ),
    /INVALID_INSERT_SEGMENT: outputLabel/,
  );
});

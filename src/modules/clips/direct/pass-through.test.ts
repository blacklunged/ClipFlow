import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  MediaStreamSummary,
  NormalizedMediaProbe,
} from '../../sources/media-probe.js';
import {
  DIRECT_PASS_THROUGH_PROFILE_ID,
  inspectPassThrough,
} from './pass-through.js';

function video(
  overrides: Partial<MediaStreamSummary> = {},
): MediaStreamSummary {
  return {
    index: 0,
    kind: 'video',
    codec: 'h264',
    startTimeMs: 0,
    durationMs: 30_000,
    width: 1080,
    height: 1920,
    frameRate: 30,
    averageFrameRate: 30,
    variableFrameRate: false,
    sampleAspectRatio: '1:1',
    displayAspectRatio: '9:16',
    rotationDegrees: 0,
    channels: null,
    sampleRate: null,
    attachedPicture: false,
    ...overrides,
  };
}

function audio(
  overrides: Partial<MediaStreamSummary> = {},
): MediaStreamSummary {
  return {
    index: 1,
    kind: 'audio',
    codec: 'aac',
    startTimeMs: 0,
    durationMs: 30_000,
    width: null,
    height: null,
    frameRate: null,
    averageFrameRate: null,
    variableFrameRate: false,
    sampleAspectRatio: null,
    displayAspectRatio: null,
    rotationDegrees: null,
    channels: 2,
    sampleRate: 48_000,
    attachedPicture: false,
    ...overrides,
  };
}

function probe(
  videoStream = video(),
  audioStreams: MediaStreamSummary[] = [audio()],
): NormalizedMediaProbe {
  return {
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationMs: 30_000,
    startTimeMs: 0,
    sizeBytes: 5_000_000,
    bitRate: 1_000_000,
    streams: [videoStream, ...audioStreams],
  };
}

describe('direct pass-through profile', () => {
  it('accepts a bounded H.264/AAC vertical MP4 without recoding', () => {
    const result = inspectPassThrough(probe());
    assert.equal(result.profileId, DIRECT_PASS_THROUGH_PROFILE_ID);
    assert.equal(result.compatible, true);
    assert.deepEqual(result.findings, []);
    assert.deepEqual(result.observed, {
      formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
      durationMs: 30_000,
      videoDurationMs: 30_000,
      audioDurationMs: 30_000,
      sizeBytes: 5_000_000,
      videoCodec: 'h264',
      audioCodec: 'aac',
      displayWidth: 1080,
      displayHeight: 1920,
      aspectRatio: 1080 / 1920,
      frameRate: 30,
      variableFrameRate: false,
      hasAudio: true,
    });
  });

  it('rejects unsupported codec, landscape, VFR, extra tracks and overlong input', () => {
    const landscape = inspectPassThrough(
      probe(video({ width: 1920, height: 1080 })),
    );
    assert.equal(landscape.compatible, false);
    assert.ok(
      landscape.findings.some(
        (finding) => finding.code === 'ASPECT_RATIO_NOT_SHORTS',
      ),
    );
    const unsupported = inspectPassThrough(
      probe(video({ codec: 'hevc', variableFrameRate: true }), [
        audio({ codec: 'opus' }),
        audio({ index: 2 }),
      ]),
    );
    assert.ok(
      unsupported.findings.some(
        (finding) => finding.code === 'VIDEO_CODEC_UNSUPPORTED',
      ),
    );
    assert.ok(
      unsupported.findings.some(
        (finding) => finding.code === 'AUDIO_CODEC_UNSUPPORTED',
      ),
    );
    assert.ok(
      unsupported.findings.some(
        (finding) => finding.code === 'AUDIO_STREAM_COUNT',
      ),
    );
    const longProbe = { ...probe(), durationMs: 180_001 };
    assert.ok(
      inspectPassThrough(longProbe).findings.some(
        (finding) => finding.code === 'DURATION_OUT_OF_RANGE',
      ),
    );
    const extra = probe(video(), [
      audio(),
      { ...audio({ index: 2 }), kind: 'subtitle' },
    ]);
    assert.ok(
      inspectPassThrough(extra).findings.some(
        (finding) => finding.code === 'EXTRA_STREAMS_UNSUPPORTED',
      ),
    );
  });
});

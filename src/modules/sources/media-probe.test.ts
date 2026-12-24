import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MediaProbeError, normalizeFfprobe } from './media-probe.js';

describe('normalizeFfprobe', () => {
  it('normalizes times, rotation, SAR and VFR into milliseconds and rates', () => {
    const result = normalizeFfprobe({
      format: {
        format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
        duration: '3.250000',
        start_time: '0.125000',
        size: '4096',
        bit_rate: '1200000',
      },
      streams: [
        {
          index: 0,
          codec_type: 'video',
          codec_name: 'h264',
          width: 320,
          height: 180,
          sample_aspect_ratio: '15:1',
          display_aspect_ratio: '80:3',
          r_frame_rate: '25/1',
          avg_frame_rate: '50/3',
          start_time: '0.125000',
          duration: '3.250000',
          side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }],
        },
        {
          index: 1,
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          sample_rate: '48000',
          start_time: '0.125000',
          duration: '3.250000',
        },
      ],
    });
    assert.equal(result.durationMs, 3250);
    assert.equal(result.startTimeMs, 125);
    assert.equal(result.streams.length, 2);
    const video = result.streams[0];
    assert.equal(video.kind, 'video');
    assert.equal(video.rotationDegrees, 270);
    assert.equal(video.sampleAspectRatio, '15:1');
    assert.equal(video.displayAspectRatio, '80:3');
    assert.equal(video.variableFrameRate, true);
    assert.equal(video.frameRate, 25);
    assert.equal(video.averageFrameRate, 50 / 3);
    assert.equal(result.streams[1].channels, 2);
  });

  it('marks a constant frame rate as non-VFR and accepts tag rotation', () => {
    const result = normalizeFfprobe({
      format: { duration: '2.0', start_time: '0.0' },
      streams: [
        {
          index: 0,
          codec_type: 'video',
          r_frame_rate: '25/1',
          avg_frame_rate: '25/1',
          tags: { rotate: '90' },
          disposition: { attached_pic: 0 },
        },
        {
          index: 1,
          codec_type: 'video',
          r_frame_rate: '25/1',
          avg_frame_rate: '25/1',
          disposition: { attached_pic: 1 },
        },
      ],
    });
    assert.equal(result.streams[0].variableFrameRate, false);
    assert.equal(result.streams[0].rotationDegrees, 90);
    assert.equal(result.streams[1].attachedPicture, true);
  });

  it('rejects malformed ffprobe output', () => {
    assert.throws(
      () => normalizeFfprobe({ format: {} }),
      (error: unknown) =>
        error instanceof MediaProbeError && error.code === 'INVALID_OUTPUT',
    );
    assert.throws(
      () => normalizeFfprobe('not an object'),
      (error: unknown) =>
        error instanceof MediaProbeError && error.code === 'INVALID_OUTPUT',
    );
  });
});

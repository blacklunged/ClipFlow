import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MediaProbeError,
  type MediaProbe,
  type NormalizedMediaProbe,
} from './media-probe.js';
import {
  MediaDecodeError,
  MediaValidationError,
  type FullDecoder,
  RoleMediaValidator,
} from './media-validator.js';

const videoProbe: NormalizedMediaProbe = {
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationMs: 2000,
  startTimeMs: 0,
  sizeBytes: 100,
  bitRate: 1000,
  streams: [
    {
      index: 0,
      kind: 'video',
      codec: 'h264',
      startTimeMs: 0,
      durationMs: 2000,
      width: 320,
      height: 180,
      frameRate: 25,
      averageFrameRate: 25,
      variableFrameRate: false,
      sampleAspectRatio: '1:1',
      displayAspectRatio: '16:9',
      rotationDegrees: 0,
      channels: null,
      sampleRate: null,
      attachedPicture: false,
    },
  ],
};

const decoder: FullDecoder = { decode: async () => undefined };

function validator(probe: MediaProbe): RoleMediaValidator {
  return new RoleMediaValidator(probe, decoder);
}

describe('role media validation', () => {
  it('accepts video with audio and records a warning for silent video', async () => {
    const withAudio: NormalizedMediaProbe = {
      ...videoProbe,
      streams: [
        ...videoProbe.streams,
        {
          ...videoProbe.streams[0],
          index: 1,
          kind: 'audio',
          codec: 'aac',
          width: null,
          height: null,
          channels: 2,
          sampleRate: 48000,
        },
      ],
    };
    const complete = await validator({
      probe: async () => withAudio,
    }).validate('file.mp4', 'video');
    assert.equal(complete.kind, 'video');
    assert.equal(complete.mediaType, 'video/mp4');
    assert.deepEqual(complete.metadata.warnings, []);

    const silent = await validator({
      probe: async () => videoProbe,
    }).validate('file.mp4', 'video');
    assert.deepEqual(silent.metadata.warnings, ['NO_AUDIO_STREAM']);
  });

  it('rejects an audio file in the video role but accepts it as audio', async () => {
    const audioOnly: NormalizedMediaProbe = {
      formatName: 'wav',
      durationMs: 1000,
      startTimeMs: 0,
      sizeBytes: 100,
      bitRate: 1000,
      streams: [
        {
          ...videoProbe.streams[0],
          index: 0,
          kind: 'audio',
          codec: 'pcm_s16le',
          width: null,
          height: null,
          channels: 1,
          sampleRate: 16000,
        },
      ],
    };
    const service = validator({ probe: async () => audioOnly });
    await assert.rejects(
      () => service.validate('voice.wav', 'video'),
      (error: unknown) =>
        error instanceof MediaValidationError &&
        error.code === 'NO_VIDEO_STREAM',
    );
    const audio = await service.validate('voice.wav', 'audio');
    assert.equal(audio.kind, 'audio');
    assert.equal(audio.mediaType, 'audio/wav');
  });

  it('rejects corrupt media and corrupt images explicitly', async () => {
    await assert.rejects(
      () =>
        validator({
          probe: async () => {
            throw new MediaProbeError('CORRUPT_MEDIA', 'moov atom not found');
          },
        }).validate('broken.mp4', 'video'),
      (error: unknown) =>
        error instanceof MediaValidationError && error.code === 'CORRUPT_MEDIA',
    );

    const corruptImage = new RoleMediaValidator(
      { probe: async () => ({ ...videoProbe, formatName: 'png_pipe' }) },
      {
        decode: async () => {
          throw new MediaDecodeError('DECODE_FAILED', 'invalid PNG signature');
        },
      },
    );
    await assert.rejects(
      () => corruptImage.validate('broken.png', 'image'),
      (error: unknown) =>
        error instanceof MediaValidationError && error.code === 'DECODE_FAILED',
    );
  });

  it('accepts a valid decoded PNG as an image', async () => {
    const imageProbe: NormalizedMediaProbe = {
      ...videoProbe,
      formatName: 'png_pipe',
      streams: [
        {
          ...videoProbe.streams[0],
          codec: 'png',
          frameRate: null,
          averageFrameRate: null,
        },
      ],
    };
    const accepted = await validator({
      probe: async () => imageProbe,
    }).validate('banner.png', 'image');
    assert.equal(accepted.kind, 'image');
    assert.equal(accepted.mediaType, 'image/png');
  });

  it('fully decodes clip output and rejects a damaged tail', async () => {
    const accepted = await new RoleMediaValidator(
      { probe: async () => videoProbe },
      { decode: async () => undefined },
    ).validate('clip.mp4', 'clip');
    assert.equal(accepted.kind, 'clip');
    assert.deepEqual(accepted.metadata.warnings, ['NO_AUDIO_STREAM']);

    await assert.rejects(
      () =>
        new RoleMediaValidator(
          { probe: async () => videoProbe },
          {
            decode: async () => {
              throw new MediaDecodeError('DECODE_FAILED', 'truncated frame');
            },
          },
        ).validate('clip.mp4', 'clip'),
      (error: unknown) =>
        error instanceof MediaValidationError && error.code === 'DECODE_FAILED',
    );
  });
});

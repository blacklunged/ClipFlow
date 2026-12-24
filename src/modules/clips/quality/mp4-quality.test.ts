import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NormalizedMediaProbe } from '../../sources/media-probe.js';
import type { FullDecoder } from '../../sources/media-validator.js';
import { Mp4QualityChecker } from './mp4-quality.js';

const probe: NormalizedMediaProbe = {
  formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  durationMs: 1000,
  startTimeMs: 0,
  sizeBytes: 1,
  bitRate: 1,
  streams: [
    {
      index: 0,
      kind: 'video',
      codec: 'h264',
      startTimeMs: 0,
      durationMs: 1000,
      width: 10,
      height: 10,
      frameRate: 25,
      averageFrameRate: 25,
      variableFrameRate: false,
      sampleAspectRatio: null,
      displayAspectRatio: null,
      rotationDegrees: 0,
      channels: null,
      sampleRate: null,
      attachedPicture: false,
    },
    {
      index: 1,
      kind: 'audio',
      codec: 'aac',
      startTimeMs: 0,
      durationMs: 1000,
      width: null,
      height: null,
      frameRate: null,
      averageFrameRate: null,
      variableFrameRate: false,
      sampleAspectRatio: null,
      displayAspectRatio: null,
      rotationDegrees: null,
      channels: 2,
      sampleRate: 48000,
      attachedPicture: false,
    },
  ],
};
const decoder: FullDecoder = { decode: async () => undefined };
describe('Mp4QualityChecker', () => {
  it('reports observed values and never makes editorial approval', async () => {
    const report = await new Mp4QualityChecker(
      { probe: async () => probe },
      decoder,
      { detect: async () => true },
    ).inspect('clip.mp4', { durationMs: 1000 });
    assert.equal(report.passed, true);
    assert.equal(report.observed.videoCodec, 'h264');
    assert.ok(
      report.findings.some((finding) => finding.code === 'AUDIO_SILENT'),
    );
  });
  it('turns full decoder failure into a stable finding', async () => {
    const failing: FullDecoder = {
      decode: async () => {
        throw new Error('tail damaged');
      },
    };
    const report = await new Mp4QualityChecker(
      { probe: async () => probe },
      failing,
    ).inspect('clip.mp4');
    assert.equal(report.passed, false);
    assert.ok(
      report.findings.some((finding) => finding.code === 'FULL_DECODE_FAILED'),
    );
  });
});

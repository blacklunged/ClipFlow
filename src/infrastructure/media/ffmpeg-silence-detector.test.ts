import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FfmpegSilenceDetector } from './ffmpeg-silence-detector.js';

describe('FfmpegSilenceDetector', () => {
  it('recognizes a continuous silence interval', async () => {
    const executor = {
      run: async (
        _args: readonly string[],
        options: { onStderr?: (chunk: Buffer) => void },
      ) => {
        options.onStderr?.(Buffer.from('[silencedetect] silence_start: 0\n'));
        return { code: 0, signal: null, stdout: Buffer.alloc(0), stderr: '' };
      },
    };
    assert.equal(
      await new FfmpegSilenceDetector(executor).detect('silent.mp4'),
      true,
    );
  });
  it('does not mark a tone as silent', async () => {
    const executor = {
      run: async (
        _args: readonly string[],
        options: { onStderr?: (chunk: Buffer) => void },
      ) => {
        options.onStderr?.(Buffer.from(''));
        return { code: 0, signal: null, stdout: Buffer.alloc(0), stderr: '' };
      },
    };
    assert.equal(
      await new FfmpegSilenceDetector(executor).detect('tone.mp4'),
      false,
    );
  });
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AudioMixExecutor } from '../../../infrastructure/media/audio-mix-executor.js';
import type { FfmpegExecutor } from '../../../infrastructure/media/ffmpeg-executor.js';
import { WorkRenderAudioMixer } from './work-render-audio.js';

test('work audio stage mixes rendered audio and copies the original H.264 stream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clipflow-render-audio-test-'));
  const inputPath = join(root, 'render-video.mp4');
  const outputPath = join(root, 'render.mp4');
  await writeFile(inputPath, 'rendered-h264');
  let audioRequest: Record<string, unknown> | undefined;
  let muxArgs: readonly string[] = [];
  const mixer = new WorkRenderAudioMixer(
    {
      execute: async (request: unknown) => {
        audioRequest = request as Record<string, unknown>;
        await writeFile(
          (request as { outputPath: string }).outputPath,
          'mixed-wave',
        );
        return { passed: true } as never;
      },
    } as unknown as Pick<AudioMixExecutor, 'execute'>,
    {
      run: async (args: readonly string[]) => {
        muxArgs = args;
        await writeFile(args.at(-1) as string, 'muxed-h264-and-audio');
        return {} as never;
      },
    } as unknown as Pick<FfmpegExecutor, 'run'>,
  );
  try {
    await mixer.apply({
      inputPath,
      outputPath,
      musicPath: '/authorized/work/music.mp3',
      spec: {
        source: {
          gainDb: -3,
          normalize: false,
          levelChanges: [],
          muteIntervals: [],
          fades: [],
        },
        music: {
          artifactId: 'music-1',
          sha256: 'a'.repeat(64),
          offsetMs: 200,
          loop: true,
          gainDb: -6,
          ducking: null,
        },
      },
      durationMs: 5_000,
    });
    assert.ok(audioRequest);
    const audioSource = audioRequest.source as {
      startMs: number;
      endMs: number;
    };
    assert.equal(audioSource.startMs, 0);
    assert.equal(audioSource.endMs, 5_000);
    assert.equal(audioRequest.musicPath, '/authorized/work/music.mp3');
    assert.ok(muxArgs.includes('-c:v'));
    assert.ok(muxArgs.includes('copy'));
    assert.deepEqual(
      [
        muxArgs[muxArgs.indexOf('-map') + 1],
        muxArgs[muxArgs.indexOf('-map', muxArgs.indexOf('-map') + 1) + 1],
      ],
      ['0:v:0', '1:a:0'],
    );
    assert.equal(await readFile(outputPath, 'utf8'), 'muxed-h264-and-audio');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

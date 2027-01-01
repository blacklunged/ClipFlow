import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FfmpegClipRenderer } from '../infrastructure/media/ffmpeg-clip-renderer.js';
import { FfmpegExecutor } from '../infrastructure/media/ffmpeg-executor.js';
import { FfprobeMediaProbe } from '../infrastructure/media/ffprobe-media-probe.js';
import { runBoundedProcess } from '../infrastructure/process/bounded-process.js';
import { generateAss } from '../modules/clips/captions/ass.js';
import { resolveCaptionStyle } from '../modules/clips/captions/caption-fonts.js';
import { projectInsertCaptions } from '../modules/clips/captions/insert-projection.js';
import {
  buildInsertMap,
  retimeInsertMap,
} from '../modules/clips/composition/insert-timing.js';

async function ffprobeJson(path: string): Promise<Record<string, unknown>> {
  const result = await runBoundedProcess(
    'ffprobe',
    ['-v', 'error', '-print_format', 'json', '-show_streams', path],
    { maxStdoutBytes: 2 * 1024 * 1024, maxStderrBytes: 64 * 1024 },
  );
  return JSON.parse(result.stdout.toString('utf8')) as Record<string, unknown>;
}

async function grayFrame(
  path: string,
  frameNumber: number,
  width: number,
  height: number,
): Promise<Buffer> {
  const result = await runBoundedProcess(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-map',
      '0:v:0',
      '-vf',
      `select=eq(n\\,${frameNumber}),format=gray`,
      '-frames:v',
      '1',
      '-pix_fmt',
      'gray',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    {
      maxStdoutBytes: width * height + 1024,
      maxStderrBytes: 64 * 1024,
    },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.length, width * height);
  return result.stdout;
}

async function rgbFrame(
  path: string,
  width: number,
  height: number,
  seconds = 0,
): Promise<Buffer> {
  const result = await runBoundedProcess(
    'ffmpeg',
    [
      '-v',
      'error',
      '-ss',
      String(seconds),
      '-i',
      path,
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    {
      maxStdoutBytes: width * height * 3 + 1024,
      maxStderrBytes: 64 * 1024,
    },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.length, width * height * 3);
  return result.stdout;
}

function brightPixels(frame: Buffer): number {
  let count = 0;
  for (const value of frame) if (value > 100) count += 1;
  return count;
}

test('renders preview and final profiles with verified MP4 properties', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-test-'));
  const source = join(directory, 'source.mp4');
  const preview = join(directory, 'preview.mp4');
  const final = join(directory, 'final.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-movflags',
      '+faststart',
      source,
    ]);
    const renderer = new FfmpegClipRenderer(executor, probe);
    await renderer.render({
      inputPath: source,
      outputPath: preview,
      startMs: 333,
      endMs: 1666,
      profile: 'vertical-360-preview',
    });
    await renderer.render({
      inputPath: source,
      outputPath: final,
      startMs: 333,
      endMs: 1666,
      profile: 'vertical-1080-v1',
    });

    for (const [path, width, height] of [
      [preview, 360, 640],
      [final, 1080, 1920],
    ] as const) {
      const observed = await probe.probe(path);
      const video = observed.streams.find((stream) => stream.kind === 'video');
      const audio = observed.streams.find((stream) => stream.kind === 'audio');
      assert.equal(video?.codec, 'h264');
      assert.deepEqual([video?.width, video?.height], [width, height]);
      assert.equal(video?.sampleAspectRatio, '1:1');
      assert.equal(video?.frameRate, 30);
      const rawProbe = await ffprobeJson(path);
      const rawVideo = (
        rawProbe.streams as Array<Record<string, unknown>>
      ).find((stream) => stream.codec_type === 'video');
      assert.equal(rawVideo?.pix_fmt, 'yuv420p');
      assert.equal(audio?.codec, 'aac');
      assert.equal(audio?.sampleRate, 48000);
      assert.ok(Math.abs((observed.durationMs ?? 0) - 1333) <= 100);
      const bytes = await readFile(path);
      const moov = bytes.indexOf(Buffer.from('moov'));
      const mdat = bytes.indexOf(Buffer.from('mdat'));
      assert.ok(moov >= 0 && mdat >= 0 && moov < mdat);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('applies framing boxes from the original timeline before composition', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-framing-test-'));
  const source = join(directory, 'source.mp4');
  const output = join(directory, 'output.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:size=240x240:rate=30',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:size=240x240:rate=30',
      '-filter_complex',
      '[0:v][1:v]hstack=inputs=2,format=yuv420p[v]',
      '-map',
      '[v]',
      '-t',
      '2',
      '-c:v',
      'libx264',
      source,
    ]);
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 2_000,
      profile: 'vertical-360-preview',
      framing: {
        mode: 'manual',
        sourceWidth: 480,
        sourceHeight: 240,
        boxes: [
          { startMs: 0, x: 0, y: 0, width: 135, height: 240 },
          { startMs: 1_000, x: 345, y: 0, width: 135, height: 240 },
        ],
      },
    });
    const first = await rgbFrame(output, 360, 640, 0.3);
    const second = await rgbFrame(output, 360, 640, 1.3);
    const center = (320 * 360 + 180) * 3;
    assert.ok((first[center] ?? 0) > 180 && (first[center + 2] ?? 0) < 80);
    assert.ok((second[center + 2] ?? 0) > 180 && (second[center] ?? 0) < 80);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('keeps the exact non-keyframe start frame and audio boundary', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-sync-'));
  const source = join(directory, 'source.mp4');
  const output = join(directory, 'output.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      "color=black:size=160x90:rate=30,geq=lum='mod(N*71,256)':cb=128:cr=128",
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=if(lt(mod(t\\,1)\\,0.5)\\,0.8\\,-0.8):s=48000',
      '-t',
      '3',
      '-g',
      '60',
      '-keyint_min',
      '60',
      '-sc_threshold',
      '0',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'pcm_s16le',
      source,
    ]);
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 733,
      endMs: 1733,
      profile: 'vertical-360-preview',
    });
    const expectedFrames = await Promise.all(
      [21, 22, 23].map((frame) =>
        runBoundedProcess(
          'ffmpeg',
          [
            '-v',
            'error',
            '-i',
            source,
            '-map',
            '0:v:0',
            '-an',
            '-vf',
            `select=eq(n\\,${frame}),format=gray`,
            '-frames:v',
            '1',
            '-an',
            '-pix_fmt',
            'gray',
            '-f',
            'rawvideo',
            'pipe:1',
          ],
          { maxStdoutBytes: 1024 * 1024, maxStderrBytes: 64 * 1024 },
        ),
      ),
    );
    const actual = await runBoundedProcess(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        output,
        '-map',
        '0:v:0',
        '-an',
        '-vf',
        'format=gray',
        '-frames:v',
        '1',
        '-an',
        '-pix_fmt',
        'gray',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      { maxStdoutBytes: 1024 * 1024, maxStderrBytes: 64 * 1024 },
    );
    const distances = expectedFrames.map((frame) =>
      Math.abs(frame.stdout[80 + 45 * 160] - actual.stdout[180 + 320 * 360]),
    );
    assert.deepEqual(
      expectedFrames.map((frame) => frame.code),
      [0, 0, 0],
      expectedFrames.map((frame) => frame.stderr).join('\n'),
    );
    assert.equal(actual.code, 0, actual.stderr);
    assert.ok(distances[1] < distances[0] && distances[1] < distances[2]);
    const audio = await runBoundedProcess(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        output,
        '-map',
        '0:a:0',
        '-t',
        '0.02',
        '-f',
        'f32le',
        'pipe:1',
      ],
      { maxStdoutBytes: 64 * 1024, maxStderrBytes: 64 * 1024 },
    );
    const samples = new Float32Array(
      audio.stdout.buffer,
      audio.stdout.byteOffset,
      Math.floor(audio.stdout.byteLength / 4),
    );
    assert.ok(samples.length > 100);
    assert.ok(
      samples.reduce((sum, value) => sum + value, 0) / samples.length < -0.05,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('renders rotated SAR media with an undistorted square marker', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-geometry-'));
  const base = join(directory, 'base.mp4');
  const source = join(directory, 'source.mp4');
  const output = join(directory, 'output.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=black:size=160x90:rate=30,drawbox=x=0:y=0:w=80:h=90:color=red:t=fill,drawbox=x=80:y=0:w=80:h=90:color=blue:t=fill,drawbox=x=0:y=0:w=160:h=90:color=white:t=4,drawbox=x=72:y=30:w=15:h=30:color=green:t=fill,setsar=2/1',
      '-t',
      '1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-metadata:s:v:0',
      'rotate=90',
      base,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-display_rotation',
      '90',
      '-i',
      base,
      '-c',
      'copy',
      source,
    ]);
    const rotatedProbe = await probe.probe(source);
    const rotatedVideo = rotatedProbe.streams.find(
      (stream) => stream.kind === 'video',
    );
    assert.equal(rotatedVideo?.rotationDegrees, 90);
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 1000,
      profile: 'vertical-360-preview',
    });
    const bytes = await runBoundedProcess(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        output,
        '-map',
        '0:v:0',
        '-frames:v',
        '1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        'pipe:1',
      ],
      { maxStdoutBytes: 360 * 640 * 3, maxStderrBytes: 64 * 1024 },
    );
    assert.equal(bytes.code, 0, bytes.stderr);
    const pixels = bytes.stdout;
    const pixel = (x: number, y: number) => {
      const offset = (y * 360 + x) * 3;
      return [pixels[offset], pixels[offset + 1], pixels[offset + 2]];
    };
    const edgePixels = (x: number, y: number) =>
      pixel(x, y).every((value) => value > 180);
    const whitePoints: Array<[number, number]> = [];
    for (let y = 0; y < 640; y++)
      for (let x = 0; x < 360; x++)
        if (edgePixels(x, y)) whitePoints.push([x, y]);
    const whiteWidth =
      Math.max(...whitePoints.map(([x]) => x)) -
      Math.min(...whitePoints.map(([x]) => x)) +
      1;
    const whiteHeight =
      Math.max(...whitePoints.map(([, y]) => y)) -
      Math.min(...whitePoints.map(([, y]) => y)) +
      1;
    assert.ok(
      whitePoints.length > 100 && whiteWidth > 100 && whiteHeight > 100,
    );
    assert.ok(
      whiteWidth < 350 && whiteHeight > 500,
      `frame=${whiteWidth}x${whiteHeight}`,
    );
    const topColor = pixel(180, 100);
    const bottomColor = pixel(180, 540);
    assert.ok(topColor[2] > topColor[0] * 1.5, `top=${topColor}`);
    assert.ok(bottomColor[0] > bottomColor[2] * 1.5, `bottom=${bottomColor}`);
    const points: Array<[number, number]> = [];
    for (let y = 250; y < 390; y++)
      for (let x = 80; x < 280; x++)
        if (
          pixel(x, y)[1] > 100 &&
          pixel(x, y)[0] < 130 &&
          pixel(x, y)[2] < 130
        )
          points.push([x, y]);
    assert.ok(points.length > 100);
    const width =
      Math.max(...points.map(([x]) => x)) -
      Math.min(...points.map(([x]) => x)) +
      1;
    const height =
      Math.max(...points.map(([, y]) => y)) -
      Math.min(...points.map(([, y]) => y)) +
      1;
    assert.ok(Math.abs(width - height) <= 8, `marker=${width}x${height}`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('cover keeps focused grid points centered, proportional, and edge-to-edge in both profiles', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-cover-'));
  const source = join(directory, 'grid.mp4');
  const leftOutput = join(directory, 'left.mp4');
  const rightOutput = join(directory, 'right.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=red:size=640x360:rate=30,drawbox=x=320:y=0:w=320:h=360:color=blue:t=fill,drawbox=x=108:y=160:w=40:h=40:color=lime:t=fill,drawbox=x=492:y=160:w=40:h=40:color=lime:t=fill',
      '-t',
      '1',
      '-an',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      source,
    ]);
    const renderer = new FfmpegClipRenderer(executor, probe);
    await renderer.render({
      inputPath: source,
      outputPath: leftOutput,
      startMs: 0,
      endMs: 1000,
      profile: 'vertical-360-preview',
      layout: { kind: 'cover', focusX: 0.2, focusY: 0.5, zoom: 1 },
    });
    await renderer.render({
      inputPath: source,
      outputPath: rightOutput,
      startMs: 0,
      endMs: 1000,
      profile: 'vertical-1080-v1',
      layout: { kind: 'cover', focusX: 0.8, focusY: 0.5, zoom: 2 },
    });

    const markerWidths: number[] = [];
    for (const [path, width, height, expectBlue] of [
      [leftOutput, 360, 640, false],
      [rightOutput, 1080, 1920, true],
    ] as const) {
      const frame = await rgbFrame(path, width, height);
      const pixel = (x: number, y: number) => {
        const offset = (y * width + x) * 3;
        return [frame[offset], frame[offset + 1], frame[offset + 2]];
      };
      const center = pixel(width / 2, height / 2);
      assert.ok(
        center[1] > 150 && center[0] < 100 && center[2] < 100,
        `path=${path} center=${center}`,
      );
      const topEdge = pixel(width / 2, 8);
      const bottomEdge = pixel(width / 2, height - 9);
      for (const edge of [topEdge, bottomEdge]) {
        assert.ok(Math.max(...edge) - Math.min(...edge) > 80, `edge=${edge}`);
        assert.ok(edge[2] > edge[0] * 1.5 === expectBlue, `edge=${edge}`);
      }

      const greenPoints: Array<[number, number]> = [];
      for (let y = height * 0.25; y < height * 0.75; y++) {
        for (let x = width * 0.25; x < width * 0.75; x++) {
          const [red, green, blue] = pixel(x, y);
          if (green > 150 && red < 120 && blue < 120) greenPoints.push([x, y]);
        }
      }
      assert.ok(greenPoints.length > 100);
      const bounds = greenPoints.reduce(
        ([minX, minY, maxX, maxY], [x, y]) => [
          Math.min(minX, x),
          Math.min(minY, y),
          Math.max(maxX, x),
          Math.max(maxY, y),
        ],
        [width, height, 0, 0],
      );
      const markerWidth = bounds[2] - bounds[0] + 1;
      const markerHeight = bounds[3] - bounds[1] + 1;
      assert.ok(
        Math.abs(markerWidth - markerHeight) <= 8,
        `marker=${markerWidth}x${markerHeight}`,
      );
      markerWidths.push(markerWidth / width);
    }
    assert.ok(
      Math.abs(markerWidths[1] / markerWidths[0] - 2) < 0.15,
      `normalized marker widths=${markerWidths}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('contain keeps the full frame over a blurred background with one audio stream', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-contain-'));
  const source = join(directory, 'pattern.mp4');
  const output = join(directory, 'contain.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=yellow:s=640x360:r=30,drawbox=x=0:y=0:w=160:h=360:c=red:t=fill,drawbox=x=480:y=0:w=160:h=360:c=blue:t=fill,drawbox=x=314:y=0:w=12:h=360:c=black:t=fill',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-map',
      '2:a:0',
      '-t',
      '0.5',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      source,
    ]);
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 500,
      profile: 'vertical-360-preview',
      layout: {
        kind: 'contain',
        centerX: 0.5,
        centerY: 0.5,
        widthByWidth: 1,
        heightByHeight: 1,
        background: { kind: 'blur' },
      },
    });

    const observed = await probe.probe(output);
    assert.equal(
      observed.streams.filter((stream) => stream.kind === 'audio').length,
      1,
    );
    assert.ok(Math.abs((observed.durationMs ?? 0) - 500) <= 35);
    const frame = await rgbFrame(output, 360, 640);
    const pixel = (x: number, y: number) => {
      const offset = (y * 360 + x) * 3;
      return [frame[offset], frame[offset + 1], frame[offset + 2]];
    };
    const left = pixel(20, 320);
    const right = pixel(339, 320);
    assert.ok(left[0] > 170 && left[2] < 60, `left edge: ${left}`);
    assert.ok(right[2] > 170 && right[0] < 60, `right edge: ${right}`);
    assert.ok(pixel(180, 320).every((channel) => channel < 45));
    for (const y of [8, 632]) {
      const blurred = pixel(180, y);
      assert.ok(blurred[0] > 65 && blurred[1] > 65, `blurred line: ${blurred}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('square keeps its position and changes the visible source with focus', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-square-'));
  const source = join(directory, 'pattern.mp4');
  const executor = new FfmpegExecutor();
  const renderer = new FfmpegClipRenderer(executor, new FfprobeMediaProbe());
  try {
    await executor.run([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=red:s=640x360:r=30,drawbox=x=320:y=0:w=320:h=360:c=blue:t=fill',
      '-t',
      '0.5',
      '-c:v',
      'libx264',
      source,
    ]);
    for (const [profile, width, height, x, y, side, focusX] of [
      ['vertical-360-preview', 360, 640, 30, 120, 300, 0.25],
      ['vertical-1080-v1', 1080, 1920, 90, 360, 900, 0.75],
    ] as const) {
      const output = join(directory, `${profile}.mp4`);
      await renderer.render({
        inputPath: source,
        outputPath: output,
        startMs: 0,
        endMs: 500,
        profile,
        layout: {
          kind: 'square',
          centerX: 0.5,
          centerY: 0.421875,
          sizeByWidth: 5 / 6,
          focusX,
          focusY: 0.5,
          zoom: 1,
          background: { kind: 'solid', color: '#64D200' },
        },
      });
      const frame = await rgbFrame(output, width, height);
      const pixel = (column: number, row: number) => {
        const offset = (row * width + column) * 3;
        return [frame[offset], frame[offset + 1], frame[offset + 2]];
      };
      const cx = x + side / 2;
      const cy = y + side / 2;
      for (const [column, row] of [
        [x - 4, cy],
        [x + side + 4, cy],
        [cx, y - 4],
        [cx, y + side + 4],
      ]) {
        const [red, green, blue] = pixel(column, row);
        assert.ok(green > 150 && red < 130 && blue < 60);
      }
      for (const [column, row] of [
        [x + 4, cy],
        [x + side - 4, cy],
        [cx, y + 4],
        [cx, y + side - 4],
      ]) {
        assert.ok(pixel(column, row)[1] < 60);
      }
      const [red, green, blue] = pixel(cx, cy);
      assert.ok(green < 60);
      assert.ok(focusX < 0.5 ? red > 180 && blue < 60 : blue > 180 && red < 60);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('renders all composition shapes with plain, banner, and insertion layers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-matrix-'));
  const source = join(directory, 'source.mp4');
  const insertion = join(directory, 'insertion.mp4');
  const background = join(directory, 'background.png');
  const banner = join(directory, 'banner.png');
  const captions = join(directory, 'captions.ass');
  const insertionCaptions = join(directory, 'insertion-captions.ass');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  const renderer = new FfmpegClipRenderer(executor, probe);
  const width = 360;
  const height = 640;
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=red:size=640x360:rate=30,drawbox=x=0:y=0:w=320:h=360:color=0x40a020:t=fill',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '2.4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      source,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=blue:size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-t',
      '0.7',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      insertion,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=0x2040e0:size=240x120',
      '-frames:v',
      '1',
      background,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=0xffa020:size=240x120',
      '-frames:v',
      '1',
      banner,
    ]);
    const cues = [
      { startMs: 100, endMs: 1250, text: 'До вставки' },
      { startMs: 1350, endMs: 2400, text: 'После вставки' },
    ];
    await writeFile(captions, generateAss(cues));

    const shapes = [
      { kind: 'cover' as const, focusX: 0.5, focusY: 0.5, zoom: 1 },
      {
        kind: 'contain' as const,
        centerX: 0.5,
        centerY: 0.5,
        widthByWidth: 0.8,
        heightByHeight: 0.8,
        background: {
          kind: 'image' as const,
          artifactId: 'generated-background',
          sha256: 'a'.repeat(64),
          fit: 'cover' as const,
          focusX: 0.5,
          focusY: 0.5,
        },
      },
      {
        kind: 'square' as const,
        centerX: 0.5,
        centerY: 0.5,
        sizeByWidth: 0.8,
        focusX: 0.5,
        focusY: 0.5,
        zoom: 1,
        background: { kind: 'solid' as const, color: '#202020' },
      },
      {
        kind: 'circle' as const,
        centerX: 0.5,
        centerY: 0.5,
        sizeByWidth: 0.8,
        focusX: 0.5,
        focusY: 0.5,
        zoom: 1,
        background: { kind: 'blur' as const },
      },
    ];
    const insertMap = buildInsertMap(
      { artifactId: 'source', startMs: 0, endMs: 2400, punchlineMs: 1800 },
      { artifactId: 'insert', startMs: 0, endMs: 700, leadMs: 500 },
    );
    const projected = projectInsertCaptions(cues, insertMap, false);
    assert.deepEqual(projected.conflicts, []);
    await writeFile(insertionCaptions, generateAss(projected.cues));

    const videoBanner = join(directory, 'banner.mp4');
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=0xffa020:size=240x120:rate=30:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      videoBanner,
    ]);
    for (const mediaKind of ['png', 'video'] as const) {
      const combinedOutput = join(
        directory,
        `square-with-${mediaKind}-and-midroll.mp4`,
      );
      await renderer.render({
        inputPath: source,
        outputPath: combinedOutput,
        startMs: 0,
        endMs: 2400,
        profile: 'vertical-360-preview',
        layout: shapes[2],
        subtitlePath: insertionCaptions,
        banner: {
          inputPath: mediaKind === 'png' ? banner : videoBanner,
          streamIndex: 0,
          interval: { startMs: 800, endMs: 2400 },
          ...(mediaKind === 'video'
            ? {
                video: { startMs: 0 },
              }
            : {}),
          rect: { x: 360, y: 840, width: 360, height: 240 },
        },
        insertion: {
          inputPath: insertion,
          streamIndex: 0,
          audio: 'source',
          map: insertMap,
          fit: 'contain',
          overlayRect: { x: 90, y: 480, width: 900, height: 960 },
        },
      });
      const bannerOffset = (300 * width + 180) * 3;
      for (const time of [1.1, 1.65, 2.15]) {
        const { [bannerOffset]: red, [bannerOffset + 1]: green } =
          await rgbFrame(combinedOutput, width, height, time);
        assert.ok(
          red > 220 && green > 100,
          `${mediaKind} banner visible at ${time}s`,
        );
      }
      const during = await rgbFrame(combinedOutput, width, height, 1.65);
      const midrollOffset = (300 * width + 100) * 3;
      assert.ok(during[midrollOffset + 2] > 170 && during[midrollOffset] < 60);
      const outsideInsert = (60 * width + 180) * 3;
      assert.ok(
        during
          .subarray(outsideInsert, outsideInsert + 3)
          .every((value) => value < 40),
      );
    }

    for (const shape of shapes) {
      for (const variant of ['plain', 'banner', 'insertion'] as const) {
        const output = join(directory, `${shape.kind}-${variant}.mp4`);
        await renderer.render({
          inputPath: source,
          outputPath: output,
          startMs: 0,
          endMs: 2400,
          profile: 'vertical-360-preview',
          layout: shape,
          subtitlePath: variant === 'insertion' ? insertionCaptions : captions,
          ...(shape.kind === 'contain'
            ? {
                background: {
                  inputPath: background,
                  streamIndex: 0,
                  kind: 'image' as const,
                  fit: 'cover' as const,
                  focusX: 0.5,
                  focusY: 0.5,
                },
              }
            : {}),
          ...(variant === 'banner'
            ? {
                banner: {
                  inputPath: banner,
                  streamIndex: 0,
                  interval: { startMs: 800, endMs: 1600 },
                  rect: { x: 360, y: 840, width: 360, height: 240 },
                },
              }
            : {}),
          ...(variant === 'insertion'
            ? {
                insertion: {
                  inputPath: insertion,
                  streamIndex: 0,
                  audio: 'source' as const,
                  map: insertMap,
                },
              }
            : {}),
        });

        const media = await probe.probe(output);
        assert.equal(
          media.streams.filter((stream) => stream.kind === 'video').length,
          1,
        );
        assert.equal(
          media.streams.filter((stream) => stream.kind === 'audio').length,
          1,
        );
        assert.ok(
          Math.abs(
            (media.durationMs ?? 0) - (variant === 'insertion' ? 3100 : 2400),
          ) <= 100,
        );
        if (variant === 'insertion') {
          const video = media.streams.find((stream) => stream.kind === 'video');
          assert.equal(video?.frameRate, 30);
          assert.equal(
            video.durationMs,
            3100,
            `${shape.kind} insertion frames`,
          );
        }

        const decode = await runBoundedProcess(
          'ffmpeg',
          ['-v', 'error', '-i', output, '-f', 'null', '-'],
          {
            maxStdoutBytes: 64 * 1024,
            maxStderrBytes: 64 * 1024,
            timeoutMs: 30_000,
          },
        );
        assert.equal(
          decode.code,
          0,
          `${shape.kind}/${variant}: ${decode.stderr}`,
        );

        const sampleTimes =
          variant === 'insertion' ? [0.35, 1.65, 2.85] : [0.35, 1.15, 2.05];
        const frames = await Promise.all(
          sampleTimes.map((seconds) =>
            rgbFrame(output, width, height, seconds),
          ),
        );
        const centerRgb = (frame: Buffer) => {
          const offset = (320 * width + 180) * 3;
          return [...frame.subarray(offset, offset + 3)];
        };
        if (variant === 'insertion') {
          const middle = centerRgb(frames[1]);
          assert.ok(
            middle[2] > middle[0] * 1.5,
            `${shape.kind} insertion center=${middle}`,
          );
          const before = centerRgb(frames[0]);
          const after = centerRgb(frames[2]);
          assert.ok(
            before[0] > before[2] * 1.4 && after[0] > after[2] * 1.4,
            `${shape.kind} main frames before=${before} after=${after}`,
          );
        } else if (variant === 'banner') {
          const bannerPixel = (frame: Buffer) => {
            const offset = (300 * width + 180) * 3;
            return [...frame.subarray(offset, offset + 3)];
          };
          const before = bannerPixel(frames[0]);
          const during = bannerPixel(frames[1]);
          const after = bannerPixel(frames[2]);
          assert.ok(
            during[0] > during[1] * 1.25,
            `${shape.kind} banner pixel=${during}`,
          );
          assert.ok(
            Math.abs(before[0] - after[0]) < 30 && before[0] < during[0] - 25,
            `${shape.kind} banner edges before=${before} after=${after} during=${during}`,
          );
        } else {
          const mainFrames = frames.map(centerRgb);
          assert.ok(
            mainFrames.every((main) => main[0] > main[2] * 1.4),
            `${shape.kind} plain frames=${JSON.stringify(mainFrames)}`,
          );
          assert.ok(
            mainFrames.every(
              (main) => Math.abs(main[0] - mainFrames[0][0]) < 30,
            ),
            `${shape.kind} plain frame changed=${JSON.stringify(mainFrames)}`,
          );
        }
        if (shape.kind === 'contain') {
          const backgroundPixel = frames[0][(20 * width + 180) * 3 + 2];
          assert.ok(
            backgroundPixel > 120,
            `${shape.kind} generated image background blue=${backgroundPixel}`,
          );
        }

        const observedFrequencies: number[] = [];
        for (const seconds of sampleTimes) {
          const audio = await runBoundedProcess(
            'ffmpeg',
            [
              '-v',
              'error',
              '-ss',
              String(seconds),
              '-i',
              output,
              '-map',
              '0:a:0',
              '-t',
              '0.12',
              '-ac',
              '1',
              '-ar',
              '48000',
              '-f',
              'f32le',
              'pipe:1',
            ],
            { maxStdoutBytes: 128 * 1024, maxStderrBytes: 64 * 1024 },
          );
          assert.equal(audio.code, 0, audio.stderr);
          const samples = new Float32Array(
            audio.stdout.buffer,
            audio.stdout.byteOffset,
            Math.floor(audio.stdout.byteLength / 4),
          );
          const crossings = samples
            .slice(1)
            .reduce(
              (count, value, index) =>
                count + (value * samples[index] < 0 ? 1 : 0),
              0,
            );
          observedFrequencies.push(crossings / ((2 * samples.length) / 48_000));
        }
        const expectedFrequencies =
          variant === 'insertion' ? [440, 880, 440] : [440, 440, 440];
        for (const [index, frequency] of observedFrequencies.entries())
          assert.ok(
            Math.abs(frequency - expectedFrequencies[index]) < 130,
            `${shape.kind}/${variant} audio frequencies=${JSON.stringify(observedFrequencies)}`,
          );
        for (const [index, frame] of frames.entries()) {
          const captionRegion = frame.subarray(
            500 * width * 3,
            620 * width * 3,
          );
          let whitePixels = 0;
          for (let offset = 0; offset < captionRegion.length; offset += 3) {
            if (
              captionRegion[offset] > 170 &&
              captionRegion[offset + 1] > 170 &&
              captionRegion[offset + 2] > 170
            )
              whitePixels += 1;
          }
          const message = `${shape.kind}/${variant} subtitle pixels at ${sampleTimes[index]}s: ${whitePixels}`;
          if (variant === 'insertion' && index === 1) {
            assert.equal(whitePixels, 0, message);
          } else {
            assert.ok(whitePixels > 20, message);
          }
        }
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('circle preserves the background in corners and a smooth, equal diameter', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-circle-'));
  const source = join(directory, 'pattern.mp4');
  const output = join(directory, 'circle.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=white:s=640x360:r=30',
      '-t',
      '0.5',
      '-c:v',
      'libx264',
      source,
    ]);
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 500,
      profile: 'vertical-1080-v1',
      layout: {
        kind: 'circle',
        centerX: 0.5,
        centerY: 0.421875,
        sizeByWidth: 5 / 6,
        focusX: 0.5,
        focusY: 0.5,
        zoom: 1,
        background: { kind: 'solid', color: '#FF00FF' },
      },
    });

    const frame = await rgbFrame(output, 1080, 1920, 0.3);
    const pixel = (column: number, row: number) => {
      const offset = (row * 1080 + column) * 3;
      return [frame[offset], frame[offset + 1], frame[offset + 2]];
    };
    for (const [column, row] of [
      [100, 370],
      [979, 370],
      [100, 1249],
      [979, 1249],
    ]) {
      const [red, green, blue] = pixel(column, row);
      assert.ok(red > 220 && green < 40 && blue > 220);
    }
    const diameter = (length: number, axis: 'x' | 'y') => {
      let count = 0;
      for (let point = 0; point < length; point++) {
        const [red, green, blue] =
          axis === 'x' ? pixel(point, 809) : pixel(539, point);
        assert.ok(red > 210 && blue > 210, 'dark edge on circle');
        if (green > 190) count++;
      }
      return count;
    };
    assert.deepEqual([diameter(1080, 'x'), diameter(1920, 'y')], [900, 900]);
    assert.ok(pixel(539, 809).every((channel) => channel > 235));
    const diagonalEdge = Array.from({ length: 5 }, (_, dx) =>
      Array.from({ length: 5 }, (_, dy) => pixel(855 + dx, 1125 + dy)),
    ).flat();
    assert.ok(
      diagonalEdge.some(
        ([red, green, blue]) =>
          red > 210 && green > 30 && green < 220 && blue > 210,
      ),
      `no blended diagonal edge: ${JSON.stringify(diagonalEdge)}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('renders the supplied image as a looping background for the full output', {
  skip: !process.env.TEST_BACKGROUND_IMAGE,
  timeout: 120_000,
}, async () => {
  const backgroundImage = process.env.TEST_BACKGROUND_IMAGE;
  if (!backgroundImage) throw new Error('TEST_BACKGROUND_IMAGE required');
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-real-background-'));
  const source = join(directory, 'source.mp4');
  const output = join(directory, 'image-background.mp4');
  const executor = new FfmpegExecutor();
  const probeService = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '1.5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      source,
    ]);
    await new FfmpegClipRenderer(executor, probeService).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 1500,
      profile: 'vertical-360-preview',
      layout: {
        kind: 'contain',
        centerX: 0.5,
        centerY: 0.5,
        widthByWidth: 0.82,
        heightByHeight: 0.82,
        background: {
          kind: 'image',
          artifactId: 'supplied-background',
          sha256:
            '9d394ac43bb35620b06b780a2c806212948146aee3d0392b2a4b1ef4fc9775ae',
          fit: 'cover',
          focusX: 0.5,
          focusY: 0.5,
        },
      },
      background: {
        inputPath: backgroundImage,
        streamIndex: 0,
        kind: 'image',
        fit: 'cover',
        focusX: 0.5,
        focusY: 0.5,
      },
    });

    const outputProbe = await probeService.probe(output);
    assert.deepEqual(
      outputProbe.streams
        .filter(({ kind }) => kind === 'video')
        .map(({ width, height, frameRate }) => ({ width, height, frameRate })),
      [{ width: 360, height: 640, frameRate: 30 }],
    );
    assert.equal(
      outputProbe.streams.filter(({ kind }) => kind === 'audio').length,
      1,
    );
    assert.ok(Math.abs((outputProbe.durationMs ?? 0) - 1500) <= 80);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('loops a video background, ignores its audio, and rejects an uncovered tail', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-video-background-'));
  const source = join(directory, 'source.mp4');
  const background = join(directory, 'background.mp4');
  const output = join(directory, 'output.mp4');
  const executor = new FfmpegExecutor();
  const probeService = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x180:rate=30',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      source,
    ]);
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=green:size=160x90:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-t',
      '1.2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      background,
    ]);
    const renderer = new FfmpegClipRenderer(executor, probeService);
    const layout = {
      kind: 'contain' as const,
      centerX: 0.5,
      centerY: 0.5,
      widthByWidth: 0.82,
      heightByHeight: 0.82,
      background: {
        kind: 'video' as const,
        artifactId: 'background',
        sha256: 'a'.repeat(64),
        fit: 'cover' as const,
        focusX: 0.5,
        focusY: 0.5,
        startMs: 100,
        loop: true,
      },
    };
    await renderer.render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 1500,
      profile: 'vertical-360-preview',
      layout,
      background: {
        inputPath: background,
        streamIndex: 0,
        kind: 'video',
        fit: 'cover',
        focusX: 0.5,
        focusY: 0.5,
        startMs: 100,
        loop: true,
      },
    });

    const outputProbe = await probeService.probe(output);
    assert.equal(
      outputProbe.streams.filter(({ kind }) => kind === 'audio').length,
      1,
    );
    assert.ok(Math.abs((outputProbe.durationMs ?? 0) - 1500) <= 80);
    const volume = await runBoundedProcess(
      'ffmpeg',
      [
        '-hide_banner',
        '-nostats',
        '-i',
        output,
        '-map',
        '0:a:0',
        '-af',
        'volumedetect',
        '-f',
        'null',
        '-',
      ],
      { maxStdoutBytes: 1024 * 1024, maxStderrBytes: 64 * 1024 },
    );
    assert.equal(volume.code, 0, volume.stderr);
    const maxVolume = volume.stderr.match(/max_volume:\s+(-?[\d.]+|-inf)\s+dB/);
    assert.ok(maxVolume, 'ffmpeg must report max_volume');
    if (maxVolume[1] !== '-inf') assert.ok(Number(maxVolume[1]) < -40);

    await assert.rejects(
      () =>
        renderer.render({
          inputPath: source,
          outputPath: join(directory, 'short.mp4'),
          startMs: 0,
          endMs: 1500,
          profile: 'vertical-360-preview',
          layout: {
            ...layout,
            background: { ...layout.background, startMs: 600, loop: false },
          },
          background: {
            inputPath: background,
            streamIndex: 0,
            kind: 'video',
            fit: 'cover',
            focusX: 0.5,
            focusY: 0.5,
            startMs: 600,
            loop: false,
          },
        }),
      /BACKGROUND_VIDEO_TOO_SHORT/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('adds a silent AAC track when the source has no audio', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-silent-'));
  const source = join(directory, 'source.mp4');
  const output = join(directory, 'output.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=black:size=160x90:rate=30',
      '-t',
      '1',
      '-an',
      '-c:v',
      'libx264',
      source,
    ]);
    await new FfmpegClipRenderer(executor, probe).render({
      inputPath: source,
      outputPath: output,
      startMs: 0,
      endMs: 1000,
    });
    const audio = (await probe.probe(output)).streams.find(
      (stream) => stream.kind === 'audio',
    );
    assert.equal(audio?.codec, 'aac');
    assert.equal(audio?.sampleRate, 48000);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('burns Cyrillic ASS only inside its interval and leaves disabled render clean', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-captions-'));
  const source = join(directory, 'source.mp4');
  const subtitlePath = join(directory, 'captions.ass');
  const captioned = join(directory, 'captioned.mp4');
  const plain = join(directory, 'plain.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  try {
    await executor.run([
      '-hide_banner',
      '-nostdin',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=black:size=160x90:rate=30:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      source,
    ]);
    await writeFile(
      subtitlePath,
      generateAss(
        [{ startMs: 500, endMs: 1_500, text: 'Привет, мир!' }],
        resolveCaptionStyle({
          fontId: 'lato',
          fontSize: 72,
          wordHighlight: true,
        }),
        [
          [
            { startMs: 500, endMs: 950, text: 'Привет,' },
            { startMs: 950, endMs: 1_500, text: 'мир!' },
          ],
        ],
      ),
    );
    const renderer = new FfmpegClipRenderer(executor, probe);
    await renderer.render({
      inputPath: source,
      outputPath: captioned,
      startMs: 0,
      endMs: 2_000,
      profile: 'vertical-360-preview',
      subtitlePath,
    });
    await renderer.render({
      inputPath: source,
      outputPath: plain,
      startMs: 0,
      endMs: 2_000,
      profile: 'vertical-360-preview',
    });

    const insideCaption = await grayFrame(captioned, 30, 360, 640);
    const insidePlain = await grayFrame(plain, 30, 360, 640);
    const beforeCaption = await grayFrame(captioned, 3, 360, 640);
    const afterCaption = await grayFrame(captioned, 57, 360, 640);
    assert.ok(
      brightPixels(insideCaption) > 100,
      `caption pixels=${brightPixels(insideCaption)}`,
    );
    assert.equal(brightPixels(insidePlain), 0);
    assert.ok(
      brightPixels(beforeCaption) < 10,
      `captions visible before cue: ${brightPixels(beforeCaption)}`,
    );
    assert.ok(
      brightPixels(afterCaption) < 10,
      `captions visible after cue: ${brightPixels(afterCaption)}`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('keeps pitch and speed independent and reuses the saved picture variation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clipflow-render-variation-'));
  const source = join(directory, 'source.mp4');
  const executor = new FfmpegExecutor();
  const probe = new FfprobeMediaProbe();
  const renderer = new FfmpegClipRenderer(executor, probe);
  try {
    await executor.run([
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=480x270:rate=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-t',
      '3',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      source,
    ]);
    const results: Buffer[] = [];
    for (const [index, speed, pitchSemitones, seed] of [
      [0, 1, 0, 42],
      [1, 1, 0, 42],
      [2, 1, 0, 43],
      [3, 0.95, 1, 42],
      [4, 1.05, -0.6, 42],
      [5, 1, 0.5, 42],
    ] as const) {
      const outputPath = join(directory, `output-${index}.mp4`);
      await renderer.render({
        inputPath: source,
        outputPath,
        startMs: 200,
        endMs: 2600,
        profile: 'vertical-360-preview',
        ...(index >= 3
          ? {
              playback: {
                speed,
                pitchSemitones,
                ...(index >= 4 ? { audioProfile: 'room-v1' } : {}),
              },
            }
          : {}),
        videoVariation: {
          seed,
          brightness: 0.008,
          contrast: 1,
          saturation: 1,
          noise: 2,
        },
      });
      const observed = await probe.probe(outputPath);
      const duration = 2400 / speed;
      const video = observed.streams.find((stream) => stream.kind === 'video');
      const audio = observed.streams.find((stream) => stream.kind === 'audio');
      assert.ok(Math.abs((video?.durationMs ?? 0) - duration) <= 35);
      assert.ok(Math.abs((audio?.durationMs ?? 0) - duration) <= 35);
      if (index < 3) {
        results.push(await grayFrame(outputPath, 20, 360, 640));
        continue;
      }
      const pcm = await runBoundedProcess(
        'ffmpeg',
        [
          '-v',
          'error',
          '-i',
          outputPath,
          '-ss',
          '0.5',
          '-t',
          '1',
          '-map',
          '0:a:0',
          '-ac',
          '1',
          '-ar',
          '48000',
          '-f',
          's16le',
          'pipe:1',
        ],
        { maxStdoutBytes: 100_000, maxStderrBytes: 4096 },
      );
      assert.equal(pcm.code, 0, pcm.stderr);
      let risingCrossings = 0;
      for (let offset = 2; offset < pcm.stdout.length; offset += 2)
        if (
          pcm.stdout.readInt16LE(offset - 2) <= 0 &&
          pcm.stdout.readInt16LE(offset) > 0
        )
          risingCrossings++;
      assert.ok(
        Math.abs(risingCrossings - 440 * 2 ** (pitchSemitones / 12)) <= 3,
        `observed ${risingCrossings} Hz at speed ${speed}`,
      );
    }
    assert.deepEqual(results[0], results[1]);
    assert.notDeepEqual(results[1], results[2]);
    const playback = {
      speed: 0.95,
      pitchSemitones: 0.6,
      audioProfile: 'room-v1',
    } as const;
    const sourceMap = buildInsertMap(
      { artifactId: 'source', startMs: 200, endMs: 2600, punchlineMs: 1800 },
      { artifactId: 'insert', startMs: 0, endMs: 700, leadMs: 500 },
    );
    const map = retimeInsertMap(sourceMap, playback.speed);
    const insert = map.spans[1];
    assert.equal(insert.outputEndMs - insert.outputStartMs, 700);
    const insertFile = join(directory, 'insert.mp4');
    await copyFile(source, insertFile);
    const styled = join(directory, 'retimed-insert.mp4');
    const subtitles = join(directory, 'retimed-insert.ass');
    const cueStart = map.spans[2].outputStartMs + 100;
    await writeFile(
      subtitles,
      generateAss(
        [{ text: 'Титр', startMs: cueStart, endMs: cueStart + 400 }],
        {
          fontId: 'dejavu-sans',
          fontSize: 64,
          anchorX: 0.3,
          anchorY: 0.55,
          singleWord: true,
        },
        [[{ text: 'Титр', startMs: cueStart, endMs: cueStart + 400 }]],
      ),
    );
    const timing = await renderer.render({
      inputPath: source,
      outputPath: styled,
      startMs: 200,
      endMs: 2600,
      profile: 'vertical-360-preview',
      subtitlePath: subtitles,
      playback,
      videoVariation: {
        seed: 42,
        brightness: 0,
        contrast: 1,
        saturation: 1,
        noise: 2,
      },
      insertion: {
        inputPath: insertFile,
        streamIndex: 0,
        audio: 'source',
        map,
      },
    });
    assert.ok(timing);
    assert.ok(
      Math.abs(((timing.exitFrame - timing.entryFrame) * 1000) / 30 - 700) <=
        34,
    );
    const observed = await probe.probe(styled);
    assert.ok(
      Math.abs((observed.durationMs ?? 0) - map.outputDurationMs) <= 35,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

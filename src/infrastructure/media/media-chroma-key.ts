import type { MediaChromaKeyInput } from '../../modules/sources/media-catalog.js';
import {
  type NormalizedMediaProbe,
  primaryVideo,
  videoTimelineEndMs,
} from '../../modules/sources/media-probe.js';
import type { ObjectMaterializer } from '../../modules/sources/object-materializer.js';
import type { FfmpegExecutor } from './ffmpeg-executor.js';

const SIZE = 72;
const BORDER = 6;
const COLOR_RADIUS = 29;
type Rgb = [number, number, number];

function distance(a: Rgb, b: Rgb): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function average(colors: readonly Rgb[]): Rgb {
  const sum = colors.reduce<Rgb>(
    ([r, g, b], pixel) => [r + pixel[0], g + pixel[1], b + pixel[2]],
    [0, 0, 0],
  );
  return [sum[0], sum[1], sum[2]].map((value) =>
    Math.round(value / colors.length),
  ) as Rgb;
}

function frameColor(frame: Uint8Array): Rgb | null {
  if (frame.length !== SIZE * SIZE * 4) return null;
  const edges: Rgb[][] = [[], [], [], []];
  const histogram = new Map<number, Rgb[]>();
  let borderPixels = 0;
  let transparent = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const edge =
        y < BORDER
          ? 0
          : y >= SIZE - BORDER
            ? 1
            : x < BORDER
              ? 2
              : x >= SIZE - BORDER
                ? 3
                : -1;
      if (edge === -1) continue;
      borderPixels++;
      const offset = (y * SIZE + x) * 4;
      if (frame[offset + 3] < 245) {
        transparent++;
        continue;
      }
      const color: Rgb = [frame[offset], frame[offset + 1], frame[offset + 2]];
      edges[edge].push(color);
      const brightest = Math.max(...color);
      if (brightest < 80 || brightest - Math.min(...color) < 55) continue;
      const key =
        ((color[0] >> 4) << 8) | ((color[1] >> 4) << 4) | (color[2] >> 4);
      const bucket = histogram.get(key);
      if (bucket) bucket.push(color);
      else histogram.set(key, [color]);
    }
  }
  if (transparent > borderPixels * 0.1 || !histogram.size) return null;
  const bucket = [...histogram.values()].sort((a, b) => b.length - a.length)[0];
  const dominant = average(bucket);
  const matches = edges.map((pixels) =>
    pixels.filter((color) => distance(color, dominant) <= COLOR_RADIUS),
  );
  const matching = matches.flat();
  if (
    matching.length < borderPixels * 0.68 ||
    matches.filter((pixels, edge) => pixels.length >= edges[edge].length * 0.6)
      .length < 3
  )
    return null;
  return average(matching);
}

export function chromaKeyColor(frames: readonly Uint8Array[]): string | null {
  const colors = frames.map(frameColor).filter((color) => color !== null);
  const minimum = frames.length === 1 ? 1 : Math.floor(frames.length / 2) + 1;
  for (const color of colors) {
    const matching = colors.filter(
      (other) => distance(other, color) <= COLOR_RADIUS,
    );
    if (matching.length >= minimum)
      return `#${average(matching)
        .map((channel) => channel.toString(16).padStart(2, '0'))
        .join('')}`;
  }
  return null;
}

export class MediaChromaKeyDetector {
  constructor(
    private readonly materializer: ObjectMaterializer,
    private readonly ffmpeg: Pick<FfmpegExecutor, 'run'>,
  ) {}

  async detect(
    media: MediaChromaKeyInput,
    signal: AbortSignal,
  ): Promise<string | null> {
    const video = media.link.role === 'video';
    const probe = media.link.metadata.probe as NormalizedMediaProbe | undefined;
    const stream = primaryVideo(probe);
    const durationMs = videoTimelineEndMs(probe);
    const positions = video
      ? durationMs
        ? [0.08, 0.33, 0.58, 0.8].map((fraction) => durationMs * fraction)
        : [0, 250, 750, 1250]
      : [0];
    const inputPath = await this.materializer.materialize(
      media.artifact,
      signal,
    );
    const frames = [];
    for (const position of positions) {
      const result = await this.ffmpeg.run(
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-threads',
          '1',
          '-filter_threads',
          '1',
          ...(video ? ['-ss', (position / 1000).toFixed(3)] : []),
          '-i',
          inputPath,
          '-map',
          stream ? `0:${stream.index}` : '0:v:0',
          '-vf',
          `scale=${SIZE}:${SIZE}:flags=area,format=rgba`,
          '-frames:v',
          '1',
          '-an',
          '-sn',
          '-dn',
          '-threads',
          '1',
          '-f',
          'rawvideo',
          'pipe:1',
        ],
        { signal, resourcePath: inputPath },
      );
      frames.push(result.stdout);
    }
    return chromaKeyColor(frames);
  }
}

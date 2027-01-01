import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  type AudioInterval,
  type AudioMixSpec,
  type DuckingSpec,
  type MusicTrack,
  type SourceTrackMix,
  validateAudioMixSpec,
} from '../../modules/catalog/audio-mix.js';
import type { MediaProbe } from '../../modules/sources/media-probe.js';
import {
  getDefaultMediaResourceManager,
  type MediaResourceManager,
} from '../process/media-resources.js';
import {
  type FfmpegExecutionOptions,
  FfmpegExecutionError,
  FfmpegExecutor,
} from './ffmpeg-executor.js';
import { FfprobeMediaProbe } from './ffprobe-media-probe.js';

// The executor turns a validated AudioMixSpec into one deterministic FFmpeg run.
// It never accepts a raw filter graph: callers pass the closed mix contract, and
// unknown operations are rejected before any process starts.
export const AUDIO_MIX_SAMPLE_RATE = 48_000;
const SAMPLES_PER_MS = AUDIO_MIX_SAMPLE_RATE / 1000;
export const AUDIO_MIX_CHANNELS = 2;
export const AUDIO_MIX_OUTPUT_FORMAT = 'wav';
export const AUDIO_MIX_OUTPUT_CODEC = 'pcm_s16le';
export const AUDIO_MIX_DEFAULT_TOLERANCE_MS = 100;
// A peak at or above this level indicates samples may have hit full scale.
export const AUDIO_PEAK_OVERLOAD_DB = -0.1;
// A whole-track mean at or below this level is treated as unexpected silence.
export const AUDIO_SILENCE_FLOOR_DB = -80;
// Provisional normalization profile. The exact target is calibrated against
// control recordings before final acceptance, but the graph stays deterministic.
export const AUDIO_NORMALIZE_PROFILE = 'dynaudnorm-f150-v1';
const DUCKING_MAX_RATIO = 20;

export type AudioMixErrorCode =
  | 'AUDIO_MIX_INVALID_REQUEST'
  | 'SOURCE_AUDIO_MISSING'
  | 'MUSIC_INPUT_MISSING'
  | 'MUSIC_INPUT_UNEXPECTED'
  | 'MUSIC_MATERIAL_MISMATCH'
  | 'FFMPEG_FAILED'
  | 'ABORTED'
  | 'TIMEOUT';

export class AudioMixError extends Error {
  constructor(
    readonly code: AudioMixErrorCode,
    message: string = code,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'AudioMixError';
  }
}

export type AudioMixFindingCode =
  'DURATION_MISMATCH' | 'PEAK_OVERLOAD' | 'UNEXPECTED_SILENCE';

export interface AudioMixFinding {
  readonly code: AudioMixFindingCode;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

export interface AudioMixReport {
  readonly outputPath: string;
  readonly expectedDurationMs: number;
  readonly observedDurationMs: number | null;
  readonly peakDb: number | null;
  readonly silent: boolean;
  readonly passed: boolean;
  readonly findings: readonly AudioMixFinding[];
}

export interface AudioMixSourceRequest {
  readonly inputPath: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface AudioMixRequest {
  readonly source: AudioMixSourceRequest;
  readonly outputPath: string;
  // Validated against the closed AudioMixSpec contract inside the executor.
  readonly spec: unknown;
  // Required when spec.music is set; the digest must match spec.music.sha256.
  readonly musicPath?: string;
  readonly musicPause?: AudioInterval;
  readonly durationToleranceMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AudioMixGraph {
  readonly filterComplex: string;
  readonly outputLabel: string;
  readonly durationMs: number;
}

export interface FfmpegRunner {
  run(
    args: readonly string[],
    options?: FfmpegExecutionOptions,
  ): Promise<unknown>;
}

interface ParsedAudioMixRequest extends AudioMixSourceRequest {
  readonly outputPath: string;
  readonly spec: AudioMixSpec;
  readonly musicPath: string | undefined;
  readonly musicPause: AudioInterval | undefined;
  readonly durationToleranceMs: number;
  readonly timeoutMs: number | undefined;
  readonly signal: AbortSignal | undefined;
}

function formatSeconds(ms: number): string {
  return (ms / 1000).toString();
}

function formatDb(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : String(Number(value.toFixed(3)));
}

function linearGainFromDb(db: number): number {
  return Number((10 ** (db / 20)).toFixed(6));
}

// The requested reduction is realized through the compressor ratio. A stronger
// explicit ratio wins, so reductionDb acts as a lower bound on ducking depth.
function duckingRatio(ducking: DuckingSpec): number {
  const span = Math.abs(ducking.thresholdDb);
  if (span <= 0 || ducking.reductionDb <= 0) return clampRatio(ducking.ratio);
  if (ducking.reductionDb >= span) return DUCKING_MAX_RATIO;
  const derived = span / (span - ducking.reductionDb);
  return clampRatio(Math.max(ducking.ratio, derived));
}

function clampRatio(ratio: number): number {
  return Math.min(DUCKING_MAX_RATIO, Math.max(1, ratio));
}

function streamFormat(): string {
  return `aformat=sample_fmts=fltp:sample_rates=${AUDIO_MIX_SAMPLE_RATE}:channel_layouts=stereo`;
}

function sourceTrackFilters(source: SourceTrackMix): string[] {
  const filters: string[] = [];
  if (source.normalize) filters.push(`dynaudnorm=f=150:g=11:p=0.95`);
  if (source.gainDb !== 0) filters.push(`volume=${formatDb(source.gainDb)}dB`);
  for (const change of source.levelChanges) {
    filters.push(
      `volume=volume=${formatDb(change.gainDb)}dB:enable='between(t,${formatSeconds(change.startMs)},${formatSeconds(change.endMs)})'`,
    );
  }
  for (const mute of source.muteIntervals) {
    filters.push(
      `volume=volume=0:enable='between(t,${formatSeconds(mute.startMs)},${formatSeconds(mute.endMs)})'`,
    );
  }
  for (const fade of source.fades) {
    filters.push(
      `afade=t=${fade.direction}:st=${formatSeconds(fade.startMs)}:d=${formatSeconds(fade.endMs - fade.startMs)}`,
    );
  }
  return filters;
}

function musicTrackFilters(music: MusicTrack, durationMs: number): string[] {
  const filters: string[] = [];
  if (music.gainDb !== 0) filters.push(`volume=${formatDb(music.gainDb)}dB`);
  if (music.offsetMs > 0) filters.push(`adelay=delays=${music.offsetMs}:all=1`);
  filters.push(`atrim=0:${formatSeconds(durationMs)}`, 'asetpts=PTS-STARTPTS');
  return filters;
}

function musicTrackSegments(
  music: MusicTrack,
  durationMs: number,
  pause?: AudioInterval,
): string[] {
  if (!pause) {
    const chain = [...musicTrackFilters(music, durationMs), streamFormat()];
    return [`[1:a:0]${chain.join(',')}[music]`];
  }
  const musicDurationMs = durationMs - (pause.endMs - pause.startMs);
  const musicSamples = musicDurationMs * SAMPLES_PER_MS;
  const beforeSamples = pause.startMs * SAMPLES_PER_MS;
  const pauseSamples = (pause.endMs - pause.startMs) * SAMPLES_PER_MS;
  // Project the requested start from the output timeline onto the music track.
  const offsetMs =
    music.offsetMs -
    Math.max(0, Math.min(music.offsetMs, pause.endMs) - pause.startMs);
  const chain = [
    streamFormat(),
    ...musicTrackFilters({ ...music, offsetMs }, musicDurationMs),
    `apad=whole_len=${musicSamples}`,
  ];
  return [
    `[1:a:0]${chain.join(',')},asplit=2[musicBeforeSource][musicAfterSource]`,
    `[musicBeforeSource]atrim=end_sample=${beforeSamples},asetpts=N/SR/TB[musicBefore]`,
    `anullsrc=r=${AUDIO_MIX_SAMPLE_RATE}:cl=stereo,atrim=end_sample=${pauseSamples},${streamFormat()}[musicSilence]`,
    `[musicAfterSource]atrim=start_sample=${beforeSamples}:end_sample=${musicSamples},asetpts=N/SR/TB[musicAfter]`,
    '[musicBefore][musicSilence][musicAfter]concat=n=3:v=0:a=1[music]',
  ];
}

function duckingFilter(ducking: DuckingSpec): string {
  return [
    `sidechaincompress=threshold=${linearGainFromDb(ducking.thresholdDb)}`,
    `ratio=${duckingRatio(ducking)}`,
    `attack=${ducking.attackMs}`,
    `release=${ducking.releaseMs}`,
    'makeup=1',
  ].join(':');
}

// Builds the deterministic filter graph for a validated spec. The main track is
// the result-timeline audio of the source window; the music is delayed, looped
// by the caller's input flags, and ducked against the processed main track.
export function buildAudioMixGraph(
  spec: AudioMixSpec,
  sourceStartMs: number,
  sourceEndMs: number,
  musicPause?: AudioInterval,
): AudioMixGraph {
  const durationMs = sourceEndMs - sourceStartMs;
  const mainChain = [
    `atrim=start=${formatSeconds(sourceStartMs)}:end=${formatSeconds(sourceEndMs)}`,
    'asetpts=PTS-STARTPTS',
    ...sourceTrackFilters(spec.source),
    streamFormat(),
  ].join(',');
  const segments: string[] = [`[0:a:0]${mainChain}[main]`];
  if (!spec.music) {
    segments.push('[main]anull[aout]');
    return {
      filterComplex: segments.join(';'),
      outputLabel: '[aout]',
      durationMs,
    };
  }
  segments.push(...musicTrackSegments(spec.music, durationMs, musicPause));
  if (spec.music.ducking) {
    // The sidechain and the mix both read the processed main track, so split it.
    segments.push('[main]asplit=2[mainMix][mainSide]');
    segments.push(
      `[music][mainSide]${duckingFilter(spec.music.ducking)}[musicDucked]`,
    );
    segments.push(
      '[mainMix][musicDucked]amix=inputs=2:duration=first:normalize=0:dropout_transition=0[aout]',
    );
  } else {
    segments.push(
      '[main][music]amix=inputs=2:duration=first:normalize=0:dropout_transition=0[aout]',
    );
  }
  return {
    filterComplex: segments.join(';'),
    outputLabel: '[aout]',
    durationMs,
  };
}

const SPEC_KEYS = ['source', 'music'] as const;
const SOURCE_KEYS = [
  'gainDb',
  'normalize',
  'levelChanges',
  'muteIntervals',
  'fades',
] as const;
const MUSIC_KEYS = [
  'artifactId',
  'sha256',
  'offsetMs',
  'loop',
  'gainDb',
  'ducking',
] as const;
const DUCKING_KEYS = [
  'thresholdDb',
  'ratio',
  'attackMs',
  'releaseMs',
  'reductionDb',
] as const;

// The executor only reads the closed mix contract. Unknown keys, including an
// attempted raw filter graph, are rejected instead of being silently ignored.
function rejectUnknownKeys(
  value: unknown,
  allowed: readonly string[],
  field: string,
): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return;
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new AudioMixError(
        'AUDIO_MIX_INVALID_REQUEST',
        `${field}.${key}`,
        `${field}.${key}`,
      );
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function localPath(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
  )
    throw new AudioMixError('AUDIO_MIX_INVALID_REQUEST', field, field);
  return value;
}

function parseRequest(request: AudioMixRequest): ParsedAudioMixRequest {
  if (!request || typeof request !== 'object')
    throw new AudioMixError('AUDIO_MIX_INVALID_REQUEST', 'request', 'request');
  const inputPath = localPath(request.source?.inputPath, 'source.inputPath');
  const startMs = request.source?.startMs;
  const endMs = request.source?.endMs;
  if (!Number.isSafeInteger(startMs) || (startMs as number) < 0)
    throw new AudioMixError(
      'AUDIO_MIX_INVALID_REQUEST',
      'source.startMs',
      'source.startMs',
    );
  if (!Number.isSafeInteger(endMs) || (endMs as number) <= (startMs as number))
    throw new AudioMixError(
      'AUDIO_MIX_INVALID_REQUEST',
      'source.endMs',
      'source.endMs',
    );
  const outputPath = localPath(request.outputPath, 'outputPath');
  const durationToleranceMs =
    request.durationToleranceMs ?? AUDIO_MIX_DEFAULT_TOLERANCE_MS;
  if (!Number.isSafeInteger(durationToleranceMs) || durationToleranceMs < 0)
    throw new AudioMixError(
      'AUDIO_MIX_INVALID_REQUEST',
      'durationToleranceMs',
      'durationToleranceMs',
    );
  if (request.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0)
      throw new AudioMixError(
        'AUDIO_MIX_INVALID_REQUEST',
        'timeoutMs',
        'timeoutMs',
      );
  }
  const specRecord = record(request.spec);
  rejectUnknownKeys(specRecord, SPEC_KEYS, 'spec');
  const sourceRecord = record(specRecord?.source);
  rejectUnknownKeys(sourceRecord, SOURCE_KEYS, 'spec.source');
  const musicRecord = record(specRecord?.music);
  rejectUnknownKeys(musicRecord, MUSIC_KEYS, 'spec.music');
  rejectUnknownKeys(musicRecord?.ducking, DUCKING_KEYS, 'spec.music.ducking');
  let spec: AudioMixSpec;
  try {
    spec = validateAudioMixSpec(request.spec, {
      outputDurationMs: (endMs as number) - (startMs as number),
    });
  } catch (error) {
    throw new AudioMixError(
      'AUDIO_MIX_INVALID_REQUEST',
      error instanceof Error ? error.message : 'spec',
      'spec',
    );
  }
  const musicPath =
    request.musicPath === undefined
      ? undefined
      : localPath(request.musicPath, 'musicPath');
  const musicPause = request.musicPause;
  if (
    musicPause !== undefined &&
    (!spec.music ||
      !musicPause ||
      !Number.isSafeInteger(musicPause.startMs) ||
      !Number.isSafeInteger(musicPause.endMs) ||
      musicPause.startMs <= 0 ||
      musicPause.endMs <= musicPause.startMs ||
      musicPause.endMs >= (endMs as number) - (startMs as number))
  )
    throw new AudioMixError(
      'AUDIO_MIX_INVALID_REQUEST',
      'musicPause',
      'musicPause',
    );
  return {
    inputPath,
    startMs: startMs as number,
    endMs: endMs as number,
    outputPath,
    spec,
    musicPath,
    musicPause: musicPause && { ...musicPause },
    durationToleranceMs,
    timeoutMs: request.timeoutMs,
    signal: request.signal,
  };
}

function toAudioMixError(error: unknown, signal?: AbortSignal): AudioMixError {
  if (error instanceof AudioMixError) return error;
  if (signal?.aborted) return new AudioMixError('ABORTED');
  if (error instanceof FfmpegExecutionError) {
    if (error.code === 'ABORTED') return new AudioMixError('ABORTED');
    if (error.code === 'TIMEOUT') return new AudioMixError('TIMEOUT');
    return new AudioMixError('FFMPEG_FAILED', error.message);
  }
  return new AudioMixError(
    'FFMPEG_FAILED',
    error instanceof Error ? error.message : 'audio mix failed',
  );
}

async function verifyDigest(filePath: string, expected: string): Promise<void> {
  const hash = createHash('sha256');
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolvePromise());
  });
  if (hash.digest('hex') !== expected)
    throw new AudioMixError(
      'MUSIC_MATERIAL_MISMATCH',
      'music digest does not match the spec',
    );
}

function buildArguments(
  request: ParsedAudioMixRequest,
  graph: AudioMixGraph,
  outputPath: string,
): string[] {
  const music = request.spec.music;
  return [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-i',
    resolve(request.inputPath),
    ...(music && request.musicPath
      ? [
          ...(music.loop ? ['-stream_loop', '-1'] : []),
          '-i',
          resolve(request.musicPath),
        ]
      : []),
    '-filter_complex',
    graph.filterComplex,
    '-map',
    graph.outputLabel,
    '-c:a',
    AUDIO_MIX_OUTPUT_CODEC,
    '-ar',
    String(AUDIO_MIX_SAMPLE_RATE),
    '-ac',
    String(AUDIO_MIX_CHANNELS),
    '-f',
    AUDIO_MIX_OUTPUT_FORMAT,
    outputPath,
  ];
}

interface VolumeMeasurement {
  readonly ok: boolean;
  readonly peakDb: number | null;
  readonly meanDb: number | null;
}

function parseVolumeToken(token: string): number {
  return token === '-inf' ? Number.NEGATIVE_INFINITY : Number(token);
}

// Uses volumedetect so the whole-track level is known without adding another
// process. A missing mean_volume line means the measurement itself failed.
async function measureVolume(
  runner: FfmpegRunner,
  filePath: string,
  signal?: AbortSignal,
): Promise<VolumeMeasurement> {
  let diagnostics = '';
  try {
    await runner.run(
      [
        '-hide_banner',
        '-nostdin',
        '-i',
        filePath,
        '-af',
        'volumedetect',
        '-f',
        'null',
        '-',
      ],
      {
        signal,
        timeoutMs: 120_000,
        resourcePath: filePath,
        onStderr: (chunk) => {
          diagnostics += chunk.toString('utf8');
        },
      },
    );
  } catch {
    return { ok: false, peakDb: null, meanDb: null };
  }
  const mean = /mean_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(diagnostics);
  if (!mean) return { ok: false, peakDb: null, meanDb: null };
  const peak = /max_volume:\s*(-?[\d.]+|-inf)\s*dB/.exec(diagnostics);
  const meanDb = parseVolumeToken(mean[1] as string);
  const peakDb = peak ? parseVolumeToken(peak[1] as string) : meanDb;
  return {
    ok: true,
    peakDb: Number.isFinite(peakDb) ? peakDb : null,
    meanDb,
  };
}

function buildReport(
  request: ParsedAudioMixRequest,
  observedDurationMs: number | null,
  peakDb: number | null,
  silent: boolean,
): AudioMixReport {
  const expectedDurationMs = request.endMs - request.startMs;
  const findings: AudioMixFinding[] = [];
  if (
    observedDurationMs === null ||
    Math.abs(observedDurationMs - expectedDurationMs) >
      request.durationToleranceMs
  ) {
    findings.push({
      code: 'DURATION_MISMATCH',
      severity: 'error',
      message: `observed=${observedDurationMs ?? 'unknown'} expected=${expectedDurationMs} tolerance=${request.durationToleranceMs}`,
    });
  }
  if (silent) {
    findings.push({
      code: 'UNEXPECTED_SILENCE',
      severity: 'error',
      message: 'mixed audio is silent for its whole duration',
    });
  }
  if (peakDb !== null && peakDb >= AUDIO_PEAK_OVERLOAD_DB) {
    findings.push({
      code: 'PEAK_OVERLOAD',
      severity: 'warning',
      message: `peak=${peakDb} dB`,
    });
  }
  return {
    outputPath: request.outputPath,
    expectedDurationMs,
    observedDurationMs,
    peakDb,
    silent,
    passed: !findings.some((finding) => finding.severity === 'error'),
    findings,
  };
}

export class AudioMixExecutor {
  constructor(
    private readonly runner: FfmpegRunner = new FfmpegExecutor(),
    private readonly probe: MediaProbe = new FfprobeMediaProbe(),
    private readonly resources: MediaResourceManager = getDefaultMediaResourceManager(),
  ) {}

  async execute(request: AudioMixRequest): Promise<AudioMixReport> {
    const parsed = parseRequest(request);
    try {
      await access(parsed.inputPath);
    } catch {
      throw new AudioMixError(
        'SOURCE_AUDIO_MISSING',
        'source input is missing',
      );
    }
    if (parsed.spec.music) {
      if (!parsed.musicPath)
        throw new AudioMixError(
          'MUSIC_INPUT_MISSING',
          'spec.music requires musicPath',
        );
      try {
        await access(parsed.musicPath);
      } catch {
        throw new AudioMixError(
          'MUSIC_INPUT_MISSING',
          'music input is missing',
        );
      }
      await verifyDigest(parsed.musicPath, parsed.spec.music.sha256);
    } else if (parsed.musicPath) {
      throw new AudioMixError(
        'MUSIC_INPUT_UNEXPECTED',
        'musicPath provided without spec.music',
      );
    }
    const outputParent = dirname(parsed.outputPath);
    await mkdir(outputParent, { recursive: true });
    return this.resources.run(
      async () => {
        const probe = await this.probe.probe(parsed.inputPath, parsed.signal);
        if (!probe.streams.some((stream) => stream.kind === 'audio'))
          throw new AudioMixError(
            'SOURCE_AUDIO_MISSING',
            'source has no audio stream',
          );
        const graph = buildAudioMixGraph(
          parsed.spec,
          parsed.startMs,
          parsed.endMs,
          parsed.musicPause,
        );
        const directory = await mkdtemp(
          join(outputParent, '.clipflow-audio-mix-'),
        );
        const temporary = join(directory, 'mix.wav');
        try {
          try {
            await this.runner.run(buildArguments(parsed, graph, temporary), {
              signal: parsed.signal,
              timeoutMs: parsed.timeoutMs ?? 600_000,
              resourcePath: outputParent,
            });
          } catch (error) {
            throw toAudioMixError(error, parsed.signal);
          }
          const resultProbe = await this.probe.probe(temporary, parsed.signal);
          const volume = await measureVolume(
            this.runner,
            temporary,
            parsed.signal,
          );
          await rename(temporary, parsed.outputPath);
          const silent =
            volume.ok &&
            (volume.meanDb === null ||
              volume.meanDb === Number.NEGATIVE_INFINITY ||
              volume.meanDb <= AUDIO_SILENCE_FLOOR_DB);
          return buildReport(
            parsed,
            resultProbe.durationMs,
            volume.peakDb,
            silent,
          );
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
      { path: outputParent, signal: parsed.signal },
    );
  }
}

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaIntake } from '../../sources/media-intake.js';
import type { NormalizedMediaProbe } from '../../sources/media-probe.js';
import { stageObject } from '../../sources/stage-object.js';
import type { WorkArtifactRepository } from '../../sources/work-artifacts.js';
import type { WorkRenderResources } from '../render/work-render.js';
import {
  BANNER_CANVAS,
  type BannerRect,
  BannerSettingsError,
  bannerArtifactId,
  bannerInteger,
  bannerObject,
  parseBannerRect,
} from './banner-settings.js';

export interface BannerFrameInput {
  sourceArtifactId: string;
  positionMs: number;
  crop: BannerRect;
  width: number;
  height: number;
}

export interface BannerFrameExtractor {
  extract(request: {
    inputPath: string;
    outputPath: string;
    positionMs: number;
    crop: BannerRect;
    width: number;
    height: number;
    signal?: AbortSignal;
  }): Promise<void>;
}

export class BannerFrameNotFound extends Error {
  constructor() {
    super('NOT_FOUND');
  }
}

export function videoStream(probe: NormalizedMediaProbe | undefined) {
  return probe?.streams?.find(
    (stream) => stream.kind === 'video' && !stream.attachedPicture,
  );
}

function parseFrameInput(value: unknown): BannerFrameInput {
  const input = bannerObject(
    value,
    ['sourceArtifactId', 'positionMs', 'crop', 'width', 'height'],
    'frame',
  );
  const width = bannerInteger(input.width, 'frame.width', 1);
  const height = bannerInteger(input.height, 'frame.height', 1);
  if (width > BANNER_CANVAS.width || height > BANNER_CANVAS.height)
    throw new BannerSettingsError('frame.size');
  return {
    sourceArtifactId: bannerArtifactId(
      input.sourceArtifactId,
      'frame.sourceArtifactId',
    ),
    positionMs: bannerInteger(input.positionMs, 'frame.positionMs'),
    crop: parseBannerRect(input.crop, 'frame.crop'),
    width,
    height,
  };
}

export function displayVideoSize(
  stream: NonNullable<ReturnType<typeof videoStream>>,
) {
  const sar = stream.sampleAspectRatio?.split(':').map(Number);
  const ratio =
    sar && sar.length === 2 && sar[0] > 0 && sar[1] > 0 ? sar[0] / sar[1] : 1;
  const width = Math.max(1, Math.trunc((stream.width ?? 0) * ratio));
  const height = stream.height ?? 0;
  return stream.rotationDegrees === 90 || stream.rotationDegrees === 270
    ? { width: height, height: width }
    : { width, height };
}

export class BannerFrameService {
  constructor(
    private readonly links: WorkArtifactRepository,
    private readonly intake: MediaIntake,
    private readonly extractor: BannerFrameExtractor,
    private readonly stagingDirectory: string,
    private readonly resources: WorkRenderResources,
  ) {}

  async create(
    workId: string,
    actorId: string,
    body: unknown,
    signal?: AbortSignal,
  ) {
    const input = parseFrameInput(body);
    const source = (await this.links.list(workId, actorId)).find(
      ({ artifact, link }) =>
        artifact.id === input.sourceArtifactId && link.role === 'video',
    );
    if (!source) throw new BannerFrameNotFound();
    const probe = source.link.metadata.probe as
      | NormalizedMediaProbe
      | undefined;
    const video = videoStream(probe);
    const duration = video?.durationMs ?? probe?.durationMs;
    if (!video || !duration || input.positionMs >= duration)
      throw new BannerSettingsError('frame.positionMs');
    const { width, height } = displayVideoSize(video);
    if (
      input.crop.x + input.crop.width > width ||
      input.crop.y + input.crop.height > height
    )
      throw new BannerSettingsError('frame.crop');

    const originRef =
      'banner-frame:' +
      createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const prior = await this.links.findByOrigin(workId, 'render', originRef);
    if (prior) return { ...prior, metadata: prior.link.metadata, reused: true };

    return this.resources.run(
      async () => {
        const existing = await this.links.findByOrigin(
          workId,
          'render',
          originRef,
        );
        if (existing)
          return {
            ...existing,
            metadata: existing.link.metadata,
            reused: true,
          };
        await mkdir(this.stagingDirectory, { recursive: true, mode: 0o700 });
        await this.resources.cleanup(this.stagingDirectory);
        const directory = await mkdtemp(join(this.stagingDirectory, 'render-'));
        const release = this.resources.markActive(directory);
        const filename = 'banner-frame.png';
        const outputPath = join(directory, filename);
        try {
          await this.extractor.extract({
            inputPath: source.artifact.storageKey,
            outputPath,
            positionMs: input.positionMs,
            crop: input.crop,
            width: input.width,
            height: input.height,
            signal,
          });
          return await this.intake.accept({
            workId,
            actorId,
            role: 'image',
            origin: 'render',
            originRef,
            filename,
            staged: await stageObject(createReadStream(outputPath), directory, {
              signal,
            }),
            metadata: {
              bannerFrame: input,
              sourceSha256: source.artifact.sha256,
            },
            signal,
          });
        } finally {
          release();
          await rm(directory, { recursive: true, force: true });
        }
      },
      { path: this.stagingDirectory, signal },
    );
  }
}

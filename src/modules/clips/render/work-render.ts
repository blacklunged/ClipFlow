import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AcceptedMedia,
  type MediaIntake,
  MediaIntakeError,
} from '../../sources/media-intake.js';
import { stageObject } from '../../sources/stage-object.js';
import type {
  ArtifactWithLink,
  WorkArtifactRepository,
} from '../../sources/work-artifacts.js';
import type {
  Mp4QualityChecker,
  Mp4QualityReport,
} from '../quality/mp4-quality.js';
import {
  type ClipRenderAdapter,
  RENDER_PROFILES,
  type RenderProfileName,
} from './clip-renderer.js';

export interface RenderParameters {
  sourceArtifactId: string;
  startMs: number;
  endMs: number;
  profile: RenderProfileName;
}

export interface PreparedRenderRequest {
  parameters: RenderParameters;
  idempotencyKey: string | null;
}

interface ResolvedRenderRequest extends PreparedRenderRequest {
  source: ArtifactWithLink | null;
  prior: ArtifactWithLink | null;
}

interface WorkRenderResult extends AcceptedMedia {
  profile: RenderProfileName;
  quality: Mp4QualityReport;
}

type ErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_REQUEST'
  | 'INVALID_SOURCE'
  | 'INVALID_RANGE'
  | 'INVALID_PROFILE'
  | 'INVALID_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'RENDER_BUSY'
  | 'RENDER_FAILED'
  | 'QUALITY_CHECK_FAILED';

export class WorkRenderError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly quality?: Mp4QualityReport,
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

export interface WorkRenderResources {
  run<T>(
    operation: () => Promise<T>,
    options: { path: string; signal?: AbortSignal },
  ): Promise<T>;
  cleanup(rootDirectory: string): Promise<unknown>;
  markActive(path: string): () => void;
}

function parseRequest(body: unknown) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).some(
      (key) =>
        ![
          'sourceArtifactId',
          'startMs',
          'endMs',
          'profile',
          'idempotencyKey',
        ].includes(key),
    )
  )
    throw new WorkRenderError('INVALID_REQUEST');
  const { sourceArtifactId, startMs, endMs, profile, idempotencyKey } =
    body as Record<string, unknown>;
  if (typeof sourceArtifactId !== 'string' || !sourceArtifactId.trim())
    throw new WorkRenderError('INVALID_SOURCE');
  if (
    typeof startMs !== 'number' ||
    typeof endMs !== 'number' ||
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < 0 ||
    endMs <= startMs
  )
    throw new WorkRenderError('INVALID_RANGE');
  if (
    profile !== undefined &&
    (typeof profile !== 'string' || !Object.hasOwn(RENDER_PROFILES, profile))
  )
    throw new WorkRenderError('INVALID_PROFILE');
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== 'string' ||
      !idempotencyKey.trim() ||
      idempotencyKey.length > 128 ||
      Array.from(idempotencyKey).some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      ))
  )
    throw new WorkRenderError('INVALID_IDEMPOTENCY_KEY');
  const parameters: RenderParameters = {
    sourceArtifactId,
    startMs,
    endMs,
    profile: (profile as RenderProfileName | undefined) ?? 'vertical-1080-v1',
  };
  return { parameters, idempotencyKey: idempotencyKey?.trim() };
}

function assertSameParameters(
  previous: Partial<Record<keyof RenderParameters, unknown>>,
  requested: RenderParameters,
): void {
  if (
    previous.sourceArtifactId !== requested.sourceArtifactId ||
    previous.startMs !== requested.startMs ||
    previous.endMs !== requested.endMs ||
    previous.profile !== requested.profile
  )
    throw new WorkRenderError('IDEMPOTENCY_CONFLICT');
}

export class WorkRenderService {
  private readonly active = new Map<
    string,
    {
      parameters: RenderParameters;
      result: Promise<WorkRenderResult>;
    }
  >();

  constructor(
    private readonly renderer: ClipRenderAdapter,
    private readonly qualityChecker: Pick<Mp4QualityChecker, 'inspect'>,
    private readonly works: {
      hasWork(workId: string, actorId: string): Promise<boolean>;
    },
    private readonly links: WorkArtifactRepository,
    private readonly intake: MediaIntake,
    private readonly stagingDirectory: string,
    private readonly resources: WorkRenderResources,
  ) {}

  async prepare(
    workId: string,
    actorId: string,
    body: unknown,
  ): Promise<PreparedRenderRequest> {
    const { parameters, idempotencyKey } = await this.resolveRequest(
      workId,
      actorId,
      body,
    );
    return { parameters, idempotencyKey };
  }

  async render(
    workId: string,
    actorId: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<WorkRenderResult> {
    const { source, parameters, idempotencyKey, prior } =
      await this.resolveRequest(workId, actorId, body);
    if (prior) return this.reuse(prior, parameters);
    if (!source) throw new WorkRenderError('NOT_FOUND');

    const originRef = idempotencyKey
      ? `render:key:${idempotencyKey}`
      : `render:run:${randomUUID()}`;
    const activeKey = `${workId}\0${originRef}`;
    const active = this.active.get(activeKey);
    if (active) {
      assertSameParameters(active.parameters, parameters);
      return { ...(await active.result), reused: true };
    }
    const result = this.renderAndAccept(
      workId,
      actorId,
      source,
      originRef,
      parameters,
      signal,
    );
    this.active.set(activeKey, { parameters, result });
    try {
      return await result;
    } finally {
      this.active.delete(activeKey);
    }
  }

  private async resolveRequest(
    workId: string,
    actorId: string,
    body: unknown,
  ): Promise<ResolvedRenderRequest> {
    if (!(await this.works.hasWork(workId, actorId)))
      throw new WorkRenderError('NOT_FOUND');

    const parsed = parseRequest(body);
    const { parameters } = parsed;
    const idempotencyKey = parsed.idempotencyKey ?? null;
    const originRef = idempotencyKey ? `render:key:${idempotencyKey}` : null;
    if (originRef) {
      const prior = await this.links.findByOrigin(workId, 'render', originRef);
      if (prior) {
        assertSameParameters(prior.link.metadata, parameters);
        return { parameters, idempotencyKey, source: null, prior };
      }
    }

    const linked = (await this.links.list(workId, actorId)).filter(
      (item) => item.artifact.id === parameters.sourceArtifactId,
    );
    if (!linked.length) throw new WorkRenderError('NOT_FOUND');
    const source = linked.find((item) => item.link.role === 'video');
    if (!source) throw new WorkRenderError('INVALID_SOURCE');
    const probe = source.link.metadata.probe;
    const duration =
      probe && typeof probe === 'object' && 'durationMs' in probe
        ? probe.durationMs
        : null;
    if (
      typeof duration !== 'number' ||
      !Number.isSafeInteger(duration) ||
      parameters.endMs > duration
    )
      throw new WorkRenderError('INVALID_RANGE');

    if (originRef) {
      const prior = await this.links.findByOrigin(workId, 'render', originRef);
      if (prior) {
        assertSameParameters(prior.link.metadata, parameters);
        return { parameters, idempotencyKey, source: null, prior };
      }
    }
    return { parameters, idempotencyKey, source, prior: null };
  }

  private reuse(
    prior: ArtifactWithLink,
    parameters: RenderParameters,
  ): WorkRenderResult {
    const metadata = prior.link.metadata;
    assertSameParameters(metadata, parameters);
    return {
      ...prior,
      reused: true,
      metadata,
      profile: parameters.profile,
      quality: metadata.quality as Mp4QualityReport,
    };
  }

  private async renderAndAccept(
    workId: string,
    actorId: string,
    source: ArtifactWithLink,
    originRef: string,
    parameters: RenderParameters,
    signal?: AbortSignal,
  ): Promise<WorkRenderResult> {
    return this.resources.run(
      async () => {
        await mkdir(this.stagingDirectory, { recursive: true, mode: 0o700 });
        await this.resources.cleanup(this.stagingDirectory);
        const directory = await mkdtemp(join(this.stagingDirectory, 'render-'));
        const releaseActive = this.resources.markActive(directory);
        const filename = 'render.mp4';
        const outputPath = join(directory, filename);
        const { startMs, endMs, profile } = parameters;
        try {
          try {
            await this.renderer.render({
              inputPath: source.artifact.storageKey,
              outputPath,
              startMs,
              endMs,
              profile,
              signal,
            });
          } catch (error) {
            throw new WorkRenderError('RENDER_FAILED', undefined, {
              cause: error,
            });
          }
          const durationMs = endMs - startMs;
          const quality = await this.qualityChecker.inspect(
            outputPath,
            { allowedVideoCodecs: ['h264'], durationMs },
            signal,
          );
          if (!quality.passed) {
            const findings = quality.findings.map((finding) =>
              finding.code === 'PROBE_FAILED' ||
              finding.code === 'FULL_DECODE_FAILED'
                ? { ...finding, message: finding.code }
                : finding,
            );
            throw new WorkRenderError('QUALITY_CHECK_FAILED', {
              ...quality,
              findings,
            });
          }
          const staged = await stageObject(
            createReadStream(outputPath),
            directory,
            {
              signal,
            },
          );
          try {
            const media = await this.intake.accept({
              workId,
              actorId,
              role: 'clip',
              origin: 'render',
              originRef,
              filename,
              staged,
              metadata: {
                ...parameters,
                sourceSha256: source.artifact.sha256,
                boundaries: { startMs, endMs, durationMs },
                quality,
                warnings: quality.findings
                  .filter(({ severity }) => severity === 'warning')
                  .map(({ code }) => code),
              },
              signal,
            });
            if (media.reused) return this.reuse(media, parameters);
            return { ...media, profile, quality };
          } catch (error) {
            if (
              error instanceof MediaIntakeError &&
              error.code === 'IDEMPOTENCY_CONFLICT'
            ) {
              const prior = await this.links.findByOrigin(
                workId,
                'render',
                originRef,
              );
              if (prior) return this.reuse(prior, parameters);
            }
            throw error;
          }
        } finally {
          releaseActive();
          await rm(directory, { recursive: true, force: true });
        }
      },
      { path: this.stagingDirectory, signal },
    );
  }
}

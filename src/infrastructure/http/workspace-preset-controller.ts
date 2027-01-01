import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Post,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Sql } from 'postgres';
import type { OperatorSession } from '../../modules/access/session.js';
import { isPlainObject } from '../../modules/catalog/canonical.js';
import {
  CatalogError,
  CatalogValidationError,
} from '../../modules/catalog/errors.js';
import { listProcessingPresets } from '../../modules/catalog/processing-presets.js';
import {
  collectRenderPresetMaterials,
  PASS_THROUGH_RENDER_PROFILE,
  parseRenderPreset,
  type RenderPreset,
  validateRenderPresetMaterials,
} from '../../modules/catalog/render-preset.js';
import { workspaceRenderOptions } from '../../modules/catalog/workspace-render.js';
import { InsertSettingsError } from '../../modules/clips/composition/insert-settings.js';
import type { BackgroundRenderService } from '../../modules/pipeline/background-render.js';
import type { MediaCatalogService } from '../../modules/sources/media-catalog.js';
import {
  type NormalizedMediaProbe,
  primaryVideo,
  videoTimelineEndMs,
} from '../../modules/sources/media-probe.js';
import type { TranscriptionService } from '../../modules/transcription/service.js';
import type { SqlRenderPresetRepository } from '../storage/sql-render-preset-repository.js';
import type { SqlWorkArtifactRepository } from '../storage/sql-work-artifact-repository.js';

import { playbackFilters } from '../workspace/render-effects.js';

type MaterialRow = {
  artifactId: string;
  sha256: string;
  kind: 'image' | 'video' | 'audio';
  durationMs: number | null;
  mediaType: string | null;
  hasAudio: boolean;
  probe: NormalizedMediaProbe | null;
};

@Controller('api/v1/workspace')
export class WorkspacePresetController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('DATABASE') private readonly sql: Sql,
    @Inject('RENDER_PRESETS')
    private readonly presets: SqlRenderPresetRepository,
    @Inject('MEDIA_CATALOG') private readonly media: MediaCatalogService,
    @Inject('LINKS') private readonly links: SqlWorkArtifactRepository,
    @Inject('TRANSCRIPTS') private readonly transcripts: TranscriptionService,
    @Inject('BACKGROUND_RENDERS')
    private readonly renders: BackgroundRenderService,
  ) {}

  @Get('presets')
  async list(@Req() request: IncomingMessage) {
    const { actorId } = this.session.require(request);
    return {
      presets: await this.presets.listForOperator(actorId),
      recipes: listProcessingPresets().map(({ maxCostMicros, ...recipe }) => ({
        ...recipe,
        maxCostMicros: maxCostMicros?.toString() ?? null,
      })),
    };
  }

  private async catalogWork(actorId: string): Promise<string> {
    const digest = createHash('sha256').update(actorId).digest('hex');
    const id = `preset-catalog-${digest}`;
    const title = 'Каталог пресетов';
    await this.sql.begin(async (tx) => {
      const [created] = await tx<{ id: string }[]>`
        insert into works (id, title, owner_id)
        values (${id}, ${title}, ${actorId})
        on conflict (id) do nothing returning id`;
      if (created)
        await tx`
          insert into work_revisions (work_id, revision, title, actor_id)
          values (${id}, 1, ${title}, ${actorId})`;
    });
    return id;
  }

  @Post('presets')
  async save(@Req() request: IncomingMessage, @Body() body: unknown) {
    const { actorId } = this.session.require(request, true);
    try {
      if (!isPlainObject(body) || !isPlainObject(body.preset))
        throw new CatalogValidationError('preset');
      const preset = parseRenderPreset({ ...body.preset, version: 1 });
      if (!/^[a-zA-Z0-9._-]{1,128}$/.test(preset.id))
        throw new CatalogValidationError('preset.id');
      if (!preset.workspace) throw new CatalogValidationError('workspace');
      if (
        !['vertical-1080-v1', PASS_THROUGH_RENDER_PROFILE].includes(
          preset.renderProfile,
        )
      )
        throw new CatalogValidationError('renderProfile');
      if (
        preset.renderProfile === PASS_THROUGH_RENDER_PROFILE &&
        preset.processingPresetId !== 'funny-direct-v1'
      )
        throw new CatalogValidationError('renderProfile');
      await this.renderOptions(actorId, preset, {
        startMs: 0,
        endMs: Number.MAX_SAFE_INTEGER,
      });
      const workId =
        typeof body.workId === 'string'
          ? body.workId
          : await this.catalogWork(actorId);
      const { version: _version, ...definition } = preset;
      return {
        workId,
        ...(await this.presets.createVersion({
          workId,
          actorId,
          preset: definition,
        })),
      };
    } catch (error) {
      if (error instanceof CatalogError)
        throw new BadRequestException({
          code: error.code,
          field: error.field,
          message: error.message,
        });
      throw error;
    }
  }

  @Post('presets/preview')
  async preview(@Req() request: IncomingMessage, @Body() body: unknown) {
    const { actorId } = this.session.require(request, true);
    if (!isPlainObject(body) || !isPlainObject(body.preset))
      throw new BadRequestException('Пресет обязателен.');
    const { workId, artifactId, startMs, endMs } = body;
    if (
      typeof workId !== 'string' ||
      typeof artifactId !== 'string' ||
      typeof startMs !== 'number' ||
      !Number.isSafeInteger(startMs) ||
      startMs < 0 ||
      typeof endMs !== 'number' ||
      !Number.isSafeInteger(endMs) ||
      endMs <= startMs ||
      endMs - startMs > 180_000
    )
      throw new BadRequestException('Укажите диапазон до 180 секунд.');
    const links = await this.links.list(workId, actorId);
    const source = links.find(
      ({ artifact, link }) =>
        artifact.id === artifactId && link.role === 'video',
    );
    if (!source) throw new NotFoundException('Исходник не найден.');
    const probe = source.link.metadata.probe as
      | NormalizedMediaProbe
      | undefined;
    const durationMs = Math.min(
      probe?.durationMs ?? Infinity,
      primaryVideo(probe)?.durationMs ?? Infinity,
    );
    if (endMs > durationMs)
      throw new BadRequestException('Диапазон выходит за пределы исходника.');
    try {
      const preset = parseRenderPreset({ ...body.preset, version: 1 });
      const options = await this.renderOptions(actorId, preset, {
        startMs,
        endMs,
      });
      const transcript = preset.captions.enabled
        ? (await this.transcripts.list(workId, actorId)).find(
            ({ audioArtifactId }) =>
              audioArtifactId === artifactId ||
              links.some(
                ({ artifact, link }) =>
                  artifact.id === audioArtifactId &&
                  link.metadata.sourceArtifactId === artifactId,
              ),
          )
        : undefined;
      if (preset.captions.enabled && !transcript)
        throw new BadRequestException(
          'Субтитры требуют сохранённой транскрипции исходника.',
        );
      for (const ref of collectRenderPresetMaterials(preset)) {
        await this.media.linkToWork({
          actorId,
          workId,
          artifactId: ref.artifactId,
        });
      }
      const previewId = randomUUID();
      const untimedCaptionCues =
        options.captionStyle?.singleWord && transcript
          ? (
              await this.transcripts.export(
                workId,
                actorId,
                transcript.id,
                'ass',
                {
                  revision: transcript.revision,
                  startMs,
                  endMs,
                  style: options.captionStyle,
                },
              )
            ).untimedCues
          : undefined;
      const accepted = await this.renders.enqueue(
        workId,
        actorId,
        {
          sourceArtifactId: artifactId,
          startMs,
          endMs,
          profile: 'vertical-360-preview',
          ...options,
          ...playbackFilters(preset.workspace, previewId, 1),
          ...(transcript
            ? {
                captions: {
                  transcriptId: transcript.id,
                  revision: transcript.revision,
                },
              }
            : {}),
          idempotencyKey: `preset-preview-${previewId}`,
        },
        { workspacePreview: true },
      );
      return {
        ...accepted,
        ...(untimedCaptionCues ? { untimedCaptionCues } : {}),
      };
    } catch (error) {
      if (error instanceof InsertSettingsError)
        throw new UnprocessableEntityException({
          message: error.code,
          code: error.code,
          field: error.field,
        });
      if (error instanceof CatalogError)
        throw new BadRequestException({
          code: error.code,
          field: error.field,
          message: error.message,
        });
      throw error;
    }
  }

  private async renderOptions(
    actorId: string,
    preset: RenderPreset,
    scene: { startMs: number; endMs: number },
  ) {
    const refs = collectRenderPresetMaterials(preset);
    const materials = refs.length
      ? await this.sql<MaterialRow[]>`
          select distinct on (a.id) a.id as "artifactId", a.sha256,
                 wa.role as kind, a.media_type as "mediaType", wa.metadata->'probe' as probe,
                 coalesce(wa.metadata->'probe'->'streams' @> '[{"kind":"audio"}]'::jsonb, false) as "hasAudio",
                 case when jsonb_typeof(wa.metadata->'probe'->'durationMs') = 'number'
                   then floor((wa.metadata->'probe'->>'durationMs')::numeric)::int end as "durationMs"
          from artifacts a
          join work_artifacts wa on wa.artifact_id = a.id
          join works w on w.id = wa.work_id
          where a.id = any(${refs.map(({ artifactId }) => artifactId)})
            and w.owner_id = ${actorId} and a.validation_status = 'accepted'
            and wa.role in ('image', 'video', 'audio')
            and not exists (select 1 from final_artifact_removals m where m.artifact_id = a.id)
          order by a.id, wa.created_at desc`
      : [];
    validateRenderPresetMaterials(preset, materials);
    return workspaceRenderOptions(
      preset,
      new Map(
        materials.map((row) => [
          row.artifactId,
          { ...row, videoEndMs: videoTimelineEndMs(row.probe ?? undefined) },
        ]),
      ),
      scene,
    );
  }
}

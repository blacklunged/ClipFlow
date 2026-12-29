import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Post,
  Req,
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
import type { SqlRenderPresetRepository } from '../storage/sql-render-preset-repository.js';

type MaterialRow = {
  artifactId: string;
  sha256: string;
  kind: 'image' | 'video' | 'audio';
  durationMs: number | null;
  mediaType: string | null;
};

@Controller('api/v1/workspace')
export class WorkspacePresetController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('DATABASE') private readonly sql: Sql,
    @Inject('RENDER_PRESETS')
    private readonly presets: SqlRenderPresetRepository,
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
      await this.validateMaterials(actorId, preset);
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

  private async validateMaterials(actorId: string, preset: RenderPreset) {
    const refs = collectRenderPresetMaterials(preset);
    const materials = refs.length
      ? await this.sql<MaterialRow[]>`
          select distinct on (a.id) a.id as "artifactId", a.sha256,
                 wa.role as kind, a.media_type as "mediaType",
                 case when jsonb_typeof(wa.metadata->'probe'->'durationMs') = 'number'
                   then floor((wa.metadata->'probe'->>'durationMs')::numeric)::int end as "durationMs"
          from artifacts a
          join work_artifacts wa on wa.artifact_id = a.id
          join works w on w.id = wa.work_id
          where a.id = any(${refs.map(({ artifactId }) => artifactId)})
            and w.owner_id = ${actorId} and a.validation_status = 'accepted'
            and wa.role in ('image', 'video', 'audio')
          order by a.id, wa.created_at desc`
      : [];
    validateRenderPresetMaterials(preset, materials);
    workspaceRenderOptions(
      preset,
      new Map(materials.map((row) => [row.artifactId, row])),
      {
        startMs: 0,
        endMs: Number.MAX_SAFE_INTEGER,
      },
    );
  }
}

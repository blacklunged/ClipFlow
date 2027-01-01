import type { IncomingMessage } from 'node:http';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InsertSettingsError } from '../../modules/clips/composition/insert-settings.js';
import { InsertCaptionBoundaryError } from '../../modules/clips/render/work-render.js';
import { TranscriptionError } from '../../modules/transcription/errors.js';
import { WorkspaceRunError, type WorkspaceRunsService } from './runs.js';

interface SessionPort {
  require(request: IncomingMessage, write?: boolean): { actorId: string };
}

function mapWorkspaceError(error: unknown): never {
  if (error instanceof InsertSettingsError)
    throw new UnprocessableEntityException({
      message: error.code,
      code: error.code,
      field: error.field,
    });
  if (error instanceof InsertCaptionBoundaryError)
    throw new UnprocessableEntityException({
      message: error.code,
      code: error.code,
      conflict: error.conflict,
    });
  if (error instanceof TranscriptionError && error.code === 'CAPTION_TOO_WIDE')
    throw new UnprocessableEntityException({
      message: error.code,
      code: error.code,
    });
  if (!(error instanceof WorkspaceRunError)) throw error;
  const body = {
    message: error.code,
    code: error.code,
    ...(error.field ? { field: error.field } : {}),
  };
  if (error.code === 'NOT_FOUND' || error.code.endsWith('_NOT_FOUND'))
    throw new NotFoundException(body);
  if (
    error.code === 'SCENE_NOT_EDITABLE' ||
    error.code === 'SCENE_NOT_RENDERABLE' ||
    error.code === 'SCENE_NOT_FAILED' ||
    error.code === 'RUN_NOT_STOPPABLE'
  )
    throw new ConflictException(body);
  if (
    error.code.startsWith('INVALID_') ||
    error.code.endsWith('_REQUIRED') ||
    error.code.startsWith('NO_')
  )
    throw new BadRequestException(body);
  throw new UnprocessableEntityException(body);
}

@Controller('api/v1/workspace/runs')
export class WorkspaceRunsController {
  constructor(
    @Inject('SESSION') private readonly session: SessionPort,
    @Inject('WORKSPACE_RUNS') private readonly runs: WorkspaceRunsService,
  ) {}

  @Get()
  async list(
    @Req() request: IncomingMessage,
    @Query('limit') limit?: string,
    @Query('sourceArtifactId') sourceArtifactId?: unknown,
  ) {
    const { actorId } = this.session.require(request);
    const count = limit === undefined ? 50 : Number(limit);
    if (!Number.isSafeInteger(count) || count < 1 || count > 100)
      throw new BadRequestException('limit must be an integer from 1 to 100');
    try {
      return {
        items: await this.runs.list(
          actorId,
          count,
          typeof sourceArtifactId === 'string'
            ? sourceArtifactId.trim() || undefined
            : undefined,
        ),
      };
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post()
  async create(@Req() request: IncomingMessage, @Body() body: unknown) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.runs.create(actorId, body);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Get(':id')
  async get(@Req() request: IncomingMessage, @Param('id') id: string) {
    const { actorId } = this.session.require(request);
    try {
      return await this.runs.get(id, actorId);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Patch(':id/scenes')
  async patchScenes(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.runs.patchScenes(actorId, id, body);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post(':id/apply-preset')
  async applyPreset(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.runs.applyPreset(actorId, id, body);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post(':id/previews')
  async preview(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new BadRequestException('sceneId required');
    const sceneId = (body as Record<string, unknown>).sceneId;
    if (typeof sceneId !== 'string' || !sceneId.trim())
      throw new BadRequestException('sceneId required');
    try {
      return await this.runs.previewScene(actorId, id, sceneId, body);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post(':id/reselect-scenes')
  async reselectScenes(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.runs.reselectScenes(actorId, id, body);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post(':id/renders')
  async renderSelected(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      const sceneIds =
        body && typeof body === 'object' && !Array.isArray(body)
          ? (body as Record<string, unknown>).sceneIds
          : undefined;
      return await this.runs.renderSelected(actorId, id, sceneIds);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post(':id/scenes/:sceneId/cancel-render')
  async cancelRender(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('sceneId') sceneId: string,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.runs.cancelRender(actorId, id, sceneId);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post(':id/operations/:operationId/retry')
  async retry(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Param('operationId') operationId: string,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.runs.retryOperation(actorId, id, operationId);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }

  @Post(':id/stop')
  async stop(@Req() request: IncomingMessage, @Param('id') id: string) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.runs.stop(actorId, id);
    } catch (error) {
      mapWorkspaceError(error);
    }
  }
}

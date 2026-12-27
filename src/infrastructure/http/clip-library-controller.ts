import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { OperatorSession } from '../../modules/access/session.js';
import { ClipBytesError } from '../../modules/clips/library/external.js';
import {
  type ClipLibrary,
  LibraryError,
} from '../../modules/clips/library/library.js';
import type { ReviewMedia } from '../../modules/clips/library/review-media.js';
import { PreviewError } from '../../modules/sources/previews/preview-error.js';

function failure(error: unknown): never {
  if (error instanceof PreviewError)
    throw new ServiceUnavailableException('PREVIEW_UNAVAILABLE');
  if (error instanceof ClipBytesError)
    throw new ServiceUnavailableException('CLIP_UNAVAILABLE');
  if (error instanceof LibraryError) {
    if (error.code === 'CLIP_NOT_FOUND')
      throw new NotFoundException(error.code);
    if (error.code === 'REVIEW_PREVIEW_NOT_FOUND')
      throw new NotFoundException(error.code);
    if (error.code === 'QC_FAILED' || error.code === 'FRAME_OUT_OF_RANGE')
      throw new UnprocessableEntityException(error.code);
    if (
      error.code === 'IMPORT_CONFLICT' ||
      error.code === 'REVIEW_CONFLICT' ||
      error.code === 'REGISTRATION_CONFLICT'
    )
      throw new ConflictException(error.code);
    throw new BadRequestException(error.code);
  }
  throw error;
}

@Controller('api/v1/works/:workId')
export class ClipLibraryController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('REVIEW_MEDIA') private readonly media: ReviewMedia,
    @Inject('LIBRARY') private readonly library: ClipLibrary,
  ) {}

  @Post('imports/external-clip')
  async importExternal(
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
    @Param('workId') workId: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(req, true);
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once('close', close);
    try {
      return await this.library.importExternal(
        workId,
        actorId,
        body,
        controller.signal,
      );
    } catch (error) {
      failure(error);
    } finally {
      res.off('close', close);
    }
  }

  @Post('clip-versions/:id/preview')
  async preview(
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
    @Param('workId') workId: string,
    @Param('id') id: string,
    @Query('positionMs') position?: string,
  ) {
    const { actorId } = this.session.require(req, true);
    if (
      position !== undefined &&
      (typeof position !== 'string' || !/^\d+$/.test(position))
    )
      throw new BadRequestException('INVALID_POSITION');
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once('close', close);
    try {
      const result = await this.media.generate(
        workId,
        actorId,
        id,
        position === undefined ? null : Number(position),
        controller.signal,
      );
      const { file, version } = result;
      try {
        res.statusCode = 200;
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Type', file.mediaType);
        res.setHeader('Content-Length', (await stat(file.filePath)).size);
        res.setHeader('X-Clip-Version', version.id);
        res.setHeader('X-Clip-Sha256', version.sha256);
        if (result.previewId)
          res.setHeader('X-Review-Preview', result.previewId);
        if (result.timestampMs !== undefined)
          res.setHeader('X-Frame-Time-Ms', result.timestampMs);
        await pipeline(createReadStream(file.filePath), res);
      } finally {
        await file.cleanup();
      }
    } catch (error) {
      if (!res.destroyed) failure(error);
    } finally {
      res.off('close', close);
    }
  }

  @Post('clip-versions/:id/reviews')
  async review(
    @Req() req: IncomingMessage,
    @Param('workId') workId: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(req, true);
    return this.library.review(workId, actorId, id, body).catch(failure);
  }

  @Get('clip-versions')
  async list(
    @Req() req: IncomingMessage,
    @Param('workId') workId: string,
    @Query('query') query?: unknown,
  ) {
    const { actorId } = this.session.require(req);
    return this.library.list(workId, actorId, query).catch(failure);
  }

  @Get('clip-versions/:id')
  async get(
    @Req() req: IncomingMessage,
    @Param('workId') workId: string,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(req);
    return this.library.get(workId, actorId, id).catch(failure);
  }

  @Get('clip-versions/:id/history')
  async history(
    @Req() req: IncomingMessage,
    @Param('workId') workId: string,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(req);
    return this.library.history(workId, actorId, id).catch(failure);
  }
}

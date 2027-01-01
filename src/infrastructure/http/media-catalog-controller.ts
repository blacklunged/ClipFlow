import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { OperatorSession } from '../../modules/access/session.js';
import {
  type MaterialRole,
  MediaCatalogError,
  type MediaCatalogKind,
  type MediaCatalogService,
} from '../../modules/sources/media-catalog.js';
import type { MediaRole } from '../../modules/sources/work-artifacts.js';
import {
  MediaThumbnailError,
  type MediaThumbnailService,
} from '../media/media-thumbnail.js';
import {
  CatalogMediaRemovalError,
  type SqlCatalogMediaRemoval,
} from '../storage/sql-catalog-media-removal.js';

const kinds = new Set<MediaCatalogKind>(['source', 'material']);
const materialRoles = new Set<MaterialRole>([
  'background',
  'banner',
  'midroll',
  'audio',
  'other',
]);
const mediaRoles = new Set<MediaRole>(['video', 'audio', 'image', 'clip']);

function parseCatalogKind(value: unknown): MediaCatalogKind | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !kinds.has(value as MediaCatalogKind))
    throw new BadRequestException('INVALID_MEDIA_KIND');
  return value as MediaCatalogKind;
}

function parseMaterialRole(value: unknown): MaterialRole | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !materialRoles.has(value as MaterialRole))
    throw new BadRequestException('INVALID_MATERIAL_ROLE');
  return value as MaterialRole;
}

@Controller('api/v1/media')
export class MediaCatalogController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('MEDIA_CATALOG') private readonly catalog: MediaCatalogService,
    @Inject('CATALOG_MEDIA_REMOVAL')
    private readonly removal: SqlCatalogMediaRemoval,
  ) {}

  @Get()
  async list(
    @Req() request: IncomingMessage,
    @Query() query: Record<string, unknown>,
  ) {
    const { actorId } = this.session.require(request);
    const kind = parseCatalogKind(query.kind);
    const role = parseMaterialRole(query.role);
    const sort = query.sort === 'oldest' ? 'oldest' : 'recent';
    return this.catalog.list({
      actorId,
      kind,
      role,
      query: typeof query.q === 'string' ? query.q : undefined,
      tag: typeof query.tag === 'string' ? query.tag : undefined,
      sort,
    });
  }

  @Delete(':artifactId')
  async remove(
    @Req() request: IncomingMessage,
    @Param('artifactId') artifactId: string,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.removal.remove(actorId, artifactId);
    } catch (error) {
      if (error instanceof CatalogMediaRemovalError) {
        if (error.code === 'MEDIA_IN_USE')
          throw new ConflictException(
            'Файл используется в работе, разметке или пресете.',
          );
        throw new NotFoundException('Файл не найден.');
      }
      throw error;
    }
  }

  @Get(':artifactId')
  async get(
    @Req() request: IncomingMessage,
    @Param('artifactId') artifactId: string,
  ) {
    const { actorId } = this.session.require(request);
    const entry = await this.catalog.get(actorId, artifactId);
    if (!entry) throw new NotFoundException();
    return entry;
  }

  @Post(':artifactId/chroma-key')
  @HttpCode(200)
  async detectChromaKey(
    @Req() request: IncomingMessage,
    @Param('artifactId') artifactId: string,
  ) {
    const { actorId } = this.session.require(request, true);
    const entry = await this.catalog.get(actorId, artifactId);
    if (!entry || entry.removalPending) throw new NotFoundException();
    if (entry.materialRole !== 'banner' && entry.materialRole !== 'midroll')
      throw new BadRequestException('INVALID_MATERIAL_ROLE');
    await this.catalog.detectChromaKey(actorId, artifactId, true);
    return (await this.catalog.get(actorId, artifactId)) ?? entry;
  }
}

@Controller('api/v1/works')
export class WorkMediaLinkController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('MEDIA_CATALOG') private readonly catalog: MediaCatalogService,
  ) {}

  @Post(':workId/media/:artifactId/link')
  @HttpCode(200)
  async link(
    @Req() request: IncomingMessage,
    @Param('workId') workId: string,
    @Param('artifactId') artifactId: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(request, true);
    const value =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const roleValue = value.role;
    if (
      roleValue !== undefined &&
      (typeof roleValue !== 'string' || !mediaRoles.has(roleValue as MediaRole))
    )
      throw new BadRequestException('INVALID_MEDIA_ROLE');
    if (
      value.filename !== undefined &&
      (typeof value.filename !== 'string' || !value.filename.trim())
    )
      throw new BadRequestException('INVALID_FILENAME');
    try {
      const catalogKind = parseCatalogKind(value.catalogKind);
      const materialRole = parseMaterialRole(value.materialRole);
      const linked = await this.catalog.linkToWork({
        actorId,
        workId,
        artifactId,
        ...(roleValue === undefined ? {} : { role: roleValue as MediaRole }),
        ...(typeof value.filename === 'string'
          ? { filename: value.filename.trim() }
          : {}),
        ...(catalogKind ? { catalogKind } : {}),
        ...(materialRole ? { materialRole } : {}),
      });
      if (
        catalogKind === 'material' &&
        (materialRole === 'banner' || materialRole === 'midroll')
      )
        await this.catalog.detectChromaKey(actorId, artifactId);
      return {
        artifact: {
          id: linked.artifact.id,
          sha256: linked.artifact.sha256,
          sizeBytes: linked.artifact.sizeBytes,
          kind: linked.artifact.kind,
          mediaType: linked.artifact.mediaType,
        },
        link: {
          id: linked.link.id,
          workId: linked.link.workId,
          artifactId: linked.link.artifactId,
          role: linked.link.role,
          filename: linked.link.filename,
          createdAt: linked.link.createdAt,
        },
      };
    } catch (error) {
      if (error instanceof MediaCatalogError) {
        if (error.code === 'INVALID_MEDIA_ROLE')
          throw new BadRequestException(error.code);
        throw new NotFoundException(error.code);
      }
      throw error;
    }
  }
}

@Controller('api/v1/media')
export class MediaThumbnailController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('MEDIA_THUMBNAILS')
    private readonly thumbnails: MediaThumbnailService,
  ) {}

  @Get(':artifactId/thumbnail')
  async get(
    @Req() request: IncomingMessage,
    @Param('artifactId') artifactId: string,
    @Res() response: ServerResponse,
    @Query('positionMs') positionMs?: string,
  ): Promise<void> {
    const { actorId } = this.session.require(request);
    const position = positionMs === undefined ? undefined : Number(positionMs);
    if (
      positionMs !== undefined &&
      (typeof positionMs !== 'string' ||
        !/^\d+$/.test(positionMs) ||
        !Number.isSafeInteger(position))
    )
      throw new BadRequestException('INVALID_THUMBNAIL_POSITION');
    const abort = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) abort.abort();
    };
    response.once('close', onClose);
    try {
      const thumbnail = await this.thumbnails.get(
        actorId,
        artifactId,
        abort.signal,
        position,
      );
      response.setHeader('Content-Type', thumbnail.mediaType);
      response.setHeader('Content-Length', thumbnail.bytes.byteLength);
      response.setHeader(
        'Content-Disposition',
        'inline; filename="thumbnail.jpg"',
      );
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Cache-Control', 'private, max-age=900');
      response.setHeader('ETag', thumbnail.etag);
      response.end(thumbnail.bytes);
    } catch (error) {
      if (abort.signal.aborted) return;
      if (
        error instanceof MediaThumbnailError &&
        error.code === 'MEDIA_NOT_FOUND'
      )
        throw new NotFoundException();
      if (error instanceof MediaThumbnailError)
        throw new NotFoundException(error.code);
      throw error;
    } finally {
      response.off('close', onClose);
    }
  }
}

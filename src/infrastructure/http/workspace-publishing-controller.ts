import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Sql } from 'postgres';
import type { OperatorSession } from '../../modules/access/session.js';
import type { ClipLibrary } from '../../modules/clips/library/library.js';
import {
  MediaThumbnailError,
  type MediaThumbnailService,
} from '../media/media-thumbnail.js';
import type { ArtifactContentReader } from '../storage/artifact-content-reader.js';
import type { SqlArtifactRegistry } from '../storage/sql-artifact-registry.js';
import {
  type ArtifactBytesRemover,
  type SqlWorkspacePublishing,
  WorkspacePublishingError,
} from '../storage/sql-workspace-publishing.js';
import { sendArtifactBytes } from './artifact-bytes.js';

function publishFailure(error: unknown): never {
  if (error instanceof WorkspacePublishingError) {
    if (error.code === 'CLIP_NOT_FOUND' || error.code === 'CHANNEL_NOT_FOUND')
      throw new NotFoundException(error.code);
    if (
      error.code === 'CLIP_NOT_APPROVED' ||
      error.code === 'CLIP_MEDIA_REMOVED'
    )
      throw new ConflictException(error.code);
    if (
      error.code === 'MEDIA_REMOVAL_CONFLICT' ||
      error.code === 'MEDIA_REMOVED'
    )
      throw new ConflictException(error.code);
    if (
      error.code === 'INVALID_PUBLICATION' ||
      error.code === 'INVALID_CHANNEL'
    )
      throw new BadRequestException(error.code);
    throw new BadRequestException(error.code);
  }
  throw error;
}

@Controller('api/v1/publishing')
export class WorkspacePublishingController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('DATABASE') private readonly db: Sql,
    @Inject('LIBRARY') private readonly library: ClipLibrary,
    @Inject('WORKSPACE_PUBLISHING')
    private readonly publishing: SqlWorkspacePublishing,
    @Inject('ARTIFACT_BYTES_REMOVER')
    private readonly byteRemover: ArtifactBytesRemover,
    @Inject('ARTIFACTS') private readonly artifacts: SqlArtifactRegistry,
    @Inject('ARTIFACT_CONTENT')
    private readonly contentReader: ArtifactContentReader,
    @Inject('MEDIA_THUMBNAILS')
    private readonly thumbnails: MediaThumbnailService,
  ) {}

  @Get('review')
  async reviewQueue(
    @Req() req: IncomingMessage,
    @Query('state') state: string | undefined,
    @Query('query') query: string | undefined,
    @Query('runId') runId: string | undefined,
  ) {
    const { actorId } = this.session.require(req);
    const normalizedState = state ?? 'pending';
    if (!['pending', 'rejected', 'approved', 'all'].includes(normalizedState))
      throw new BadRequestException('INVALID_REVIEW_FILTER');
    const batch = runId?.trim() || null;
    const workRows = await this.db<{ id: string; title: string }[]>`
      select w.id, w.title from works w where w.owner_id = ${actorId}
        and (${batch}::text is null or exists (
          select 1 from workspace_runs r where r.id = ${batch}
            and r.actor_id = ${actorId} and r.source_work_id = w.id
        ))
      order by w.created_at desc, w.id`;
    const search = query?.trim();
    const perWork = await Promise.all(
      workRows.map(async (work) =>
        (
          await this.library.list(
            work.id,
            actorId,
            search && !work.title.toLowerCase().includes(search.toLowerCase())
              ? search
              : undefined,
            { searchSourceFilename: true },
          )
        ).map((version) => ({
          workId: work.id,
          sourceTitle: work.title,
          version,
        })),
      ),
    );
    const items = perWork.flat();
    const removedRows = await this.db<
      { versionId: string; status: 'detached' | 'pending' | 'deleted' }[]
    >`
      select m.version_id as "versionId", m.status from clip_version_media_removals m
      join clip_versions v on v.id = m.version_id
      join works w on w.id = v.work_id and w.owner_id = ${actorId}`;
    const removalStatus = new Map(
      removedRows.map((row) => [row.versionId, row.status]),
    );
    return items
      .filter(({ version }) => {
        if (batch && !version.clipId.startsWith(`workspace-${batch}-`))
          return false;
        if (normalizedState === 'all') return true;
        if (normalizedState === 'pending') return version.review === null;
        return version.review?.decision === normalizedState;
      })
      .map((item) => ({
        ...item,
        mediaRemoved: removalStatus.has(item.version.id),
        removalStatus: removalStatus.get(item.version.id) ?? null,
      }));
  }

  @Get('clip-versions/:id')
  async getVersion(@Req() req: IncomingMessage, @Param('id') id: string) {
    const { actorId } = this.session.require(req);
    const [row] = await this.db<{ workId: string }[]>`
      select v.work_id as "workId" from clip_versions v
      join works w on w.id = v.work_id and w.owner_id = ${actorId}
      where v.id = ${id}`;
    if (!row) throw new NotFoundException('CLIP_NOT_FOUND');
    try {
      const version = await this.library.get(row.workId, actorId, id);
      const [scene] = await this.db<
        {
          runId: string;
          sceneId: string;
          presetTitle: string;
          presetVersion: number;
        }[]
      >`
        select r.id as "runId", s.id as "sceneId",
          coalesce(nullif(r.preset_snapshot #>> '{preset,workspace,title}', ''), r.preset_id)
            as "presetTitle", r.preset_version as "presetVersion"
        from workspace_run_scenes s join workspace_runs r on r.id = s.run_id
        where r.actor_id = ${actorId} and r.source_work_id = ${row.workId}
          and (s.clip_version_id = ${id} or 'workspace-' || r.id || '-' || s.id = ${version.clipId})
        limit 1`;
      const [removed] = await this.db<
        { status: 'detached' | 'pending' | 'deleted' }[]
      >`
        select status from clip_version_media_removals where version_id = ${id}`;
      return {
        workId: row.workId,
        version,
        scene: scene ?? null,
        mediaRemoved: Boolean(removed),
        removalStatus: removed?.status ?? null,
      };
    } catch (error) {
      publishFailure(error);
    }
  }

  @Get('clip-versions/:id/history')
  async versionHistory(@Req() req: IncomingMessage, @Param('id') id: string) {
    const { actorId } = this.session.require(req);
    const [row] = await this.db<{ workId: string }[]>`
      select v.work_id as "workId" from clip_versions v
      join works w on w.id = v.work_id and w.owner_id = ${actorId}
      where v.id = ${id}`;
    if (!row) throw new NotFoundException('CLIP_NOT_FOUND');
    try {
      const versions = await this.library.history(row.workId, actorId, id);
      const removed = await this.db<
        { versionId: string; status: 'detached' | 'pending' | 'deleted' }[]
      >`
        select version_id as "versionId", status from clip_version_media_removals
        where version_id = any(${versions.map((version) => version.id)}::text[])`;
      const removalStatus = new Map(
        removed.map((item) => [item.versionId, item.status]),
      );
      return versions.map((version) => ({
        workId: row.workId,
        version,
        mediaRemoved: removalStatus.has(version.id),
        removalStatus: removalStatus.get(version.id) ?? null,
      }));
    } catch (error) {
      publishFailure(error);
    }
  }

  @Get('clip-versions/:id/content')
  async downloadVersion(
    @Req() req: IncomingMessage,
    @Param('id') id: string,
    @Res() res: ServerResponse,
  ) {
    const { actorId } = this.session.require(req);
    const [row] = await this.db<
      {
        workId: string;
        artifactId: string;
        mediaType: string | null;
        sizeBytes: string | number;
        filename: string;
        removed: boolean;
      }[]
    >`
      select v.work_id as "workId", v.artifact_id as "artifactId",
        a.media_type as "mediaType", a.size_bytes as "sizeBytes",
        v.filename, (m.version_id is not null) as removed
      from clip_versions v
      join works w on w.id = v.work_id and w.owner_id = ${actorId}
      join artifacts a on a.id = v.artifact_id
      left join clip_version_media_removals m on m.version_id = v.id
      where v.id = ${id}`;
    if (!row || row.removed) throw new NotFoundException('CLIP_MEDIA_REMOVED');
    const artifact = await this.artifacts.get(row.artifactId);
    if (!artifact) throw new NotFoundException('CLIP_UNAVAILABLE');
    const download =
      new URL(req.url ?? '/', 'http://clipflow.local').searchParams.get(
        'download',
      ) === '1';
    const safe = row.filename.replace(/[\\/\r\n"\0]/g, '_');
    const encoded = encodeURIComponent(safe).replace(
      /[!'()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    );
    res.setHeader(
      'Content-Disposition',
      `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encoded}`,
    );
    await sendArtifactBytes(req, res, artifact, this.contentReader);
  }

  @Get('clip-versions/:id/thumbnail')
  async thumbnailVersion(
    @Req() req: IncomingMessage,
    @Param('id') id: string,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { actorId } = this.session.require(req);
    const [row] = await this.db<{ artifactId: string }[]>`
      select v.artifact_id as "artifactId"
      from clip_versions v
      join works w on w.id = v.work_id and w.owner_id = ${actorId}
      left join clip_version_media_removals m on m.version_id = v.id
      where v.id = ${id} and m.version_id is null`;
    if (!row) throw new NotFoundException('CLIP_MEDIA_REMOVED');

    const abort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abort.abort();
    };
    res.once('close', onClose);
    try {
      const thumbnail = await this.thumbnails.get(
        actorId,
        row.artifactId,
        abort.signal,
      );
      res.setHeader('Content-Type', thumbnail.mediaType);
      res.setHeader('Content-Length', thumbnail.bytes.byteLength);
      res.setHeader(
        'Content-Disposition',
        'inline; filename="clip-thumbnail.jpg"',
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.end(thumbnail.bytes);
    } catch (error) {
      if (error instanceof MediaThumbnailError)
        throw new NotFoundException(error.code);
      throw error;
    } finally {
      res.off('close', onClose);
    }
  }

  @Post('clip-versions/:id/review')
  async decideReview(
    @Req() req: IncomingMessage,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const { actorId } = this.session.require(req, true);
    const [row] = await this.db<{ workId: string }[]>`
      select v.work_id as "workId" from clip_versions v
      join works w on w.id = v.work_id and w.owner_id = ${actorId}
      where v.id = ${id}`;
    if (!row) throw new NotFoundException('CLIP_NOT_FOUND');
    try {
      return await this.library.review(row.workId, actorId, id, body);
    } catch (error) {
      publishFailure(error);
    }
  }

  @Get('channels')
  channels(@Req() req: IncomingMessage) {
    this.session.require(req);
    return this.publishing.listChannels().catch(publishFailure);
  }

  @Post('channels')
  createChannel(
    @Req() req: IncomingMessage,
    @Body() body: {
      externalChannelId?: unknown;
      displayName?: unknown;
      channelUrl?: unknown;
    },
  ) {
    this.session.require(req, true);
    if (
      !body ||
      typeof body.externalChannelId !== 'string' ||
      typeof body.displayName !== 'string' ||
      (body.channelUrl !== undefined &&
        body.channelUrl !== null &&
        typeof body.channelUrl !== 'string')
    )
      throw new BadRequestException('INVALID_CHANNEL');
    return this.publishing
      .createChannel({
        externalChannelId: body.externalChannelId,
        displayName: body.displayName,
        channelUrl:
          typeof body.channelUrl === 'string' ? body.channelUrl : null,
      })
      .catch(publishFailure);
  }

  @Patch('channels/:id')
  updateChannel(
    @Req() req: IncomingMessage,
    @Param('id') id: string,
    @Body() body: { channelUrl?: unknown; currentCampaign?: unknown },
  ) {
    this.session.require(req, true);
    if (
      !body ||
      (body.channelUrl !== null && typeof body.channelUrl !== 'string') ||
      (body.currentCampaign !== null &&
        typeof body.currentCampaign !== 'string')
    )
      throw new BadRequestException('INVALID_CHANNEL');
    return this.publishing
      .updateChannel(id, {
        channelUrl:
          body.channelUrl === undefined
            ? null
            : (body.channelUrl as string | null),
        currentCampaign:
          body.currentCampaign === undefined
            ? null
            : (body.currentCampaign as string | null),
      })
      .catch(publishFailure);
  }

  @Get('publications')
  listManualPublications(
    @Req() req: IncomingMessage,
    @Query('accountId') accountId?: string,
    @Query('versionId') versionId?: string,
  ) {
    const { actorId } = this.session.require(req);
    return this.publishing
      .listManualPublications(actorId, { accountId, versionId })
      .catch(publishFailure);
  }

  @Post('publications')
  createManualPublication(
    @Req() req: IncomingMessage,
    @Body() body: Record<string, unknown>,
  ) {
    const { actorId } = this.session.require(req, true);
    if (
      !body ||
      typeof body.versionId !== 'string' ||
      typeof body.accountId !== 'string' ||
      typeof body.publishedUrl !== 'string' ||
      typeof body.publishedAt !== 'string'
    )
      throw new BadRequestException('INVALID_PUBLICATION');
    return this.publishing
      .createManualPublication(actorId, {
        versionId: body.versionId,
        accountId: body.accountId,
        publishedUrl: body.publishedUrl,
        publishedAt: body.publishedAt,
      })
      .catch(publishFailure);
  }

  @Delete('clip-versions/:id/media')
  async removeMedia(@Req() req: IncomingMessage, @Param('id') id: string) {
    const { actorId } = this.session.require(req, true);
    if (!this.byteRemover)
      throw new ServiceUnavailableException('MEDIA_REMOVAL_UNAVAILABLE');
    try {
      return await this.publishing.removeClipMedia(
        actorId,
        id,
        this.byteRemover,
      );
    } catch (error) {
      publishFailure(error);
    }
  }
}

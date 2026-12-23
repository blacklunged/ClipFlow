import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import postgres from 'postgres';
import { apiPort } from './config.js';
import { SqlArtifactRegistry } from './infrastructure/storage/sql-artifact-registry.js';
import { OperatorSession } from './modules/access/session.js';
import { verifyManualResult } from './modules/access/verify-result.js';
import { WorkExchange } from './modules/pipeline/exchange.js';
import {
  type ManualResult,
  RevisionConflict,
  WorkRepository,
} from './modules/pipeline/work.js';
import { LocalAcceptedObjects } from './modules/sources/accepted-object.js';

@Controller('health')
class HealthController {
  @Get() health(): { status: string } {
    return { status: 'ok' };
  }
}

@Controller('api/v1/session')
class SessionController {
  constructor(@Inject('SESSION') private readonly session: OperatorSession) {}
  @Post() login(
    @Body() body: { token?: unknown },
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    if (typeof body?.token !== 'string')
      throw new BadRequestException('token required');
    return this.session.login(body.token, response);
  }
  @Get() current(@Req() request: IncomingMessage) {
    return this.session.require(request);
  }
}

@Controller('api/v1/works')
class WorksController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('WORKS') private readonly works: WorkRepository,
    @Inject('EXCHANGE') private readonly exchange: WorkExchange,
    @Inject('ARTIFACTS') private readonly artifacts: SqlArtifactRegistry,
  ) {}
  @Post() async create(
    @Req() request: IncomingMessage,
    @Body() body: { title?: unknown },
  ) {
    const { actorId } = this.session.require(request, true);
    if (typeof body?.title !== 'string' || !body.title.trim())
      throw new BadRequestException('title required');
    return this.works.create(
      `work-${randomUUID()}`,
      body.title.trim(),
      actorId,
    );
  }
  @Get(':id') async get(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request);
    const work = await this.works.get(id, actorId);
    if (!work) throw new NotFoundException();
    return work;
  }
  @Post(':id/imports') async import(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Body() body: { expectedRevision?: unknown; result?: ManualResult },
  ) {
    const { actorId } = this.session.require(request, true);
    if (
      !Number.isSafeInteger(body?.expectedRevision) ||
      !body?.result ||
      typeof body.result !== 'object' ||
      body.result.actorId !== actorId ||
      (body.result.kind === 'highlight' &&
        body.result.payload?.workId !== id) ||
      (body.result.kind === 'pipelineStep' &&
        body.result.payload?.workId !== id)
    )
      throw new BadRequestException('invalid manual result');
    if (
      body.result.kind === 'pipelineStep' &&
      (body.result.validationStatus === 'accepted' ||
        body.result.payload?.status === 'accepted')
    )
      throw new BadRequestException(
        'pipeline step cannot be accepted without a verified result',
      );
    try {
      await verifyManualResult(body.result, this.artifacts);
      await this.works.addManualResult(
        id,
        actorId,
        body.expectedRevision as number,
        body.result,
      );
    } catch (error) {
      if (
        error instanceof RevisionConflict ||
        (error as { code?: string }).code === '23505'
      )
        throw new ConflictException('revision conflict');
      if (error instanceof Error && error.message === 'ARTIFACT_MISMATCH')
        throw new ConflictException('referenced artifact is unavailable');
      if (
        error instanceof Error &&
        (error.message.startsWith('INVALID_') ||
          error.message.startsWith('UNSUPPORTED_') ||
          error.message === 'ACTOR_MISMATCH')
      )
        throw new BadRequestException(error.message);
      throw error;
    }
    return this.works.get(id, actorId);
  }
  @Post(':id/exports') async export(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const { actorId } = this.session.require(request, true);
    try {
      return await this.exchange.export(id, actorId);
    } catch (error) {
      if (error instanceof Error && error.message === 'ARTIFACT_MISMATCH')
        throw new ConflictException('referenced artifact is unavailable');
      if (error instanceof Error && error.message === 'INVALID_MANIFEST')
        throw new NotFoundException();
      throw error;
    }
  }
}

@Controller('api/v1/artifacts')
class ArtifactsController {
  constructor(
    @Inject('SESSION') private readonly session: OperatorSession,
    @Inject('WORKS') private readonly works: WorkRepository,
    @Inject('ARTIFACTS') private readonly artifacts: SqlArtifactRegistry,
    @Inject('OBJECTS') private readonly objects: LocalAcceptedObjects,
  ) {}
  private async permitted(request: IncomingMessage, id: string) {
    const { actorId } = this.session.require(request);
    if (!(await this.works.hasArtifactReference(actorId, id)))
      throw new NotFoundException();
    const artifact = await this.artifacts.get(id);
    if (!artifact) throw new NotFoundException();
    return artifact;
  }
  @Get(':id') async get(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
  ) {
    const artifact = await this.permitted(request, id);
    return {
      id: artifact.id,
      sha256: artifact.sha256,
      sizeBytes: artifact.sizeBytes,
    };
  }
  @Get(':id/content') async content(
    @Req() request: IncomingMessage,
    @Param('id') id: string,
    @Res() response: ServerResponse,
  ): Promise<void> {
    const artifact = await this.permitted(request, id);
    let stream: Awaited<ReturnType<LocalAcceptedObjects['open']>>;
    try {
      const grant = await this.objects.grant(id, 60_000);
      stream = await this.objects.open(grant);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' ||
        (error instanceof Error && error.message === 'NOT_FOUND')
      )
        throw new NotFoundException();
      throw error;
    }
    response.setHeader('Content-Type', 'application/octet-stream');
    response.setHeader('Content-Length', artifact.sizeBytes);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader(
      'Content-Disposition',
      'attachment; filename="artifact.bin"',
    );
    await pipeline(stream, response);
  }
}

async function bootstrap(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const actorId = process.env.CLIPFLOW_OPERATOR_ID;
  const token = process.env.CLIPFLOW_OPERATOR_TOKEN;
  if (!databaseUrl || !actorId || !token)
    throw new Error(
      'DATABASE_URL, CLIPFLOW_OPERATOR_ID and CLIPFLOW_OPERATOR_TOKEN are required',
    );
  const db = postgres(databaseUrl);
  const session = new OperatorSession(actorId, token);
  const works = new WorkRepository(db);
  const artifacts = new SqlArtifactRegistry(db, 'video', 'video/mp4');
  const objects = new LocalAcceptedObjects(
    process.env.CLIPFLOW_ARTIFACT_DIR ?? '.',
    artifacts,
  );
  const exchange = new WorkExchange(works, artifacts);
  @Module({
    controllers: [
      HealthController,
      SessionController,
      WorksController,
      ArtifactsController,
    ],
    providers: [
      { provide: 'SESSION', useValue: session },
      { provide: 'WORKS', useValue: works },
      { provide: 'ARTIFACTS', useValue: artifacts },
      { provide: 'OBJECTS', useValue: objects },
      { provide: 'EXCHANGE', useValue: exchange },
    ],
  })
  class AppModule {}
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(apiPort(process.env.PORT), '127.0.0.1');
}

void bootstrap();

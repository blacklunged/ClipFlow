import { createHash, createHmac } from 'node:crypto';
import {
  S3SourceError,
  type S3ObjectInfo,
  type S3ObjectLocation,
  type S3ObjectRead,
  type S3ObjectSource,
} from '../../modules/sources/s3-import.js';

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

export interface S3ObjectClientOptions {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  timeoutMs?: number;
}

type Query = Record<string, string | undefined>;

function sha256Hex(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQuery(query: Query): string {
  return Object.entries(query)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)])
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => {
      if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
      if (leftValue === rightValue) return 0;
      return leftValue < rightValue ? -1 : 1;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function amzDate(date: Date): string {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

async function* readBody(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) return;
      if (item.value) yield item.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Small AWS Signature V4 client for the read-only operations used by source import. */
export class S3ObjectClient implements S3ObjectSource {
  private readonly endpoint: URL;
  private readonly timeoutMs: number;
  private readonly forcePathStyle: boolean;

  constructor(private readonly options: S3ObjectClientOptions) {
    this.endpoint = new URL(options.endpoint);
    if (!['http:', 'https:'].includes(this.endpoint.protocol))
      throw new TypeError('S3 endpoint must use http or https');
    if (!options.region || !options.accessKeyId || !options.secretAccessKey)
      throw new TypeError('S3 region and credentials are required');
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.forcePathStyle = options.forcePathStyle ?? true;
  }

  async head(
    location: S3ObjectLocation,
    signal?: AbortSignal,
  ): Promise<S3ObjectInfo> {
    const response = await this.request(
      'HEAD',
      location.bucket,
      location.key,
      location.versionId ? { versionId: location.versionId } : {},
      undefined,
      undefined,
      signal,
    );
    await response.body?.cancel().catch(() => undefined);
    return this.objectInfo(response, location);
  }

  async open(
    location: S3ObjectLocation,
    signal?: AbortSignal,
  ): Promise<S3ObjectRead> {
    const response = await this.request(
      'GET',
      location.bucket,
      location.key,
      location.versionId ? { versionId: location.versionId } : {},
      undefined,
      undefined,
      signal,
    );
    const info = this.objectInfo(response, location);
    if (!response.body)
      throw new S3SourceError('INVALID_RESPONSE', 'empty response body');
    return { ...info, body: readBody(response.body) };
  }

  async putObject(
    location: S3ObjectLocation,
    body: Uint8Array,
    contentType = 'application/octet-stream',
    signal?: AbortSignal,
  ): Promise<S3ObjectInfo> {
    const response = await this.request(
      'PUT',
      location.bucket,
      location.key,
      location.versionId ? { versionId: location.versionId } : {},
      body,
      contentType,
      signal,
    );
    const info = {
      ...this.objectInfo(response, location),
      sizeBytes: body.byteLength,
    };
    await response.body?.cancel().catch(() => undefined);
    return info;
  }

  async createBucket(bucket: string, signal?: AbortSignal): Promise<void> {
    const response = await this.request(
      'PUT',
      bucket,
      undefined,
      {},
      new Uint8Array(),
      undefined,
      signal,
      true,
      [409],
    );
    await response.body?.cancel().catch(() => undefined);
  }

  async enableVersioning(bucket: string, signal?: AbortSignal): Promise<void> {
    const xml = new TextEncoder().encode(
      '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>',
    );
    const response = await this.request(
      'PUT',
      bucket,
      undefined,
      { versioning: '' },
      xml,
      'application/xml',
      signal,
      true,
    );
    await response.body?.cancel().catch(() => undefined);
  }

  private objectInfo(
    response: Response,
    location: S3ObjectLocation,
  ): S3ObjectInfo {
    const length = response.headers.get('content-length');
    const sizeBytes = length === null ? Number.NaN : Number(length);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
      throw new S3SourceError(
        'INVALID_RESPONSE',
        'content-length is missing or invalid',
      );
    const etag = response.headers.get('etag');
    if (!etag) throw new S3SourceError('INVALID_RESPONSE', 'ETag is missing');
    const rawVersion = response.headers.get('x-amz-version-id');
    return {
      bucket: location.bucket,
      key: location.key,
      versionId: rawVersion && rawVersion !== 'null' ? rawVersion : null,
      etag,
      sizeBytes,
      lastModified: response.headers.get('last-modified'),
    };
  }

  private async request(
    method: 'GET' | 'HEAD' | 'PUT',
    bucket: string,
    key: string | undefined,
    query: Query,
    body: Uint8Array | undefined,
    contentType: string | undefined,
    signal?: AbortSignal,
    allowBucketPath = false,
    allowedStatuses: readonly number[] = [],
  ): Promise<Response> {
    const target = this.target(bucket, key, allowBucketPath);
    const queryString = canonicalQuery(query);
    const url = `${target.origin}${target.canonicalUri}${queryString ? `?${queryString}` : ''}`;
    const timestamp = new Date();
    const dateTime = amzDate(timestamp);
    const date = dateTime.slice(0, 8);
    const payloadHash = body ? sha256Hex(body) : EMPTY_SHA256;
    const signed: Record<string, string> = {
      host: target.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': dateTime,
      ...(this.options.sessionToken
        ? { 'x-amz-security-token': this.options.sessionToken }
        : {}),
      ...(contentType ? { 'content-type': contentType } : {}),
    };
    const signedHeaders = Object.keys(signed).sort();
    const canonicalHeaders = signedHeaders
      .map((name) => `${name}:${signed[name].trim().replace(/\s+/g, ' ')}\n`)
      .join('');
    const signedHeaderList = signedHeaders.join(';');
    const canonicalRequest = [
      method,
      target.canonicalUri,
      queryString,
      canonicalHeaders,
      signedHeaderList,
      payloadHash,
    ].join('\n');
    const scope = `${date}/${this.options.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      dateTime,
      scope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    const signingKey = hmac(
      hmac(
        hmac(
          hmac(`AWS4${this.options.secretAccessKey}`, date),
          this.options.region,
        ),
        's3',
      ),
      'aws4_request',
    );
    const signature = createHmac('sha256', signingKey)
      .update(stringToSign)
      .digest('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.options.accessKeyId}/${scope}, SignedHeaders=${signedHeaderList}, Signature=${signature}`;
    const headers: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': dateTime,
      Authorization: authorization,
      ...(this.options.sessionToken
        ? { 'x-amz-security-token': this.options.sessionToken }
        : {}),
      ...(contentType ? { 'content-type': contentType } : {}),
    };
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body ? Buffer.from(body) : undefined,
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted)
        throw new S3SourceError('ABORTED', 'S3 request cancelled');
      throw new S3SourceError(
        'UNAVAILABLE',
        error instanceof Error ? error.message : 'S3 request failed',
      );
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      throw new S3SourceError('NOT_FOUND');
    }
    if (response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new S3SourceError('ACCESS_DENIED');
    }
    if (!response.ok && !allowedStatuses.includes(response.status)) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new S3SourceError(
        'UNAVAILABLE',
        `S3 HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      );
    }
    return response;
  }

  private target(
    bucket: string,
    key: string | undefined,
    bucketPath: boolean,
  ): { origin: string; host: string; canonicalUri: string } {
    const basePath = this.endpoint.pathname.replace(/\/+$/, '');
    const keyPath =
      key === undefined ? '' : key.split('/').map(encodeRfc3986).join('/');
    let host = this.endpoint.host;
    let path: string;
    if (!this.forcePathStyle && !bucketPath) {
      host = `${bucket}.${this.endpoint.hostname}${this.endpoint.port ? `:${this.endpoint.port}` : ''}`;
      path = `${basePath}/${keyPath}`;
    } else {
      path = `${basePath}/${encodeRfc3986(bucket)}${keyPath ? `/${keyPath}` : ''}`;
    }
    return {
      origin: `${this.endpoint.protocol}//${host}`,
      host,
      canonicalUri: path || '/',
    };
  }
}

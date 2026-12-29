import { createHash, createHmac } from 'node:crypto';

export const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

export type S3Query = Record<string, string | undefined>;

export interface S3RequesterOptions {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle?: boolean;
  timeoutMs?: number;
}

export interface S3RequestInput {
  method: 'GET' | 'HEAD' | 'PUT' | 'POST' | 'DELETE';
  bucket: string;
  key?: string;
  query?: S3Query;
  body?: Uint8Array;
  contentType?: string;
  extraHeaders?: Record<string, string>;
  signal?: AbortSignal;
  /** Bucket-level calls (bucket create, versioning) keep the bucket in the query/path root. */
  allowBucketPath?: boolean;
  /** HTTP statuses that are returned to the caller instead of mapped to an error. */
  allowedStatuses?: readonly number[];
}

export class S3HttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryable: boolean,
    detail?: string,
  ) {
    super(detail ? `S3 HTTP ${status}: ${detail}` : `S3 HTTP ${status}`);
  }
}

export function sha256Hex(value: Uint8Array | string): string {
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

export function canonicalQuery(query: S3Query): string {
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

function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/**
 * Minimal AWS Signature V4 HTTP client shared by the read-only import client and
 * the durable object store. It keeps the endpoint, bucket and signing details in
 * the infrastructure layer.
 */
export class S3Requester {
  private readonly endpoint: URL;
  private readonly timeoutMs: number;
  private readonly forcePathStyle: boolean;

  constructor(private readonly options: S3RequesterOptions) {
    this.endpoint = new URL(options.endpoint);
    if (!['http:', 'https:'].includes(this.endpoint.protocol))
      throw new TypeError('S3 endpoint must use http or https');
    if (!options.region || !options.accessKeyId || !options.secretAccessKey)
      throw new TypeError('S3 region and credentials are required');
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.forcePathStyle = options.forcePathStyle ?? true;
  }

  async request(input: S3RequestInput): Promise<Response> {
    const target = this.target(
      input.bucket,
      input.key,
      input.allowBucketPath ?? false,
    );
    const queryString = canonicalQuery(input.query ?? {});
    const url = `${target.origin}${target.canonicalUri}${
      queryString ? `?${queryString}` : ''
    }`;
    const timestamp = new Date();
    const dateTime = amzDate(timestamp);
    const date = dateTime.slice(0, 8);
    const payloadHash = input.body ? sha256Hex(input.body) : EMPTY_SHA256;
    const extraHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(input.extraHeaders ?? {}))
      extraHeaders[name.toLowerCase()] = value;
    const signed: Record<string, string> = {
      host: target.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': dateTime,
      ...(this.options.sessionToken
        ? { 'x-amz-security-token': this.options.sessionToken }
        : {}),
      ...(input.contentType ? { 'content-type': input.contentType } : {}),
      ...extraHeaders,
    };
    const signedHeaders = Object.keys(signed).sort();
    const canonicalHeaders = signedHeaders
      .map((name) => `${name}:${signed[name].trim().replace(/\s+/g, ' ')}\n`)
      .join('');
    const signedHeaderList = signedHeaders.join(';');
    const canonicalRequest = [
      input.method,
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
      ...(input.contentType ? { 'content-type': input.contentType } : {}),
      ...extraHeaders,
    };
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = input.signal
      ? AbortSignal.any([input.signal, timeout])
      : timeout;
    let response: Response;
    try {
      response = await fetch(url, {
        method: input.method,
        headers,
        body: input.body ? Buffer.from(input.body) : undefined,
        signal: combined,
      });
    } catch (error) {
      if (input.signal?.aborted)
        throw new S3HttpError(0, false, 'request aborted');
      throw new S3HttpError(
        0,
        true,
        error instanceof Error ? error.message : 'S3 request failed',
      );
    }
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      throw new S3HttpError(404, false, 'not found');
    }
    if (response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new S3HttpError(403, false, 'access denied');
    }
    if (
      !response.ok &&
      !(input.allowedStatuses ?? []).includes(response.status)
    ) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      await response.body?.cancel().catch(() => undefined);
      throw new S3HttpError(
        response.status,
        retryableStatus(response.status),
        detail,
      );
    }
    return response;
  }

  target(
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
      host = `${bucket}.${this.endpoint.hostname}${
        this.endpoint.port ? `:${this.endpoint.port}` : ''
      }`;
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

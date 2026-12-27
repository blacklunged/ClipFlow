import type { ClientRequest, IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import {
  encodeVersionIdentity,
  RemoteSourceError,
  type RemoteContentRange,
  type RemoteHttpRequest,
  type RemoteHttpResponse,
  type SourceUrlNormalizer,
} from '../../modules/sources/remote-source.js';
import type { SourceNetworkPolicyPort } from './source-network-policy.js';

export interface SourceHttpsTransport {
  request(options: RequestOptions): ClientRequest;
}

class NodeSourceHttpsTransport implements SourceHttpsTransport {
  request(options: RequestOptions): ClientRequest {
    return httpsRequest(options);
  }
}

export interface SourceHttpClientOptions {
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly maxRedirects: number;
  readonly maxHeaderBytes: number;
  readonly transport?: SourceHttpsTransport;
}

function requirePositive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function requireNonnegative(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a nonnegative integer`);
  return value;
}

function singleHeader(
  headers: IncomingMessage['headers'],
  name: string,
): string | null {
  const value = headers[name];
  if (value === undefined) return null;
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

function parseNonnegativeInteger(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseContentRange(value: string | null): RemoteContentRange | null {
  if (!value) return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(value.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    (total !== null && !Number.isSafeInteger(total)) ||
    start < 0 ||
    end < start ||
    (total !== null && end >= total)
  )
    return null;
  return { start, end, total };
}

function rawHeaderBytes(message: IncomingMessage): number {
  let total = 2;
  for (let index = 0; index + 1 < message.rawHeaders.length; index += 2) {
    total +=
      Buffer.byteLength(message.rawHeaders[index] ?? '') +
      Buffer.byteLength(message.rawHeaders[index + 1] ?? '') +
      4;
  }
  return total;
}

function isRedirect(statusCode: number): boolean {
  return [301, 302, 303, 307, 308].includes(statusCode);
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function mapTransportError(error: unknown): RemoteSourceError {
  if (error instanceof RemoteSourceError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NODATA')
    return new RemoteSourceError('SOURCE_DNS_FAILED');
  if (
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    code === 'ERR_SOCKET_CONNECTION_TIMEOUT'
  )
    return new RemoteSourceError('SOURCE_TIMEOUT');
  if (code === 'ABORT_ERR') return new RemoteSourceError('SOURCE_ABORTED');
  if (code === 'HPE_HEADER_OVERFLOW')
    return new RemoteSourceError('SOURCE_LIMIT_EXCEEDED');
  return new RemoteSourceError('SOURCE_TRANSPORT_ERROR');
}

function safeRangeHeader(value: string): string | null {
  if (value.length === 0 || value.length > 1024) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return null;
  }
  return value;
}

export class SourceHttpClient {
  private readonly transport: SourceHttpsTransport;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxRedirects: number;
  private readonly maxHeaderBytes: number;

  constructor(
    private readonly urls: SourceUrlNormalizer,
    private readonly policy: SourceNetworkPolicyPort,
    options: SourceHttpClientOptions,
  ) {
    this.transport = options.transport ?? new NodeSourceHttpsTransport();
    this.timeoutMs = requirePositive(options.timeoutMs, 'timeoutMs');
    this.idleTimeoutMs = requirePositive(
      options.idleTimeoutMs,
      'idleTimeoutMs',
    );
    this.maxRedirects = requireNonnegative(
      options.maxRedirects,
      'maxRedirects',
    );
    this.maxHeaderBytes = requirePositive(
      options.maxHeaderBytes,
      'maxHeaderBytes',
    );
  }

  async open(input: RemoteHttpRequest): Promise<RemoteHttpResponse> {
    const timeoutMs = requirePositive(
      input.timeoutMs ?? this.timeoutMs,
      'timeoutMs',
    );
    const idleTimeoutMs = requirePositive(
      input.idleTimeoutMs ?? this.idleTimeoutMs,
      'idleTimeoutMs',
    );
    requirePositive(input.maxBodyBytes, 'maxBodyBytes');

    let target = this.urls.normalize(input.url);
    let failure: RemoteSourceError | undefined;
    let currentRequest: ClientRequest | undefined;
    let currentResponse: IncomingMessage | undefined;
    let overallTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let cleaned = false;

    const clearIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = undefined;
    };
    const clearTimers = () => {
      if (overallTimer) clearTimeout(overallTimer);
      overallTimer = undefined;
      clearIdle();
    };
    const detachAbort = () =>
      input.signal?.removeEventListener('abort', onAbort);
    const fail = (code: RemoteSourceError['code']) => {
      if (failure) return;
      failure = new RemoteSourceError(code);
      clearTimers();
      currentResponse?.destroy(failure);
      currentRequest?.destroy(failure);
    };
    const onAbort = () => fail('SOURCE_ABORTED');
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimers();
      detachAbort();
      currentResponse?.destroy();
    };
    const armIdle = () => {
      clearIdle();
      if (failure) return;
      idleTimer = setTimeout(() => fail('SOURCE_TIMEOUT'), idleTimeoutMs);
    };

    if (input.signal?.aborted) fail('SOURCE_ABORTED');
    else input.signal?.addEventListener('abort', onAbort, { once: true });
    overallTimer = setTimeout(() => fail('SOURCE_TIMEOUT'), timeoutMs);

    const rejectIfFailed = () => {
      if (failure) throw failure;
    };

    const requestHop = (hopUrl: typeof target): Promise<IncomingMessage> => {
      rejectIfFailed();
      return this.policy.resolveAllowed(hopUrl.host).then((resolved) => {
        rejectIfFailed();
        const hostname = stripBrackets(hopUrl.host);
        const headers: Record<string, string> = {
          Host: hopUrl.host,
          Accept: 'application/octet-stream',
          'Accept-Encoding': 'identity',
          'User-Agent': 'ClipFlow/0.1',
        };
        if (input.range) {
          headers.Range = `bytes=${input.range.offsetBytes}-`;
          const ifRange = safeRangeHeader(input.range.ifRange);
          if (!ifRange) {
            fail('SOURCE_RANGE_CONFLICT');
            throw failure;
          }
          headers['If-Range'] = ifRange;
        }
        return new Promise<IncomingMessage>((resolve, reject) => {
          let request: ClientRequest;
          try {
            request = this.transport.request({
              protocol: 'https:',
              hostname: resolved.address,
              port: hopUrl.port,
              servername: isIP(hostname) ? undefined : hostname,
              path: `${new URL(hopUrl.url).pathname}${new URL(hopUrl.url).search}`,
              method: 'GET',
              headers,
              agent: false,
              maxHeaderSize: this.maxHeaderBytes,
              signal: input.signal,
            } as RequestOptions);
          } catch (error) {
            reject(mapTransportError(error));
            return;
          }
          currentRequest = request;
          armIdle();
          request.once('response', (response) => {
            clearIdle();
            currentResponse = response;
            if (failure) {
              response.destroy(failure);
              reject(failure);
              return;
            }
            resolve(response);
          });
          request.once('error', (error) => {
            clearIdle();
            if (failure) reject(failure);
            else reject(mapTransportError(error));
          });
          request.end();
        });
      });
    };

    try {
      let redirects = 0;
      let response: IncomingMessage;
      while (true) {
        response = await requestHop(target);
        if (rawHeaderBytes(response) > this.maxHeaderBytes) {
          response.destroy();
          throw new RemoteSourceError('SOURCE_LIMIT_EXCEEDED');
        }
        const statusCode = response.statusCode ?? 0;
        if (!isRedirect(statusCode)) break;
        const location = singleHeader(response.headers, 'location');
        response.destroy();
        currentResponse = undefined;
        if (!location) throw new RemoteSourceError('SOURCE_REDIRECT_INVALID');
        if (redirects >= this.maxRedirects)
          throw new RemoteSourceError('SOURCE_REDIRECT_LIMIT');
        let next: string;
        try {
          next = new URL(location, target.url).href;
        } catch {
          throw new RemoteSourceError('SOURCE_REDIRECT_INVALID');
        }
        try {
          target = this.urls.normalize(next);
        } catch {
          throw new RemoteSourceError('SOURCE_REDIRECT_INVALID');
        }
        redirects += 1;
      }

      if (rawHeaderBytes(response) > this.maxHeaderBytes)
        throw new RemoteSourceError('SOURCE_LIMIT_EXCEEDED');
      const encoding = singleHeader(response.headers, 'content-encoding');
      if (encoding && encoding.trim().toLowerCase() !== 'identity')
        throw new RemoteSourceError('SOURCE_UNSUPPORTED_ENCODING');

      const statusCode = response.statusCode ?? 0;
      const contentLength = parseNonnegativeInteger(
        singleHeader(response.headers, 'content-length'),
      );
      if (
        contentLength !== null &&
        (statusCode === 200 || statusCode === 206) &&
        contentLength > input.maxBodyBytes
      )
        throw new RemoteSourceError('SOURCE_LIMIT_EXCEEDED');

      const etag = singleHeader(response.headers, 'etag');
      const lastModified = singleHeader(response.headers, 'last-modified');
      const responseBody = response;
      const dispose = () => cleanup();
      const body: AsyncIterable<Uint8Array> = {
        async *[Symbol.asyncIterator]() {
          let received = 0;
          try {
            armIdle();
            for await (const value of responseBody) {
              clearIdle();
              rejectIfFailed();
              const chunk =
                value instanceof Uint8Array
                  ? value
                  : Buffer.from(value as string);
              received += chunk.byteLength;
              if (
                !Number.isSafeInteger(received) ||
                received > input.maxBodyBytes
              )
                fail('SOURCE_LIMIT_EXCEEDED');
              rejectIfFailed();
              yield chunk;
              armIdle();
            }
            rejectIfFailed();
          } catch (error) {
            if (failure) throw failure;
            throw mapTransportError(error);
          } finally {
            cleanup();
          }
        },
      };

      return {
        statusCode,
        contentType: singleHeader(response.headers, 'content-type'),
        contentLength,
        contentRange: parseContentRange(
          singleHeader(response.headers, 'content-range'),
        ),
        etag,
        lastModified,
        versionIdentity: encodeVersionIdentity({ etag, lastModified }),
        body,
        dispose,
      };
    } catch (error) {
      cleanup();
      if (error instanceof RemoteSourceError) throw error;
      throw mapTransportError(error);
    }
  }
}

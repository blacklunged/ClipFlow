import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

export interface RangeByteResource {
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly etag: string;
  openRange(
    start: number,
    end: number,
    signal?: AbortSignal,
  ): Promise<NodeJS.ReadableStream>;
}

export type ByteRangeResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'unsatisfiable' }
  | {
      readonly kind: 'satisfiable';
      readonly start: number;
      readonly end: number;
    };

export function parseByteRange(
  header: string | readonly string[] | undefined,
  sizeBytes: number,
): ByteRangeResult {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
    throw new RangeError('sizeBytes must be a nonnegative safe integer');
  if (header === undefined) return { kind: 'none' };
  const value = Array.isArray(header) ? header.join(',') : header;
  if (typeof value !== 'string') return { kind: 'unsatisfiable' };
  const trimmed = value.trim();
  if (!trimmed.startsWith('bytes=')) return { kind: 'unsatisfiable' };
  const specification = trimmed.slice('bytes='.length);
  if (specification.includes(',')) return { kind: 'unsatisfiable' };
  const match = /^(\d*)-(\d*)$/.exec(specification);
  if (!match || (match[1] === '' && match[2] === ''))
    return { kind: 'unsatisfiable' };
  if (sizeBytes === 0) return { kind: 'unsatisfiable' };

  if (match[1] === '') {
    const suffix = match[2] as string;
    if (!/^\d+$/.test(suffix)) return { kind: 'unsatisfiable' };
    const suffixLength = Number(suffix);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0)
      return { kind: 'unsatisfiable' };
    return {
      kind: 'satisfiable',
      start: Math.max(0, sizeBytes - suffixLength),
      end: sizeBytes - 1,
    };
  }

  const startText = match[1] as string;
  if (!/^\d+$/.test(startText)) return { kind: 'unsatisfiable' };
  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 0 || start >= sizeBytes)
    return { kind: 'unsatisfiable' };
  let end = sizeBytes - 1;
  if (match[2] !== '') {
    if (!/^\d+$/.test(match[2] as string)) return { kind: 'unsatisfiable' };
    const requestedEnd = Number(match[2]);
    if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start)
      return { kind: 'unsatisfiable' };
    end = Math.min(requestedEnd, sizeBytes - 1);
  }
  return { kind: 'satisfiable', start, end };
}

export interface PreviewRangeResponseOptions {
  readonly cacheControl?: string;
}

/** Streams a derived preview object without ever exposing its storage identity. */
export async function sendPreviewBytes(
  request: IncomingMessage,
  response: ServerResponse,
  resource: RangeByteResource,
  options: PreviewRangeResponseOptions = {},
): Promise<void> {
  if (
    !Number.isSafeInteger(resource.sizeBytes) ||
    resource.sizeBytes < 0 ||
    !resource.mediaType ||
    !resource.etag
  )
    throw new RangeError('invalid preview byte resource');
  const method = (request.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': 0 });
    response.end();
    return;
  }

  const commonHeaders: Record<string, string | number> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': options.cacheControl ?? 'private, max-age=3600, immutable',
    'Content-Type': resource.mediaType,
    ETag: resource.etag,
    'X-Content-Type-Options': 'nosniff',
  };
  const ifRange = request.headers['if-range'];
  const rangeHeader =
    ifRange === undefined ||
    (typeof ifRange === 'string' && ifRange.trim() === resource.etag)
      ? request.headers.range
      : undefined;
  const range = parseByteRange(rangeHeader, resource.sizeBytes);

  if (range.kind === 'unsatisfiable') {
    response.writeHead(416, {
      ...commonHeaders,
      'Content-Range': `bytes */${resource.sizeBytes}`,
      'Content-Length': 0,
    });
    response.end();
    return;
  }

  const start = range.kind === 'satisfiable' ? range.start : 0;
  const end = range.kind === 'satisfiable' ? range.end : resource.sizeBytes - 1;
  const statusCode = range.kind === 'satisfiable' ? 206 : 200;
  const length = resource.sizeBytes === 0 ? 0 : end - start + 1;
  const headers: Record<string, string | number> = {
    ...commonHeaders,
    'Content-Length': length,
    ...(range.kind === 'satisfiable'
      ? { 'Content-Range': `bytes ${start}-${end}/${resource.sizeBytes}` }
      : {}),
  };
  if (method === 'HEAD' || length === 0) {
    response.writeHead(statusCode, headers);
    response.end();
    return;
  }

  const abort = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) abort.abort();
  };
  response.once('close', onClose);
  try {
    const stream = await resource.openRange(start, end, abort.signal);
    response.writeHead(statusCode, headers);
    await pipeline(stream, response);
  } finally {
    response.off('close', onClose);
  }
}

import type { SourceWindowInput, SourceWindowPreviewView } from './api.js';

export const SOURCE_WINDOW_PROFILE = 'source-window-360p';

export interface SourceWindowContext {
  sourceArtifactId: string;
  sourceDurationMs: number | null;
  startMs: number | null;
  punchlineMs: number | null;
  endMs: number | null;
}

export interface SourceWindowApi {
  createSourceWindow(
    workId: string,
    input: SourceWindowInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<SourceWindowPreviewView>;
  getPreviewContent(
    workId: string,
    contentUrl: string,
    signal?: AbortSignal,
  ): Promise<Blob>;
  getSourceWindowContent(
    workId: string,
    previewId: string,
    signal?: AbortSignal,
  ): Promise<Blob>;
}

export interface SourceWindowTransport {
  create(
    input: SourceWindowInput,
    signal: AbortSignal,
  ): Promise<SourceWindowPreviewView>;
  loadContent(
    preview: SourceWindowPreviewView,
    signal: AbortSignal,
  ): Promise<Blob>;
}

export interface SourceWindowControllerOptions {
  maxCacheEntries?: number;
  createObjectUrl?: (blob: Blob) => string;
  revokeObjectUrl?: (url: string) => void;
}

export interface SourceWindowControllerState {
  contextKey: string | null;
  previewGeneration: number;
  contentGeneration: number;
  activeKey: string | null;
  hasContentUrl: boolean;
}

export type SourceWindowPreparation =
  | { applied: false }
  | {
      applied: true;
      key: string;
      preview: SourceWindowPreviewView;
      reused: boolean;
    };

export type SourceWindowContentLoad =
  | { applied: false }
  | { applied: true; key: string; url: string; reused: boolean };

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' ||
      error.message === 'The operation was aborted.')
  );
}

export function sourceWindowKey(input: SourceWindowInput): string {
  return JSON.stringify([
    input.sourceArtifactId,
    input.startMs,
    input.endMs,
    input.profile ?? SOURCE_WINDOW_PROFILE,
  ]);
}

export function sourceWindowContextKey(context: SourceWindowContext): string {
  return JSON.stringify([
    context.sourceArtifactId,
    context.sourceDurationMs,
    context.startMs,
    context.punchlineMs,
    context.endMs,
  ]);
}

export function createSourceWindowController(
  api: SourceWindowApi,
  workId: string,
  csrfToken: string,
  options: SourceWindowControllerOptions = {},
): SourceWindowController {
  return new SourceWindowController(
    {
      create: (input, signal) =>
        api.createSourceWindow(workId, input, csrfToken, signal),
      loadContent: (preview, signal) =>
        preview.contentUrl
          ? api.getPreviewContent(workId, preview.contentUrl, signal)
          : api.getSourceWindowContent(workId, preview.previewId, signal),
    },
    options,
  );
}

export function absoluteSourceMs(offsetMs: number, windowMs: number): number {
  return offsetMs + windowMs;
}

export function localWindowMs(
  sourceMs: number,
  offsetMs: number,
  durationMs: number,
): number {
  return Math.min(Math.max(0, durationMs), Math.max(0, sourceMs - offsetMs));
}

export function sourceWindowHasAudio(
  preview: SourceWindowPreviewView,
): boolean {
  return preview.hasAudio ?? preview.quality.hasAudio;
}

function bitrateText(value: number | null | undefined): string {
  return Number.isFinite(value) && (value as number) > 0
    ? `${Math.round(value as number)} кбит/с`
    : '—';
}

export function sourceWindowQualityText(
  preview: SourceWindowPreviewView,
): string {
  const parts = [
    `${preview.quality.width}×${preview.quality.height}`,
    `видео ${bitrateText(preview.quality.videoBitrateKbps)}`,
  ];
  if (sourceWindowHasAudio(preview))
    parts.push(`аудио ${bitrateText(preview.quality.audioBitrateKbps)}`);
  else parts.push('без звука');
  return parts.join(' · ');
}

export function sanitizeUserMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback;
  return raw.replace(/https?:\/\/[^\s]+/gi, '[ссылка скрыта]');
}

export function previewErrorMessage(
  error: unknown,
  fallback = 'Не удалось подготовить окно просмотра.',
): string {
  const code =
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
      ? error.code
      : null;
  if (code === 'SOURCE_URL_EXPIRED')
    return 'Ссылка источника истекла. Замените адрес в панели источника; локальный файл и оригинал не подставляются.';
  if (code === 'SOURCE_RESPONSE_NOT_MEDIA')
    return 'Ссылка вернула страницу, а не медиа. Укажите прямую ссылку или выберите ручной файл отдельным действием.';
  if (code === 'WINDOW_OUT_OF_RANGE')
    return 'Окно выходит за допустимые границы источника. Измените S/E и повторите подготовку.';
  if (code === 'WINDOW_LIMIT_EXCEEDED')
    return 'Окно превышает допустимый размер. Выберите более короткий контекст.';
  return sanitizeUserMessage(error, fallback);
}

export class SourceWindowController {
  private readonly transport: SourceWindowTransport;
  private readonly maxCacheEntries: number;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly previewCache = new Map<string, SourceWindowPreviewView>();
  private readonly blobCache = new Map<string, Blob>();
  private previewAbort: AbortController | null = null;
  private contentAbort: AbortController | null = null;
  private previewGeneration = 0;
  private contentGeneration = 0;
  private contextKey: string | null = null;
  private activeKey: string | null = null;
  private currentUrl: string | null = null;

  constructor(
    transport: SourceWindowTransport,
    options: SourceWindowControllerOptions = {},
  ) {
    this.transport = transport;
    this.maxCacheEntries = Math.max(1, options.maxCacheEntries ?? 8);
    this.createObjectUrl =
      options.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectUrl =
      options.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
  }

  get state(): SourceWindowControllerState {
    return {
      contextKey: this.contextKey,
      previewGeneration: this.previewGeneration,
      contentGeneration: this.contentGeneration,
      activeKey: this.activeKey,
      hasContentUrl: this.currentUrl !== null,
    };
  }

  setContext(contextKey: string): boolean {
    if (this.contextKey === contextKey) return false;
    this.contextKey = contextKey;
    this.cancel();
    return true;
  }

  async prepare(
    input: SourceWindowInput,
    contextKey?: string,
  ): Promise<SourceWindowPreparation> {
    if (contextKey !== undefined) this.setContext(contextKey);
    if (
      !Number.isSafeInteger(input.startMs) ||
      !Number.isSafeInteger(input.endMs) ||
      input.startMs < 0 ||
      input.endMs <= input.startMs
    )
      throw new Error('Некорректный диапазон окна просмотра.');

    this.previewGeneration += 1;
    const generation = this.previewGeneration;
    this.previewAbort?.abort();
    const abort = new AbortController();
    this.previewAbort = abort;
    this.invalidateContent();

    const key = sourceWindowKey(input);
    this.activeKey = key;
    const cached = this.readCache(this.previewCache, key);
    if (cached)
      return {
        applied: true,
        key,
        preview: { ...cached, cached: true },
        reused: true,
      };

    try {
      const preview = await this.transport.create(input, abort.signal);
      if (
        abort.signal.aborted ||
        generation !== this.previewGeneration ||
        (contextKey !== undefined && this.contextKey !== contextKey) ||
        this.activeKey !== key
      )
        return { applied: false };
      this.writeCache(this.previewCache, key, preview);
      return { applied: true, key, preview, reused: false };
    } catch (error) {
      if (
        abort.signal.aborted ||
        generation !== this.previewGeneration ||
        (contextKey !== undefined && this.contextKey !== contextKey) ||
        this.activeKey !== key ||
        isAbortError(error)
      )
        return { applied: false };
      throw error;
    } finally {
      if (this.previewAbort === abort) this.previewAbort = null;
    }
  }

  async loadContent(
    key: string,
    preview: SourceWindowPreviewView,
    contextKey?: string,
  ): Promise<SourceWindowContentLoad> {
    if (contextKey !== undefined && this.contextKey !== contextKey) {
      this.setContext(contextKey);
      return { applied: false };
    }
    if (key !== this.activeKey) return { applied: false };
    this.contentGeneration += 1;
    const generation = this.contentGeneration;
    this.contentAbort?.abort();
    this.revokeCurrentUrl();
    const abort = new AbortController();
    this.contentAbort = abort;

    const cached = this.readCache(this.blobCache, key);
    if (cached) {
      const url = this.createObjectUrl(cached);
      this.currentUrl = url;
      return { applied: true, key, url, reused: true };
    }

    try {
      const blob = await this.transport.loadContent(preview, abort.signal);
      if (
        abort.signal.aborted ||
        generation !== this.contentGeneration ||
        (contextKey !== undefined && this.contextKey !== contextKey) ||
        key !== this.activeKey
      )
        return { applied: false };
      this.writeCache(this.blobCache, key, blob);
      const url = this.createObjectUrl(blob);
      this.currentUrl = url;
      return { applied: true, key, url, reused: false };
    } catch (error) {
      if (
        abort.signal.aborted ||
        generation !== this.contentGeneration ||
        (contextKey !== undefined && this.contextKey !== contextKey) ||
        key !== this.activeKey ||
        isAbortError(error)
      )
        return { applied: false };
      throw error;
    } finally {
      if (this.contentAbort === abort) this.contentAbort = null;
    }
  }

  cancel(): void {
    this.previewGeneration += 1;
    this.contentGeneration += 1;
    this.previewAbort?.abort();
    this.contentAbort?.abort();
    this.previewAbort = null;
    this.contentAbort = null;
    this.activeKey = null;
    this.revokeCurrentUrl();
  }

  dispose(): void {
    this.cancel();
    this.previewCache.clear();
    this.blobCache.clear();
  }

  private invalidateContent(): void {
    this.contentGeneration += 1;
    this.contentAbort?.abort();
    this.contentAbort = null;
    this.revokeCurrentUrl();
  }

  private revokeCurrentUrl(): void {
    if (!this.currentUrl) return;
    this.revokeObjectUrl(this.currentUrl);
    this.currentUrl = null;
  }

  private readCache<T>(cache: Map<string, T>, key: string): T | undefined {
    const value = cache.get(key);
    if (value === undefined) return undefined;
    cache.delete(key);
    cache.set(key, value);
    return value;
  }

  private writeCache<T>(cache: Map<string, T>, key: string, value: T): void {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > this.maxCacheEntries) {
      const oldest = cache.keys().next().value;
      if (typeof oldest !== 'string') break;
      cache.delete(oldest);
    }
  }
}

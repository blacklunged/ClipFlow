import type {
  RemoteSourceAction,
  RemoteSourceInputKind,
  RemoteSourceStatus,
  RemoteSourceView,
} from './api.js';

export interface PollRemoteSourceOptions {
  initial: RemoteSourceView;
  expectedRevision: number;
  load: (signal: AbortSignal) => Promise<RemoteSourceView>;
  onUpdate: (source: RemoteSourceView) => void;
  signal: AbortSignal;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  onDelay?: (delayMs: number) => void;
}

export interface PollRemoteSourceResult {
  source: RemoteSourceView;
  revisionChanged: boolean;
}

const TERMINAL_STATUSES: ReadonlySet<RemoteSourceStatus> = new Set([
  'needs_manual_upload',
  'accepted',
  'failed',
  'expired',
]);

function sanitizedMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : fallback;
  return raw.replace(/https?:\/\/[^\s]+/gi, '[ссылка скрыта]');
}

export function isTerminalSourceStatus(status: RemoteSourceStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function sourceStatusLabel(status: RemoteSourceStatus): string {
  switch (status) {
    case 'needs_manual_upload':
      return 'Нужен ручной ввод';
    case 'queued':
      return 'В очереди';
    case 'fetching':
      return 'Сервер получает файл';
    case 'validating':
      return 'Сервер проверяет медиа';
    case 'accepted':
      return 'Принято сервером';
    case 'failed':
      return 'Ошибка получения';
    case 'expired':
      return 'Ссылка истекла';
  }
}

export function sourceKindLabel(kind: RemoteSourceInputKind): string {
  switch (kind) {
    case 'directFile':
      return 'прямой файл';
    case 'videoPage':
      return 'страница видео';
    case 'taskPage':
      return 'страница задания';
    case 'unknown':
      return 'неизвестный сервис или страница';
  }
}

export function sourceActionLabel(action: RemoteSourceAction): string {
  switch (action) {
    case 'replace_url':
      return 'Заменить адрес';
    case 'upload_local_file':
      return 'Выбрать локальный файл';
    case 'retry':
      return 'Повторить';
    case 'open_source':
      return 'Исходная страница';
  }
}

export function remoteSourceFailureMessage(code: string | null): string | null {
  switch (code) {
    case 'SOURCE_URL_EXPIRED':
      return 'Ссылка истекла. Карточка сохранена: вставьте новый адрес, чтобы продолжить с тем же Source.';
    case 'SOURCE_RESPONSE_NOT_MEDIA':
      return 'Ссылка вернула страницу, а не медиафайл. Укажите прямую ссылку или выберите ручной файл отдельно.';
    case 'SOURCE_HOST_BLOCKED':
      return 'Адрес или перенаправление ведёт в запрещённую сеть. Получение остановлено до соединения.';
    case 'SOURCE_LIMIT_EXCEEDED':
      return 'Файл превысил лимит размера, времени или диска. Уменьшите источник или замените адрес.';
    case 'SOURCE_TIMEOUT':
      return 'Сервер не успел получить файл за допустимое время. Можно повторить или заменить адрес.';
    case 'SOURCE_RANGE_CONFLICT':
    case 'VERSION_MISMATCH':
      return 'Удалённый файл изменился во время загрузки. Сервер начнёт новую попытку с чистого временного объекта.';
    case 'CORRUPT_MEDIA':
      return 'Файл получен, но не прошёл проверку медиа. Проверьте ссылку или выберите другой файл.';
    default:
      return null;
  }
}

export function remoteSourceErrorMessage(
  error: unknown,
  fallback = 'Не удалось выполнить действие с удалённым источником.',
): string {
  const code =
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
      ? error.code
      : null;
  return remoteSourceFailureMessage(code) ?? sanitizedMessage(error, fallback);
}

export function remoteSourceProgressPercent(
  source: RemoteSourceView,
): number | null {
  const progress = source.progress;
  if (!progress || progress.totalBytes === null || progress.totalBytes <= 0)
    return null;
  return Math.min(
    100,
    Math.max(
      0,
      Math.round((progress.bytesReceived / progress.totalBytes) * 100),
    ),
  );
}

function abortError(): Error {
  const error = new Error('Ожидание источника отменено.');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isRetryablePollError(error: unknown): boolean {
  if (
    error !== null &&
    typeof error === 'object' &&
    'status' in error &&
    typeof error.status === 'number'
  )
    return (
      error.status === 408 ||
      error.status === 425 ||
      error.status === 429 ||
      error.status >= 500
    );
  return true;
}

function wait(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, delayMs);
    function done(): void {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(abortError());
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function pollRemoteSource(
  options: PollRemoteSourceOptions,
): Promise<PollRemoteSourceResult> {
  let current = options.initial;
  if (isTerminalSourceStatus(current.status))
    return { source: current, revisionChanged: false };
  let delayMs = Math.max(1, options.initialDelayMs ?? 500);
  const maxDelayMs = Math.max(delayMs, options.maxDelayMs ?? 8_000);
  const factor = Math.max(1, options.backoffFactor ?? 1.6);

  while (!isTerminalSourceStatus(current.status)) {
    options.onDelay?.(delayMs);
    await wait(delayMs, options.signal);
    try {
      const next = await options.load(options.signal);
      if (options.signal.aborted) throw abortError();
      if (next.revision !== options.expectedRevision)
        return { source: next, revisionChanged: true };
      current = next;
      options.onUpdate(current);
      if (isTerminalSourceStatus(current.status))
        return { source: current, revisionChanged: false };
    } catch (error) {
      if (options.signal.aborted || isAbortError(error)) throw abortError();
      if (!isRetryablePollError(error)) throw error;
    }
    delayMs = Math.min(maxDelayMs, Math.ceil(delayMs * factor));
  }
  return { source: current, revisionChanged: false };
}

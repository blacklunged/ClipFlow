import type {
  RemoteSourceAcceptedView,
  RemoteSourceAction,
  RemoteSourceCreateInput,
  RemoteSourceInputKind,
  RemoteSourceKind,
  RemoteSourceReplaceInput,
  RemoteSourceStatus,
  RemoteSourceView,
  SourceRevisionConflictError,
  UploadRole,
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

function isSourceRevisionConflict(
  error: unknown,
): error is SourceRevisionConflictError {
  return (
    error !== null &&
    typeof error === 'object' &&
    'status' in error &&
    error.status === 412 &&
    'currentRevision' in error &&
    'current' in error
  );
}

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

export interface RemoteSourceWorkflowClient {
  listSources(
    workId: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceView[]>;
  getSource(
    workId: string,
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceView>;
  createSource(
    workId: string,
    input: RemoteSourceCreateInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceAcceptedView>;
  replaceSourceUrl(
    workId: string,
    sourceId: string,
    expectedRevision: number,
    input: RemoteSourceReplaceInput,
    csrfToken: string,
    signal?: AbortSignal,
  ): Promise<RemoteSourceAcceptedView>;
}

export interface RemoteSourceControllerOptions {
  client: RemoteSourceWorkflowClient;
  workId: string;
  csrfToken: string;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffFactor?: number;
  createIdempotencyKey?: () => string;
  onLocalFileRequest?: () => void;
}

export interface RemoteSourceWorkflowState {
  sources: RemoteSourceView[];
  selectedId: string;
  loading: boolean;
  error: string;
  notice: string;
  url: string;
  kind: RemoteSourceKind;
  role: UploadRole;
  filename: string;
  creating: boolean;
  replaceUrl: string;
  replaceOpen: boolean;
  replacing: boolean;
  polling: boolean;
  pollError: string;
}

const INITIAL_STATE: RemoteSourceWorkflowState = {
  sources: [],
  selectedId: '',
  loading: true,
  error: '',
  notice: '',
  url: '',
  kind: 'auto',
  role: 'video',
  filename: '',
  creating: false,
  replaceUrl: '',
  replaceOpen: false,
  replacing: false,
  polling: false,
  pollError: '',
};

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

async function fingerprint(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  if (!globalThis.crypto?.subtle) {
    let hash = 2_166_136_261;
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 16_777_619) >>> 0;
    return `fallback-${bytes.length}-${hash.toString(16)}`;
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function defaultIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function')
    return globalThis.crypto.randomUUID();
  return `source-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export class RemoteSourceController {
  private readonly client: RemoteSourceWorkflowClient;
  private readonly workId: string;
  private readonly csrfToken: string;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly backoffFactor: number;
  private readonly createIdempotencyKey: () => string;
  private readonly onLocalFileRequest?: () => void;
  private readonly listeners = new Set<() => void>();
  private state: RemoteSourceWorkflowState = { ...INITIAL_STATE };
  private started = false;
  private disposed = false;
  private listGeneration = 0;
  private listAbort: AbortController | null = null;
  private pollGeneration = 0;
  private pollAbort: AbortController | null = null;
  private createAbort: AbortController | null = null;
  private replaceAbort: AbortController | null = null;
  private createAttempt: { parameters: string; key: string } | null = null;
  private replaceAttempt: { parameters: string; key: string } | null = null;

  constructor(options: RemoteSourceControllerOptions) {
    this.client = options.client;
    this.workId = options.workId;
    this.csrfToken = options.csrfToken;
    this.initialDelayMs = options.initialDelayMs ?? 500;
    this.maxDelayMs = options.maxDelayMs ?? 8_000;
    this.backoffFactor = options.backoffFactor ?? 1.6;
    this.createIdempotencyKey =
      options.createIdempotencyKey ?? defaultIdempotencyKey;
    this.onLocalFileRequest = options.onLocalFileRequest;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): RemoteSourceWorkflowState => this.state;

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    const generation = this.listGeneration + 1;
    this.listGeneration = generation;
    const abort = new AbortController();
    this.listAbort = abort;
    this.update({ loading: true, error: '' });
    void this.client
      .listSources(this.workId, abort.signal)
      .then((list) => {
        if (this.disposed || this.listGeneration !== generation) return;
        const preferred =
          list.find((source) => !isTerminalSourceStatus(source.status)) ??
          list[0];
        const selectedId =
          this.state.selectedId &&
          list.some((source) => source.sourceId === this.state.selectedId)
            ? this.state.selectedId
            : (preferred?.sourceId ?? '');
        this.update({ sources: list, selectedId });
        this.restartPolling(this.selectedSource(list, selectedId));
      })
      .catch((loadError: unknown) => {
        if (
          this.disposed ||
          abort.signal.aborted ||
          this.listGeneration !== generation
        )
          return;
        this.update({ error: remoteSourceErrorMessage(loadError) });
      })
      .finally(() => {
        if (this.listAbort === abort) this.listAbort = null;
        if (!this.disposed && this.listGeneration === generation)
          this.update({ loading: false });
      });
  }

  stop(): void {
    if (this.disposed) return;
    this.abortActiveOperations();
    this.update({
      loading: false,
      polling: false,
      creating: false,
      replacing: false,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortActiveOperations();
    this.listeners.clear();
  }

  private abortActiveOperations(): void {
    this.listGeneration += 1;
    this.pollGeneration += 1;
    this.listAbort?.abort();
    this.pollAbort?.abort();
    this.createAbort?.abort();
    this.replaceAbort?.abort();
    this.listAbort = null;
    this.pollAbort = null;
    this.createAbort = null;
    this.replaceAbort = null;
    this.started = false;
  }

  setCreateDraft(
    patch: Partial<
      Pick<RemoteSourceWorkflowState, 'url' | 'kind' | 'role' | 'filename'>
    >,
  ): void {
    if (this.disposed || this.state.creating) return;
    this.update(patch);
  }

  setReplaceUrl(value: string): void {
    if (this.disposed || this.state.replacing) return;
    this.update({ replaceUrl: value });
  }

  openReplace(): void {
    if (this.disposed) return;
    this.update({ replaceOpen: true, error: '' });
  }

  closeReplace(): void {
    if (this.disposed) return;
    this.update({ replaceOpen: false, replaceUrl: '' });
  }

  selectSource(sourceId: string): void {
    if (this.disposed) return;
    const source = this.state.sources.find(
      (item) => item.sourceId === sourceId,
    );
    if (!source) return;
    this.update({
      selectedId: sourceId,
      replaceOpen: false,
      error: '',
      notice: '',
    });
    this.restartPolling(source);
  }

  requestLocalFile(): void {
    if (this.disposed) return;
    this.onLocalFileRequest?.();
  }

  async submitCreate(): Promise<void> {
    if (this.disposed || this.state.creating) return;
    const submittedUrl = this.state.url.trim();
    if (!isHttpsUrl(submittedUrl)) {
      this.update({
        error:
          'Укажите прямую HTTPS-ссылку. Локальный файл не подставляется автоматически.',
      });
      return;
    }
    const kind = this.state.kind;
    const role = this.state.role;
    const filename = this.state.filename.trim();
    const abort = new AbortController();
    this.createAbort = abort;
    this.update({
      creating: true,
      error: '',
      notice: '',
      pollError: '',
      url: '',
    });
    try {
      const parameters = await fingerprint(
        JSON.stringify([this.workId, kind, submittedUrl, role, filename]),
      );
      if (this.disposed || abort.signal.aborted) return;
      if (this.createAttempt?.parameters !== parameters)
        this.createAttempt = {
          parameters,
          key: this.createIdempotencyKey(),
        };
      const input: RemoteSourceCreateInput = {
        kind,
        url: submittedUrl,
        role,
        ...(filename ? { filename } : {}),
        idempotencyKey: this.createAttempt.key,
      };
      const accepted = await this.client.createSource(
        this.workId,
        input,
        this.csrfToken,
        abort.signal,
      );
      if (this.disposed || abort.signal.aborted) return;
      const source = await this.client.getSource(
        this.workId,
        accepted.sourceId,
        abort.signal,
      );
      if (this.disposed || abort.signal.aborted) return;
      this.upsertSource(source);
      this.update({
        selectedId: source.sourceId,
        notice:
          accepted.status === 'needs_manual_upload'
            ? 'Сервис не распознан. Карточка создана без run и Artifact; выберите явное действие.'
            : 'Ссылка принята сервером. Браузер не скачивает оригинал; статус обновляется опросом.',
      });
      this.createAttempt = null;
      this.restartPolling(source);
    } catch (createError) {
      if (this.disposed || abort.signal.aborted) return;
      this.update({ error: remoteSourceErrorMessage(createError) });
    } finally {
      if (this.createAbort === abort) this.createAbort = null;
      if (!this.disposed) this.update({ creating: false });
    }
  }

  async submitReplace(): Promise<void> {
    if (this.disposed || this.state.replacing) return;
    const selected = this.selectedSource();
    if (!selected) return;
    const submittedUrl = this.state.replaceUrl.trim();
    if (!isHttpsUrl(submittedUrl)) {
      this.update({ error: 'Для замены укажите новую HTTPS-ссылку.' });
      return;
    }
    const sourceId = selected.sourceId;
    const expectedRevision = selected.revision;
    const abort = new AbortController();
    this.replaceAbort = abort;
    this.stopPolling();
    this.update({
      replacing: true,
      error: '',
      notice: '',
      pollError: '',
      replaceUrl: '',
    });
    try {
      const parameters = await fingerprint(
        JSON.stringify([this.workId, sourceId, expectedRevision, submittedUrl]),
      );
      if (this.disposed || abort.signal.aborted) return;
      if (this.replaceAttempt?.parameters !== parameters)
        this.replaceAttempt = {
          parameters,
          key: this.createIdempotencyKey(),
        };
      const accepted = await this.client.replaceSourceUrl(
        this.workId,
        sourceId,
        expectedRevision,
        {
          url: submittedUrl,
          idempotencyKey: this.replaceAttempt.key,
        },
        this.csrfToken,
        abort.signal,
      );
      if (this.disposed || abort.signal.aborted) return;
      const updated = await this.client.getSource(
        this.workId,
        accepted.sourceId,
        abort.signal,
      );
      if (this.disposed || abort.signal.aborted) return;
      this.upsertSource(updated);
      this.update({
        selectedId: updated.sourceId,
        replaceOpen: false,
        notice: `Адрес заменён. Карточка ${updated.sourceId} сохранена, редакция ${updated.revision}.`,
      });
      this.replaceAttempt = null;
      this.restartPolling(updated);
    } catch (replaceError) {
      if (this.disposed || abort.signal.aborted) return;
      if (isSourceRevisionConflict(replaceError)) {
        let current = replaceError.current;
        if (!current) {
          try {
            current = await this.client.getSource(
              this.workId,
              sourceId,
              abort.signal,
            );
          } catch {
            current = null;
          }
        }
        if (this.disposed || abort.signal.aborted) return;
        if (current) {
          this.upsertSource(current);
          this.update({ selectedId: current.sourceId });
          this.restartPolling(current);
        }
        this.replaceAttempt = null;
        this.update({
          notice: `Конфликт редакции: адрес не заменён, сохранена карточка ${sourceId}. Загружена серверная редакция ${current?.revision ?? replaceError.currentRevision ?? expectedRevision}.`,
        });
      } else {
        this.update({ error: remoteSourceErrorMessage(replaceError) });
      }
    } finally {
      if (this.replaceAbort === abort) this.replaceAbort = null;
      if (!this.disposed) this.update({ replacing: false });
    }
  }

  private update(patch: Partial<RemoteSourceWorkflowState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private selectedSource(
    sources = this.state.sources,
    selectedId = this.state.selectedId,
  ): RemoteSourceView | null {
    return (
      sources.find((source) => source.sourceId === selectedId) ??
      sources[0] ??
      null
    );
  }

  private upsertSource(source: RemoteSourceView): void {
    const sources = this.state.sources.some(
      (item) => item.sourceId === source.sourceId,
    )
      ? this.state.sources.map((item) =>
          item.sourceId === source.sourceId ? source : item,
        )
      : [source, ...this.state.sources];
    this.update({ sources });
  }

  private stopPolling(): void {
    this.pollGeneration += 1;
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (!this.disposed) this.update({ polling: false });
  }

  private restartPolling(source: RemoteSourceView | null): void {
    const generation = this.pollGeneration + 1;
    this.pollGeneration = generation;
    this.pollAbort?.abort();
    this.pollAbort = null;
    if (this.disposed || !source || isTerminalSourceStatus(source.status)) {
      if (!this.disposed) this.update({ polling: false });
      return;
    }
    const abort = new AbortController();
    this.pollAbort = abort;
    this.update({ polling: true, pollError: '' });
    void pollRemoteSource({
      initial: source,
      expectedRevision: source.revision,
      signal: abort.signal,
      initialDelayMs: this.initialDelayMs,
      maxDelayMs: this.maxDelayMs,
      backoffFactor: this.backoffFactor,
      load: async (signal) => {
        const latest = await this.client.getSource(
          this.workId,
          source.sourceId,
          signal,
        );
        if (this.pollGeneration !== generation || signal.aborted)
          throw abortError();
        return latest;
      },
      onUpdate: (latest) => {
        if (this.disposed || this.pollGeneration !== generation) return;
        this.upsertSource(latest);
      },
    })
      .then((result) => {
        if (this.disposed || this.pollGeneration !== generation) return;
        if (result.revisionChanged) {
          this.upsertSource(result.source);
          this.update({
            notice:
              'Карточка источника изменилась в другом запросе. Показана актуальная редакция.',
          });
          this.restartPolling(result.source);
        } else {
          this.update({ polling: false });
        }
      })
      .catch((pollFailure: unknown) => {
        if (this.disposed || this.pollGeneration !== generation) return;
        if (abort.signal.aborted) return;
        this.update({
          pollError: remoteSourceErrorMessage(pollFailure),
          polling: false,
        });
      })
      .finally(() => {
        if (this.pollAbort === abort) this.pollAbort = null;
        if (!this.disposed && this.pollGeneration === generation)
          this.update({ polling: false });
      });
  }
}

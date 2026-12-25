import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  ClipFlowApi,
  formatBytes,
  type RemoteSourceAction,
  type RemoteSourceCreateInput,
  type RemoteSourceKind,
  type RemoteSourceView,
  SourceRevisionConflictError,
  type UploadRole,
} from './api.js';
import {
  isTerminalSourceStatus,
  pollRemoteSource,
  remoteSourceErrorMessage,
  remoteSourceFailureMessage,
  remoteSourceProgressPercent,
  sourceActionLabel,
  sourceKindLabel,
  sourceStatusLabel,
} from './remote-source.js';

const client = new ClipFlowApi();

interface RemoteSourcePanelProps {
  workId: string;
  csrfToken: string;
  onLocalFileRequest?: () => void;
  onAccepted?: (source: RemoteSourceView) => void;
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function abortError(): Error {
  const error = new Error('Polling aborted.');
  error.name = 'AbortError';
  return error;
}

function dateText(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleString('ru-RU');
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

export function RemoteSourcePanel({
  workId,
  csrfToken,
  onLocalFileRequest,
  onAccepted,
}: RemoteSourcePanelProps) {
  const [sources, setSources] = useState<RemoteSourceView[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<RemoteSourceKind>('auto');
  const [role, setRole] = useState<UploadRole>('video');
  const [filename, setFilename] = useState('');
  const [creating, setCreating] = useState(false);
  const [replaceUrl, setReplaceUrl] = useState('');
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [polling, setPolling] = useState(false);
  const [pollError, setPollError] = useState('');
  const createAttemptRef = useRef<{ parameters: string; key: string } | null>(
    null,
  );
  const replaceAttemptRef = useRef<{
    parameters: string;
    key: string;
  } | null>(null);
  const pollGenerationRef = useRef(0);
  const notifiedAcceptedRef = useRef(new Set<string>());
  const acceptedCallbackRef = useRef(onAccepted);
  acceptedCallbackRef.current = onAccepted;

  const selectedSource =
    sources.find((source) => source.sourceId === selectedId) ??
    sources[0] ??
    null;

  function upsertSource(source: RemoteSourceView): void {
    setSources((current) =>
      current.some((item) => item.sourceId === source.sourceId)
        ? current.map((item) =>
            item.sourceId === source.sourceId ? source : item,
          )
        : [source, ...current],
    );
  }

  useEffect(() => {
    const abort = new AbortController();
    let active = true;
    setLoading(true);
    setError('');
    client
      .listSources(workId, abort.signal)
      .then((list) => {
        if (!active) return;
        setSources(list);
        const preferred =
          list.find((source) => !isTerminalSourceStatus(source.status)) ??
          list[0];
        setSelectedId((current) =>
          current && list.some((source) => source.sourceId === current)
            ? current
            : (preferred?.sourceId ?? ''),
        );
      })
      .catch((loadError: unknown) => {
        if (!active || abort.signal.aborted) return;
        setError(remoteSourceErrorMessage(loadError));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      abort.abort();
    };
  }, [workId]);

  useEffect(() => {
    const source = selectedSource;
    if (!source || isTerminalSourceStatus(source.status)) return;
    const generation = pollGenerationRef.current + 1;
    pollGenerationRef.current = generation;
    const abort = new AbortController();
    setPolling(true);
    setPollError('');
    void pollRemoteSource({
      initial: source,
      expectedRevision: source.revision,
      signal: abort.signal,
      load: async (signal) => {
        const latest = await client.getSource(workId, source.sourceId, signal);
        if (pollGenerationRef.current !== generation) throw abortError();
        return latest;
      },
      onUpdate: (latest) => {
        if (pollGenerationRef.current !== generation) return;
        upsertSource(latest);
      },
    })
      .then((result) => {
        if (pollGenerationRef.current !== generation) return;
        if (result.revisionChanged) {
          upsertSource(result.source);
          setNotice(
            'Карточка источника изменилась в другом запросе. Показана актуальная редакция.',
          );
        }
      })
      .catch((pollFailure: unknown) => {
        if (abort.signal.aborted || pollGenerationRef.current !== generation)
          return;
        setPollError(remoteSourceErrorMessage(pollFailure));
      })
      .finally(() => {
        if (pollGenerationRef.current === generation) setPolling(false);
      });
    return () => {
      abort.abort();
      if (pollGenerationRef.current === generation)
        pollGenerationRef.current += 1;
    };
  }, [workId, selectedSource?.sourceId, selectedSource?.revision]);

  useEffect(() => {
    const media = selectedSource?.media;
    if (!media || notifiedAcceptedRef.current.has(media.artifactId)) return;
    notifiedAcceptedRef.current.add(media.artifactId);
    acceptedCallbackRef.current?.(selectedSource);
  }, [selectedSource]);

  async function createSource(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (creating) return;
    const submittedUrl = url.trim();
    if (!isHttpsUrl(submittedUrl)) {
      setError(
        'Укажите прямую HTTPS-ссылку. Локальный файл не подставляется автоматически.',
      );
      return;
    }
    const input: RemoteSourceCreateInput = {
      kind,
      url: submittedUrl,
      role,
      ...(filename.trim() ? { filename: filename.trim() } : {}),
    };
    setCreating(true);
    setError('');
    setNotice('');
    setPollError('');
    setUrl('');
    try {
      const parameters = await fingerprint(
        JSON.stringify({
          kind,
          url: submittedUrl,
          role,
          filename: filename.trim(),
        }),
      );
      if (createAttemptRef.current?.parameters !== parameters)
        createAttemptRef.current = { parameters, key: crypto.randomUUID() };
      input.idempotencyKey = createAttemptRef.current.key;
      const accepted = await client.createSource(workId, input, csrfToken);
      const source = await client.getSource(workId, accepted.sourceId);
      upsertSource(source);
      setSelectedId(source.sourceId);
      createAttemptRef.current = null;
      setNotice(
        accepted.status === 'needs_manual_upload'
          ? 'Сервис не распознан. Карточка создана без run и Artifact; выберите явное действие.'
          : 'Ссылка принята сервером. Браузер не скачивает оригинал; статус обновляется опросом.',
      );
    } catch (createError) {
      setError(remoteSourceErrorMessage(createError));
    } finally {
      setCreating(false);
    }
  }

  async function replaceSourceUrl(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (!selectedSource || replacing) return;
    const submittedUrl = replaceUrl.trim();
    if (!isHttpsUrl(submittedUrl)) {
      setError('Для замены укажите новую HTTPS-ссылку.');
      return;
    }
    setReplacing(true);
    setError('');
    setNotice('');
    setPollError('');
    setReplaceUrl('');
    try {
      const parameters = await fingerprint(
        JSON.stringify({
          sourceId: selectedSource.sourceId,
          revision: selectedSource.revision,
          url: submittedUrl,
        }),
      );
      if (replaceAttemptRef.current?.parameters !== parameters)
        replaceAttemptRef.current = { parameters, key: crypto.randomUUID() };
      const accepted = await client.replaceSourceUrl(
        workId,
        selectedSource.sourceId,
        selectedSource.revision,
        {
          url: submittedUrl,
          idempotencyKey: replaceAttemptRef.current.key,
        },
        csrfToken,
      );
      const updated = await client.getSource(workId, accepted.sourceId);
      upsertSource(updated);
      setSelectedId(updated.sourceId);
      setReplaceOpen(false);
      replaceAttemptRef.current = null;
      setNotice(
        `Адрес заменён. Карточка ${updated.sourceId} сохранена, редакция ${updated.revision}.`,
      );
    } catch (replaceError) {
      if (replaceError instanceof SourceRevisionConflictError) {
        let current = replaceError.current;
        if (!current) {
          try {
            current = await client.getSource(workId, selectedSource.sourceId);
          } catch {
            /* The original card remains visible without overwriting it. */
          }
        }
        if (current) {
          upsertSource(current);
          setSelectedId(current.sourceId);
        }
        replaceAttemptRef.current = null;
        setNotice(
          `Конфликт редакции: адрес не заменён, сохранена карточка ${selectedSource.sourceId}. Загружена серверная редакция ${current?.revision ?? replaceError.currentRevision ?? selectedSource.revision}.`,
        );
      } else {
        setError(remoteSourceErrorMessage(replaceError));
      }
    } finally {
      setReplacing(false);
    }
  }

  function handleAction(action: RemoteSourceAction): void {
    if (action === 'replace_url') {
      setReplaceOpen(true);
      setError('');
      return;
    }
    if (action === 'upload_local_file') {
      onLocalFileRequest?.();
    }
  }

  const replaceVisible =
    replaceOpen ||
    selectedSource?.status === 'expired' ||
    selectedSource?.failure?.code === 'SOURCE_URL_EXPIRED';
  const availableActions = selectedSource
    ? Array.from(
        new Set<RemoteSourceAction>([
          ...selectedSource.allowedActions,
          ...(selectedSource.failure?.actions ?? []),
        ]),
      )
    : [];
  const percent = selectedSource
    ? remoteSourceProgressPercent(selectedSource)
    : null;
  const selectedFailure = selectedSource?.failure
    ? (remoteSourceFailureMessage(selectedSource.failure.code) ??
      remoteSourceErrorMessage(
        new Error(selectedSource.failure.message),
        'Не удалось получить источник.',
      ))
    : null;
  const unknownService =
    selectedSource?.status === 'needs_manual_upload' ||
    selectedSource?.inputKind === 'unknown';

  return (
    <section className="panel remote-source-panel">
      <h2>Удалённый источник</h2>
      <p className="meta">
        Файл по ссылке получает сервер ClipFlow и сохраняет в объектном
        хранилище. Браузер не скачивает оригинал и не подменяет ошибку тихой
        отправкой локального файла.
      </p>

      <form onSubmit={(event) => void createSource(event)} autoComplete="off">
        <div className="split">
          <div>
            <label htmlFor="remote-source-url">Прямая HTTPS-ссылка</label>
            <input
              id="remote-source-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              placeholder="https://cdn.example/episode.mp4"
              value={url}
              disabled={creating}
              onChange={(event) => setUrl(event.target.value)}
            />
            <p className="meta">
              Подписанная ссылка остаётся только в памяти формы и очищается
              после отправки. Она не попадает в localStorage, адрес страницы или
              сообщения об ошибках.
            </p>
          </div>
          <div>
            <label htmlFor="remote-source-kind">Тип ссылки</label>
            <select
              id="remote-source-kind"
              value={kind}
              disabled={creating}
              onChange={(event) =>
                setKind(event.target.value as RemoteSourceKind)
              }
            >
              <option value="auto">Определить автоматически</option>
              <option value="directFile">Прямой файл</option>
              <option value="videoPage">Страница видео</option>
              <option value="taskPage">Страница задания</option>
            </select>
            <label htmlFor="remote-source-role">Роль</label>
            <select
              id="remote-source-role"
              value={role}
              disabled={creating}
              onChange={(event) => setRole(event.target.value as UploadRole)}
            >
              <option value="video">Видео</option>
              <option value="audio">Аудио</option>
              <option value="image">Изображение</option>
            </select>
            <label htmlFor="remote-source-filename">
              Имя файла (необязательно)
            </label>
            <input
              id="remote-source-filename"
              value={filename}
              disabled={creating}
              onChange={(event) => setFilename(event.target.value)}
            />
          </div>
        </div>
        <div className="actions">
          <button type="submit" disabled={creating || !url.trim()}>
            {creating ? 'Сервер получает ссылку…' : 'Передать ссылку серверу'}
          </button>
        </div>
      </form>

      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {notice && <p className="status">{notice}</p>}
      {pollError && <p className="error">{pollError}</p>}
      {loading && <p className="meta">Загружаем карточки источников…</p>}

      {!loading && sources.length === 0 && (
        <p className="meta">
          В работе пока нет удалённых источников. Можно также явно выбрать файл
          с компьютера в отдельном блоке или импортировать S3.
        </p>
      )}

      {sources.length > 0 && (
        <>
          <label htmlFor="remote-source-card">Карточка источника</label>
          <select
            id="remote-source-card"
            value={selectedSource?.sourceId ?? ''}
            onChange={(event) => {
              setSelectedId(event.target.value);
              setReplaceOpen(false);
              setError('');
              setNotice('');
            }}
          >
            {sources.map((source) => (
              <option key={source.sourceId} value={source.sourceId}>
                {source.sourceId} · {sourceStatusLabel(source.status)} · рев.{' '}
                {source.revision}
              </option>
            ))}
          </select>
        </>
      )}

      {selectedSource && (
        <article className="source-card">
          <div className="source-heading">
            <div>
              <strong>{selectedSource.sourceId}</strong>{' '}
              <span className="badge">
                {sourceStatusLabel(selectedSource.status)}
              </span>
            </div>
            <span className="meta">редакция {selectedSource.revision}</span>
          </div>
          <dl className="source-details">
            <dt>Классификация</dt>
            <dd>
              {sourceKindLabel(selectedSource.inputKind)}
              {selectedSource.provider
                ? ` · ${selectedSource.provider}${selectedSource.adapterVersion ? ` ${selectedSource.adapterVersion}` : ''}`
                : ' · адаптер не выбран'}
            </dd>
            <dt>Роль</dt>
            <dd>{selectedSource.role}</dd>
            <dt>Отпечаток URL</dt>
            <dd>
              <code>{selectedSource.urlFingerprint.slice(0, 20)}…</code>
            </dd>
            <dt>Срок ссылки</dt>
            <dd>{dateText(selectedSource.credentialExpiresAt)}</dd>
            <dt>Run</dt>
            <dd>
              {selectedSource.run
                ? `${selectedSource.run.runId} · шаг ${selectedSource.run.stepId}`
                : 'нет отдельного run'}
            </dd>
          </dl>

          {selectedSource.status === 'accepted' && selectedSource.media && (
            <p className="status">
              <strong>Принято:</strong> {selectedSource.media.filename} ·{' '}
              {formatBytes(selectedSource.media.sizeBytes)} · Artifact{' '}
              {selectedSource.media.artifactId}. Это подтверждённый результат
              сервера, а не ответ 202.
            </p>
          )}

          {selectedSource.progress && (
            <div className="source-progress">
              <p>
                <strong>Прогресс:</strong>{' '}
                {formatBytes(selectedSource.progress.bytesReceived)}
                {selectedSource.progress.totalBytes !== null
                  ? ` / ${formatBytes(selectedSource.progress.totalBytes)}`
                  : ' · общий размер неизвестен'}{' '}
                · попытка {selectedSource.progress.attemptNo}
              </p>
              {percent !== null && <progress max={100} value={percent} />}
              {polling && <span className="meta"> · опрашиваем статус</span>}
            </div>
          )}

          {unknownService && (
            <p className="warning">
              Сервис или страница не распознаны. Получение не запущено, Artifact
              не создан. Укажите поддерживаемую прямую ссылку либо выберите
              ручной файл явным действием.
            </p>
          )}
          {selectedFailure && (
            <p className="error" role="alert">
              {selectedFailure}
              {selectedSource.failure?.retryable ? ' Повтор возможен.' : ''}
            </p>
          )}

          {availableActions.length > 0 && (
            <div className="source-actions">
              <p className="meta">
                <strong>Доступные действия:</strong>{' '}
                {availableActions
                  .map((action) => sourceActionLabel(action))
                  .join(' · ')}
              </p>
              <div className="actions">
                {availableActions.includes('replace_url') && (
                  <button
                    type="button"
                    onClick={() => handleAction('replace_url')}
                  >
                    Заменить адрес
                  </button>
                )}
                {availableActions.includes('upload_local_file') && (
                  <button
                    type="button"
                    onClick={() => handleAction('upload_local_file')}
                  >
                    Выбрать локальный файл
                  </button>
                )}
              </div>
            </div>
          )}

          {replaceVisible && (
            <form
              className="replace-source-form"
              onSubmit={(event) => void replaceSourceUrl(event)}
              autoComplete="off"
            >
              <label htmlFor="replace-source-url">
                Обновить ссылку для {selectedSource.sourceId}
              </label>
              <input
                id="replace-source-url"
                type="url"
                inputMode="url"
                autoComplete="off"
                placeholder="https://cdn.example/new-signed-url.mp4"
                value={replaceUrl}
                disabled={replacing}
                onChange={(event) => setReplaceUrl(event.target.value)}
              />
              <p className="meta">
                Карточка {selectedSource.sourceId} и история импортов
                сохраняются. Запрос фиксирует редакцию {selectedSource.revision}
                ; при 412 новая версия не перезаписывается.
              </p>
              <div className="actions">
                <button
                  type="submit"
                  disabled={replacing || !replaceUrl.trim()}
                >
                  {replacing ? 'Заменяем адрес…' : 'Заменить адрес'}
                </button>
                <button
                  type="button"
                  disabled={replacing}
                  onClick={() => {
                    setReplaceOpen(false);
                    setReplaceUrl('');
                  }}
                >
                  Отмена
                </button>
              </div>
            </form>
          )}
        </article>
      )}
    </section>
  );
}

import {
  type FormEvent,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  ClipFlowApi,
  formatBytes,
  type RemoteSourceAction,
  type RemoteSourceView,
} from './api.js';
import {
  RemoteSourceController,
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

function dateText(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleString('ru-RU');
}

export function RemoteSourcePanel({
  workId,
  csrfToken,
  onLocalFileRequest,
  onAccepted,
}: RemoteSourcePanelProps) {
  const localFileRequestRef = useRef(onLocalFileRequest);
  localFileRequestRef.current = onLocalFileRequest;
  const acceptedCallbackRef = useRef(onAccepted);
  acceptedCallbackRef.current = onAccepted;
  const [controller] = useState(
    () =>
      new RemoteSourceController({
        client,
        workId,
        csrfToken,
        onLocalFileRequest: () => localFileRequestRef.current?.(),
      }),
  );
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  const notifiedAcceptedRef = useRef(new Set<string>());

  const selectedSource =
    state.sources.find((source) => source.sourceId === state.selectedId) ??
    state.sources[0] ??
    null;

  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);

  useEffect(() => {
    const media = selectedSource?.media;
    if (!media || notifiedAcceptedRef.current.has(media.artifactId)) return;
    notifiedAcceptedRef.current.add(media.artifactId);
    acceptedCallbackRef.current?.(selectedSource);
  }, [selectedSource]);

  function submitCreate(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void controller.submitCreate();
  }

  function submitReplace(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void controller.submitReplace();
  }

  function handleAction(action: RemoteSourceAction): void {
    if (action === 'replace_url') {
      controller.openReplace();
      return;
    }
    if (action === 'upload_local_file') controller.requestLocalFile();
  }

  const replaceVisible =
    state.replaceOpen ||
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

      <form onSubmit={submitCreate} autoComplete="off">
        <div className="split">
          <div>
            <label htmlFor="remote-source-url">Прямая HTTPS-ссылка</label>
            <input
              id="remote-source-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              placeholder="https://cdn.example/episode.mp4"
              value={state.url}
              disabled={state.creating}
              onChange={(event) =>
                controller.setCreateDraft({ url: event.target.value })
              }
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
              value={state.kind}
              disabled={state.creating}
              onChange={(event) =>
                controller.setCreateDraft({
                  kind: event.target.value as typeof state.kind,
                })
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
              value={state.role}
              disabled={state.creating}
              onChange={(event) =>
                controller.setCreateDraft({
                  role: event.target.value as typeof state.role,
                })
              }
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
              value={state.filename}
              disabled={state.creating}
              onChange={(event) =>
                controller.setCreateDraft({ filename: event.target.value })
              }
            />
          </div>
        </div>
        <div className="actions">
          <button type="submit" disabled={state.creating || !state.url.trim()}>
            {state.creating
              ? 'Сервер получает ссылку…'
              : 'Передать ссылку серверу'}
          </button>
        </div>
      </form>

      {state.error && (
        <p role="alert" className="error">
          {state.error}
        </p>
      )}
      {state.notice && <p className="status">{state.notice}</p>}
      {state.pollError && <p className="error">{state.pollError}</p>}
      {state.loading && <p className="meta">Загружаем карточки источников…</p>}

      {!state.loading && state.sources.length === 0 && (
        <p className="meta">
          В работе пока нет удалённых источников. Можно также явно выбрать файл
          с компьютера в отдельном блоке или импортировать S3.
        </p>
      )}

      {state.sources.length > 0 && (
        <>
          <label htmlFor="remote-source-card">Карточка источника</label>
          <select
            id="remote-source-card"
            value={selectedSource?.sourceId ?? ''}
            onChange={(event) => controller.selectSource(event.target.value)}
          >
            {state.sources.map((source) => (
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
              {state.polling && (
                <span className="meta"> · опрашиваем статус</span>
              )}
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
              onSubmit={submitReplace}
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
                value={state.replaceUrl}
                disabled={state.replacing}
                onChange={(event) =>
                  controller.setReplaceUrl(event.target.value)
                }
              />
              <p className="meta">
                Карточка {selectedSource.sourceId} и история импортов
                сохраняются. Запрос фиксирует редакцию {selectedSource.revision}
                ; при 412 новая версия не перезаписывается.
              </p>
              <div className="actions">
                <button
                  type="submit"
                  disabled={state.replacing || !state.replaceUrl.trim()}
                >
                  {state.replacing ? 'Заменяем адрес…' : 'Заменить адрес'}
                </button>
                <button
                  type="button"
                  disabled={state.replacing}
                  onClick={() => controller.closeReplace()}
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

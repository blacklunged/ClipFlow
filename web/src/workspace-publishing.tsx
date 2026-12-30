import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ClipFlowApi } from './api.js';
import {
  clipVersionContentUrl,
  clipVersionDownloadUrl,
  createChannel,
  createManualPublication,
  decideClipReview,
  getWorkspaceClipVersion,
  listChannels,
  listManualPublications,
  listReviewQueue,
  listVersionHistory,
  type ManualPublication,
  type ReviewState,
  removeClipMedia,
  updateChannel,
  type WorkspaceChannel,
  type WorkspaceChannelInput,
  type WorkspaceClipVersion,
} from './workspace-publishing-api.js';

export interface PublishingPageProps {
  api: ClipFlowApi;
  csrfToken: string;
  page: 'review' | 'publications' | 'channels';
  id?: string;
}

const reviewTabs: { value: ReviewState; label: string }[] = [
  { value: 'pending', label: 'На проверке' },
  { value: 'rejected', label: 'На доработке' },
  { value: 'approved', label: 'Одобрены' },
];

function dateText(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('ru-RU');
}

function dateTimeInputValue(date = new Date()): string {
  const local = new Date(date);
  local.setMinutes(local.getMinutes() - local.getTimezoneOffset());
  return local.toISOString().slice(0, 16);
}

function durationText(version: WorkspaceClipVersion['version']): string {
  const duration = version.quality.observed.durationMs;
  if (typeof duration !== 'number') return 'Длительность не указана';
  const seconds = Math.floor(duration / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Операция не выполнена. Повторите попытку.';
}

function NativeDialog({
  titleId,
  onClose,
  children,
}: {
  titleId: string;
  onClose(): void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    const returnFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    queueMicrotask(() => {
      dialog
        .querySelector<HTMLElement>('[autofocus], input, select, button')
        ?.focus();
    });
    return () => {
      if (dialog.open) dialog.close();
      if (returnFocus?.isConnected) returnFocus.focus();
      else
        document
          .querySelector<HTMLElement>('[data-dialog-focus-return]')
          ?.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="workspace-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

function ClipPoster({
  api,
  csrfToken,
  item,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  item: WorkspaceClipVersion;
}) {
  const posterRef = useRef<HTMLDivElement>(null);
  const loadedRef = useRef(false);
  const [imageUrl, setImageUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const version = item.version;

  useEffect(() => {
    if (item.mediaRemoved || loadedRef.current) return;
    let cancelled = false;
    let createdUrl = '';
    const controller = new AbortController();
    async function load() {
      try {
        const duration = version.quality.observed.durationMs;
        const frame = await api.previewClipVersion(item.workId, version.id, {
          csrfToken,
          expectedSha256: version.sha256,
          positionMs:
            typeof duration === 'number' ? Math.floor(duration / 2) : 0,
          signal: controller.signal,
        });
        if (cancelled) return;
        createdUrl = URL.createObjectURL(frame.blob);
        loadedRef.current = true;
        setImageUrl(createdUrl);
      } catch {
        if (!cancelled) setFailed(true);
      }
    }
    const element = posterRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      void load();
      return () => {
        cancelled = true;
        controller.abort();
        if (createdUrl) URL.revokeObjectURL(createdUrl);
      };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void load();
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(element);
    return () => {
      cancelled = true;
      controller.abort();
      observer.disconnect();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [api, csrfToken, item.mediaRemoved, item.workId, version]);

  return (
    <div ref={posterRef} className="workspace-poster">
      {imageUrl ? (
        <img src={imageUrl} alt="" loading="lazy" />
      ) : (
        <span aria-hidden="true">
          {failed || item.mediaRemoved ? '▧' : '▶'}
        </span>
      )}
    </div>
  );
}

function stateLabel(item: WorkspaceClipVersion): string {
  if (item.mediaRemoved) return 'Файл удалён';
  if (item.version.review?.decision === 'approved') return 'Одобрен';
  if (item.version.review?.decision === 'rejected') return 'На доработке';
  return 'Ожидает проверки';
}

function useReviewItem(api: ClipFlowApi, id?: string) {
  const [item, setItem] = useState<WorkspaceClipVersion | null>(null);
  const [history, setHistory] = useState<WorkspaceClipVersion[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setBusy(true);
    setError('');
    void Promise.all([
      getWorkspaceClipVersion(api, id, controller.signal),
      listVersionHistory(id, controller.signal),
    ])
      .then(([selected, versions]) => {
        if (controller.signal.aborted) return;
        setItem(selected);
        setHistory(versions);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [api, id]);

  return { item, setItem, history, busy, error };
}

function channelStatusLabel(status: string): string {
  switch (status) {
    case 'active':
      return 'Подключён';
    case 'authorization_required':
      return 'Требует авторизации';
    case 'restricted':
      return 'Ограничен';
    case 'revoked':
      return 'Доступ отозван';
    default:
      return status;
  }
}

function formatMilliseconds(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}.${String(milliseconds % 1000).padStart(3, '0')}`;
}

function ReviewDetail({
  api,
  csrfToken,
  id,
}: Pick<PublishingPageProps, 'api' | 'csrfToken' | 'id'>) {
  const { item, setItem, history, busy, error } = useReviewItem(api, id);
  const [sourceLabel, setSourceLabel] = useState('Не определён');
  const [reason, setReason] = useState('');
  const [decisionBusy, setDecisionBusy] = useState(false);
  const [message, setMessage] = useState('');
  const sourceArtifactId =
    typeof item?.version.snapshot?.render?.sourceArtifactId === 'string'
      ? item.version.snapshot.render.sourceArtifactId
      : null;
  const provenanceSource =
    typeof item?.version.provenance.source === 'string'
      ? item.version.provenance.source
      : null;

  useEffect(() => {
    if (!item) return;
    if (!sourceArtifactId) {
      setSourceLabel(provenanceSource ?? 'Не определён');
      return;
    }
    const controller = new AbortController();
    void api
      .listArtifacts(item.workId)
      .then((artifacts) => {
        if (controller.signal.aborted) return;
        const source = artifacts.find(
          (entry) => entry.artifact.id === sourceArtifactId,
        );
        setSourceLabel(source?.link.filename ?? sourceArtifactId);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSourceLabel(sourceArtifactId);
      });
    return () => controller.abort();
  }, [api, item?.workId, item?.version.id, sourceArtifactId, provenanceSource]);

  async function submitDecision(decision: 'approved' | 'rejected') {
    if (!item || decisionBusy) return;
    setDecisionBusy(true);
    setMessage('');
    try {
      const review = await decideClipReview(
        api,
        item,
        decision,
        csrfToken,
        decision === 'rejected' ? reason.trim() : undefined,
        null,
      );
      setItem({ ...item, version: { ...item.version, review } });
      setMessage(
        decision === 'approved'
          ? 'Версия одобрена.'
          : 'Версия отправлена на доработку.',
      );
    } catch (failure) {
      setMessage(errorMessage(failure));
    } finally {
      setDecisionBusy(false);
    }
  }

  if (busy)
    return (
      <section className="workspace-panel" aria-busy="true">
        Загружаю версию и историю…
      </section>
    );
  if (error || !item)
    return (
      <section className="workspace-panel" role="alert">
        {error || 'Версия не найдена.'}
      </section>
    );

  const version = item.version;
  const observed = version.quality.observed;
  const render = version.snapshot?.render ?? {};
  const startMs = typeof render.startMs === 'number' ? render.startMs : null;
  const endMs = typeof render.endMs === 'number' ? render.endMs : null;
  return (
    <div className="workspace-grid workspace-review-detail">
      <section className="workspace-panel workspace-review-player">
        <div className="workspace-actions">
          <a href="/review">‹ Проверка</a>
          <span
            className={`workspace-status ${version.quality.passed ? 'is-good' : 'is-bad'}`}
          >
            {version.quality.passed
              ? 'Техническая проверка пройдена'
              : 'Техническая проверка не пройдена'}
          </span>
        </div>
        {item.mediaRemoved ? (
          <div className="workspace-empty" role="status">
            MP4 удалён. Решение и данные версии сохранены.
          </div>
        ) : (
          // biome-ignore lint/a11y/useMediaCaption: The reviewed MP4 owns any embedded caption track; no sidecar exists in this API.
          <video
            className="workspace-review-video"
            controls
            playsInline
            preload="metadata"
            src={clipVersionContentUrl(version.id)}
            aria-label={`Видео ${version.filename}, версия ${version.revision}`}
          />
        )}
        {message && (
          <p className="workspace-message" role="status">
            {message}
          </p>
        )}
      </section>

      <section className="workspace-panel workspace-review-info">
        <div className="workspace-actions workspace-breadcrumbs">
          <span>Проверка</span>
          <span aria-hidden="true">/</span>
          <span>Версия {version.revision}</span>
        </div>
        <h1>{version.filename}</h1>
        <p>
          {durationText(version)} · создан {dateText(version.createdAt)}
        </p>
        <dl className="workspace-details">
          <dt>Версия клипа</dt>
          <dd>{version.revision}</dd>
          <dt>Источник</dt>
          <dd>{sourceLabel}</dd>
          <dt>Тип результата</dt>
          <dd>{String(version.provenance.kind)}</dd>
          <dt>Таймкоды исходника</dt>
          <dd>
            {startMs !== null && endMs !== null
              ? `${formatMilliseconds(startMs)}–${formatMilliseconds(endMs)}`
              : 'Не сохранены'}
          </dd>
          <dt>SHA-256</dt>
          <dd>
            <code>{version.sha256}</code>
          </dd>
          <dt>Размер</dt>
          <dd>{(version.sizeBytes / (1024 * 1024)).toFixed(1)} МБ</dd>
          <dt>Видеокодек</dt>
          <dd>{observed.videoCodec ?? 'Нет данных'}</dd>
          <dt>Проверка</dt>
          <dd>{stateLabel(item)}</dd>
        </dl>
        {item.scene && (
          <a
            className="workspace-button"
            href={`/queue/${encodeURIComponent(item.scene.runId)}?scene=${encodeURIComponent(item.scene.sceneId)}`}
          >
            Настройки сцены
          </a>
        )}
        {version.review ? (
          <div
            className={`workspace-review-decision ${version.review.decision}`}
          >
            <strong>
              {version.review.decision === 'approved'
                ? 'Одобрено'
                : 'На доработке'}
            </strong>
            <p>{dateText(version.review.decidedAt)}</p>
            {version.review.reason && <p>{version.review.reason}</p>}
          </div>
        ) : (
          <div className="workspace-review-actions">
            <label htmlFor="review-reason">Причина возврата</label>
            <textarea
              id="review-reason"
              maxLength={2000}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
            <div className="workspace-actions">
              <button
                type="button"
                onClick={() => void submitDecision('rejected')}
                disabled={decisionBusy || !reason.trim()}
              >
                На доработку
              </button>
              <button
                type="button"
                className="workspace-primary"
                onClick={() => void submitDecision('approved')}
                disabled={decisionBusy || !version.quality.passed}
              >
                Одобрить версию
              </button>
            </div>
            {!version.quality.passed && (
              <p className="workspace-hint">
                Одобрение доступно после успешной технической проверки.
              </p>
            )}
          </div>
        )}
        {version.review?.decision === 'approved' && (
          <a className="workspace-primary-link" href="/publications">
            Перейти к публикациям
          </a>
        )}
      </section>

      <section className="workspace-panel workspace-version-history">
        <h2>История версий</h2>
        <div className="workspace-version-list">
          {history.map((entry) => (
            <a
              key={entry.version.id}
              className={`workspace-version-row ${entry.version.id === version.id ? 'is-current' : ''}`}
              href={`/review/${encodeURIComponent(entry.version.id)}`}
            >
              <strong>Версия {entry.version.revision}</strong>
              <span>{stateLabel(entry)}</span>
              <time dateTime={entry.version.createdAt}>
                {dateText(entry.version.createdAt)}
              </time>
            </a>
          ))}
        </div>
      </section>
    </div>
  );
}

function ReviewList({
  api,
  csrfToken,
}: Pick<PublishingPageProps, 'api' | 'csrfToken'>) {
  const [state, setState] = useState<ReviewState>('pending');
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [items, setItems] = useState<WorkspaceClipVersion[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError('');
    void listReviewQueue(api, state, appliedSearch)
      .then((next) => {
        if (!controller.signal.aborted) setItems(next);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [api, state, appliedSearch]);

  function searchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAppliedSearch(search.trim());
  }

  return (
    <div className="workspace-panel">
      <header className="workspace-page-heading">
        <div>
          <p className="workspace-eyebrow">Этап контроля</p>
          <h1>Проверка</h1>
        </div>
        <a className="workspace-primary-link" href="/publications">
          К публикациям
        </a>
      </header>
      <div
        className="workspace-tabs"
        role="tablist"
        aria-label="Состояние проверки"
      >
        {reviewTabs.map((tab) => (
          <button
            type="button"
            role="tab"
            aria-selected={state === tab.value}
            className={state === tab.value ? 'is-active' : ''}
            key={tab.value}
            onClick={() => setState(tab.value)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <form className="workspace-search" onSubmit={searchSubmit}>
        <label className="visually-hidden" htmlFor="review-search">
          Поиск по клипам
        </label>
        <input
          id="review-search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Название, источник или версия"
        />
        <button type="submit">Найти</button>
      </form>
      {busy ? (
        <p role="status">Загружаю клипы…</p>
      ) : error ? (
        <div className="workspace-error" role="alert">
          {error}
          <button
            type="button"
            onClick={() => setAppliedSearch((value) => `${value} `)}
          >
            Повторить
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="workspace-empty">
          <strong>Здесь пока нет клипов</strong>
          <p>Готовые версии появятся после рендера.</p>
        </div>
      ) : (
        <div className="workspace-grid workspace-review-grid">
          {items.map((item) => (
            <article
              className="workspace-card workspace-review-card"
              key={item.version.id}
            >
              <a
                href={`/review/${encodeURIComponent(item.version.id)}`}
                className="workspace-card-link"
              >
                <ClipPoster api={api} csrfToken={csrfToken} item={item} />
                <h2>{item.version.filename}</h2>
                <p>
                  {durationText(item.version)} · версия {item.version.revision}
                </p>
                <p>{dateText(item.version.createdAt)}</p>
                <span className="workspace-status">{stateLabel(item)}</span>
              </a>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}

function PublicationForm({
  item,
  channels,
  csrfToken,
  onClose,
  onCreated,
}: {
  item: WorkspaceClipVersion;
  channels: WorkspaceChannel[];
  csrfToken: string;
  onClose(): void;
  onCreated(publication: ManualPublication): void;
}) {
  const [accountId, setAccountId] = useState(channels[0]?.id ?? '');
  const [publishedUrl, setPublishedUrl] = useState('');
  const [publishedAt, setPublishedAt] = useState(() => dateTimeInputValue());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      const created = await createManualPublication(
        {
          versionId: item.version.id,
          accountId,
          publishedUrl: publishedUrl.trim(),
          publishedAt: new Date(publishedAt).toISOString(),
        },
        csrfToken,
      );
      onCreated(created);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <NativeDialog titleId="publication-dialog-title" onClose={onClose}>
      <div className="workspace-actions">
        <h2 id="publication-dialog-title">Отметить опубликованным</h2>
        <button type="button" onClick={onClose} aria-label="Закрыть">
          ×
        </button>
      </div>
      <p>
        {item.version.filename} · версия {item.version.revision}
      </p>
      {channels.length === 0 ? (
        <p className="workspace-hint">
          Сначала подключите или добавьте канал в контур публикаций.
        </p>
      ) : (
        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="publication-channel">Канал</label>
          <select
            id="publication-channel"
            value={accountId}
            onChange={(event) => setAccountId(event.target.value)}
            required
          >
            {channels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                {channel.displayName} · {channel.platform}
              </option>
            ))}
          </select>
          <label htmlFor="publication-url">Ссылка на ролик</label>
          <input
            id="publication-url"
            type="url"
            required
            value={publishedUrl}
            onChange={(event) => setPublishedUrl(event.target.value)}
            placeholder="https://…"
          />
          <label htmlFor="publication-date">Дата публикации</label>
          <input
            id="publication-date"
            type="datetime-local"
            required
            value={publishedAt}
            onChange={(event) => setPublishedAt(event.target.value)}
          />
          {error && (
            <p className="workspace-error" role="alert">
              {error}
            </p>
          )}
          <div className="workspace-actions">
            <button type="button" onClick={onClose}>
              Отмена
            </button>
            <button
              type="submit"
              className="workspace-primary"
              disabled={busy || channels.length === 0}
            >
              {busy ? 'Сохраняю…' : 'Сохранить запись'}
            </button>
          </div>
        </form>
      )}
    </NativeDialog>
  );
}

function PublicationsPage({
  api,
  csrfToken,
}: Pick<PublishingPageProps, 'api' | 'csrfToken'>) {
  const [tab, setTab] = useState<'ready' | 'history'>('ready');
  const [ready, setReady] = useState<WorkspaceClipVersion[]>([]);
  const [removalPending, setRemovalPending] = useState<WorkspaceClipVersion[]>(
    [],
  );
  const [history, setHistory] = useState<ManualPublication[]>([]);
  const [channels, setChannels] = useState<WorkspaceChannel[]>([]);
  const [dialogItem, setDialogItem] = useState<WorkspaceClipVersion | null>(
    null,
  );
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  async function refresh() {
    setBusy(true);
    setError('');
    try {
      const [approved, publications, availableChannels] = await Promise.all([
        listReviewQueue(api, 'approved'),
        listManualPublications(),
        listChannels(),
      ]);
      setReady(approved.filter((item) => !item.mediaRemoved));
      setRemovalPending(
        approved.filter((item) => item.removalStatus === 'pending'),
      );
      setHistory(publications);
      setChannels(availableChannels);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, [api]);

  async function deleteMedia(item: WorkspaceClipVersion) {
    const name = `${item.version.filename}, версия ${item.version.revision}`;
    if (
      !window.confirm(
        `Удалить MP4 «${name}»? История одобрения и записи публикаций останутся.`,
      )
    )
      return;
    setError('');
    try {
      const result = await removeClipMedia(item.version.id, csrfToken);
      setReady((current) =>
        current.filter((entry) => entry.version.id !== item.version.id),
      );
      setRemovalPending((current) =>
        current.filter((entry) => entry.version.id !== item.version.id),
      );
      setHistory((current) =>
        current.map((entry) =>
          entry.versionId === item.version.id
            ? { ...entry, mediaRemoved: true }
            : entry,
        ),
      );
      setError(
        result.sharedObjectRetained
          ? 'Файл этой версии отключён. Общий объект оставлен доступным другим записям.'
          : 'MP4 удалён. История публикаций сохранена.',
      );
    } catch (failure) {
      await refresh();
      setError(errorMessage(failure));
    }
  }

  return (
    <div className="workspace-panel">
      <header className="workspace-page-heading">
        <div>
          <p className="workspace-eyebrow">Ручная публикация</p>
          <h1>Публикации</h1>
          <p>Автоматическая отправка на площадки не подключена.</p>
        </div>
        <a href="/channels">Каналы</a>
      </header>
      <div className="workspace-tabs" role="tablist" aria-label="Публикации">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'ready'}
          className={tab === 'ready' ? 'is-active' : ''}
          onClick={() => setTab('ready')}
        >
          Ожидают публикации
        </button>
        <button
          type="button"
          role="tab"
          data-dialog-focus-return
          aria-selected={tab === 'history'}
          className={tab === 'history' ? 'is-active' : ''}
          onClick={() => setTab('history')}
        >
          История
        </button>
      </div>
      {error && (
        <p className="workspace-message" role="status">
          {error}
        </p>
      )}
      {busy ? (
        <p role="status">Загружаю публикации…</p>
      ) : tab === 'ready' ? (
        ready.length === 0 ? (
          <div className="workspace-empty">
            <strong>Нет одобренных MP4</strong>
            <p>Одобренные версии появятся здесь после проверки.</p>
          </div>
        ) : (
          <div className="workspace-grid workspace-publication-grid">
            {ready.map((item) => (
              <article
                className="workspace-card workspace-publication-card"
                key={item.version.id}
              >
                <ClipPoster api={api} csrfToken={csrfToken} item={item} />
                <h2>{item.version.filename}</h2>
                <p>
                  {durationText(item.version)} · версия {item.version.revision}
                </p>
                <p>
                  Одобрен{' '}
                  {item.version.review
                    ? dateText(item.version.review.decidedAt)
                    : '—'}
                </p>
                <div className="workspace-actions">
                  <a href={clipVersionDownloadUrl(item.version.id)} download>
                    Скачать
                  </a>
                  <button
                    type="button"
                    onClick={() => setDialogItem(item)}
                    disabled={channels.length === 0}
                  >
                    Отметить опубликованным
                  </button>
                  <details className="workspace-card-menu">
                    <summary>Ещё</summary>
                    <button
                      type="button"
                      onClick={() => void deleteMedia(item)}
                    >
                      Удалить MP4…
                    </button>
                  </details>
                </div>
                {channels.length === 0 && (
                  <p className="workspace-hint">Нет доступных каналов.</p>
                )}
              </article>
            ))}
          </div>
        )
      ) : history.length === 0 ? (
        <div className="workspace-empty">
          <strong>История пуста</strong>
          <p>Сохранённые ручные отметки появятся здесь.</p>
        </div>
      ) : (
        <div className="workspace-grid workspace-publication-history">
          {history.map((publication) => (
            <article className="workspace-card" key={publication.id}>
              <div className="workspace-actions">
                <h2>{publication.title}</h2>
                <span>{dateText(publication.publishedAt)}</span>
              </div>
              <p>
                {publication.channelName} ·{' '}
                {publication.campaign ?? 'Кампания не указана'}
              </p>
              <p>{publication.mediaRemoved ? 'Файл удалён' : 'MP4 сохранён'}</p>
              <div className="workspace-actions">
                <a
                  href={`/review/${encodeURIComponent(publication.versionId)}`}
                >
                  Версия клипа
                </a>
                <a
                  href={publication.publishedUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Открыть ролик ↗
                </a>
              </div>
            </article>
          ))}
        </div>
      )}
      {tab === 'ready' && removalPending.length > 0 && (
        <section className="workspace-panel workspace-removal-pending">
          <h2>Удаление файла ожидает завершения</h2>
          <p>
            Доступ к этим версиям уже закрыт. Повторите завершение, если
            хранилище было недоступно.
          </p>
          <div className="workspace-grid">
            {removalPending.map((item) => (
              <article className="workspace-card" key={item.version.id}>
                <h3>
                  {item.version.filename} · версия {item.version.revision}
                </h3>
                <button type="button" onClick={() => void deleteMedia(item)}>
                  Повторить удаление
                </button>
              </article>
            ))}
          </div>
        </section>
      )}
      {dialogItem && (
        <PublicationForm
          item={dialogItem}
          channels={channels}
          csrfToken={csrfToken}
          onClose={() => setDialogItem(null)}
          onCreated={(publication) => {
            setHistory((current) => [publication, ...current]);
            setDialogItem(null);
            setTab('history');
            setReady((current) =>
              current.filter(
                (entry) => entry.version.id !== publication.versionId,
              ),
            );
          }}
        />
      )}
    </div>
  );
}

function ChannelCreateDialog({
  csrfToken,
  onClose,
  onCreated,
}: {
  csrfToken: string;
  onClose(): void;
  onCreated(channel: WorkspaceChannel): void;
}) {
  const [externalChannelId, setExternalChannelId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [channelUrl, setChannelUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const input: WorkspaceChannelInput = {
        externalChannelId: externalChannelId.trim(),
        displayName: displayName.trim(),
        channelUrl: channelUrl.trim() || null,
      };
      onCreated(await createChannel(input, csrfToken));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <NativeDialog titleId="channel-create-title" onClose={onClose}>
      <div className="workspace-actions">
        <h2 id="channel-create-title">Добавить YouTube-канал</h2>
        <button type="button" onClick={onClose} aria-label="Закрыть">
          ×
        </button>
      </div>
      <p>
        Сохранится только ID и введённые данные. Авторизация и запросы к YouTube
        здесь не выполняются.
      </p>
      <form onSubmit={(event) => void submit(event)}>
        <label htmlFor="channel-external-id">ID канала YouTube</label>
        <input
          id="channel-external-id"
          required
          maxLength={128}
          value={externalChannelId}
          onChange={(event) => setExternalChannelId(event.target.value)}
          placeholder="UC…"
        />
        <label htmlFor="channel-display-name">Название</label>
        <input
          id="channel-display-name"
          required
          maxLength={200}
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
        />
        <label htmlFor="channel-create-url">Ссылка (необязательно)</label>
        <input
          id="channel-create-url"
          type="url"
          value={channelUrl}
          onChange={(event) => setChannelUrl(event.target.value)}
          placeholder="https://www.youtube.com/channel/UC…"
        />
        {error && (
          <p className="workspace-error" role="alert">
            {error}
          </p>
        )}
        <div className="workspace-actions">
          <button type="button" onClick={onClose}>
            Отмена
          </button>
          <button type="submit" className="workspace-primary" disabled={busy}>
            {busy ? 'Сохраняю…' : 'Добавить канал'}
          </button>
        </div>
      </form>
    </NativeDialog>
  );
}

function ChannelsPage({
  csrfToken,
  id,
}: Pick<PublishingPageProps, 'csrfToken' | 'id'>) {
  const [channels, setChannels] = useState<WorkspaceChannel[]>([]);
  const [history, setHistory] = useState<ManualPublication[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const channel = useMemo(
    () => channels.find((item) => item.id === id) ?? null,
    [channels, id],
  );
  const [channelUrl, setChannelUrl] = useState('');
  const [campaign, setCampaign] = useState('');
  const [saving, setSaving] = useState(false);
  const [addOpen, setAddOpen] = useState(false);

  useEffect(() => {
    let active = true;
    setBusy(true);
    void Promise.all([
      listChannels(),
      listManualPublications(id ? { accountId: id } : {}),
    ])
      .then(([nextChannels, nextHistory]) => {
        if (!active) return;
        setChannels(nextChannels);
        setHistory(nextHistory);
      })
      .catch((failure: unknown) => {
        if (active) setError(errorMessage(failure));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [id]);

  useEffect(() => {
    setChannelUrl(channel?.channelUrl ?? '');
    setCampaign(channel?.currentCampaign ?? '');
  }, [channel]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!channel) return;
    setSaving(true);
    setError('');
    try {
      const updated = await updateChannel(
        channel.id,
        {
          channelUrl: channelUrl.trim() || null,
          currentCampaign: campaign.trim() || null,
        },
        csrfToken,
      );
      setChannels((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  }

  if (busy)
    return (
      <section className="workspace-panel" aria-busy="true">
        Загружаю каналы…
      </section>
    );
  if (error && !channels.length)
    return (
      <section className="workspace-panel" role="alert">
        {error}
      </section>
    );
  if (id && !channel)
    return (
      <section className="workspace-panel">
        <a href="/channels">‹ Каналы</a>
        <p>Канал не найден.</p>
      </section>
    );
  if (!id) {
    return (
      <section className="workspace-panel">
        <header className="workspace-page-heading">
          <div>
            <p className="workspace-eyebrow">Настройки публикации</p>
            <h1>Каналы</h1>
          </div>
          <div className="workspace-actions">
            <a href="/publications">Публикации</a>
            <button
              type="button"
              className="workspace-primary"
              onClick={() => setAddOpen(true)}
            >
              Добавить канал
            </button>
          </div>
        </header>
        {channels.length === 0 ? (
          <div className="workspace-empty">
            <strong>Каналов пока нет</strong>
            <p>
              Добавьте канал по его ID и названию, чтобы вручную учитывать
              публикации.
            </p>
          </div>
        ) : (
          <div className="workspace-grid workspace-channel-grid">
            {channels.map((item) => (
              <a
                className="workspace-card workspace-channel-card"
                href={`/channels/${encodeURIComponent(item.id)}`}
                key={item.id}
              >
                <span className="workspace-channel-platform">
                  {item.platform}
                </span>
                <h2>{item.displayName}</h2>
                <p>{item.currentCampaign ?? 'Текущая кампания не указана'}</p>
                <p>
                  {item.publicationCount} записанных публикаций ·{' '}
                  {item.metrics ? 'Есть метрики' : 'Нет данных'}
                </p>
                <span className="workspace-status">
                  {channelStatusLabel(item.status)}
                </span>
              </a>
            ))}
          </div>
        )}
        {addOpen && (
          <ChannelCreateDialog
            csrfToken={csrfToken}
            onClose={() => setAddOpen(false)}
            onCreated={(created) => {
              setChannels((current) =>
                current.some((item) => item.id === created.id)
                  ? current.map((item) =>
                      item.id === created.id ? created : item,
                    )
                  : [...current, created].sort((a, b) =>
                      a.displayName.localeCompare(b.displayName, 'ru'),
                    ),
              );
              setAddOpen(false);
            }}
          />
        )}
      </section>
    );
  }

  return (
    <div className="workspace-panel">
      <div className="workspace-actions workspace-breadcrumbs">
        <a href="/channels">Каналы</a>
        <span aria-hidden="true">/</span>
        <span>{channel?.displayName}</span>
      </div>
      <header className="workspace-page-heading">
        <div>
          <p className="workspace-eyebrow">{channel?.platform}</p>
          <h1>{channel?.displayName}</h1>
        </div>
        <a href={channel?.channelUrl} target="_blank" rel="noreferrer">
          Открыть канал ↗
        </a>
      </header>
      {error && (
        <p className="workspace-error" role="alert">
          {error}
        </p>
      )}
      <div className="workspace-grid workspace-channel-detail-grid">
        <section className="workspace-card">
          <h2>Связь канала</h2>
          <form onSubmit={(event) => void save(event)}>
            <label htmlFor="channel-url">Ссылка на канал</label>
            <input
              id="channel-url"
              type="url"
              required
              value={channelUrl}
              onChange={(event) => setChannelUrl(event.target.value)}
            />
            <label htmlFor="channel-campaign">Текущая кампания</label>
            <input
              id="channel-campaign"
              maxLength={200}
              value={campaign}
              onChange={(event) => setCampaign(event.target.value)}
              placeholder="Не указана"
            />
            <button
              type="submit"
              className="workspace-primary"
              disabled={saving}
            >
              {saving ? 'Сохраняю…' : 'Сохранить'}
            </button>
          </form>
          <p>
            Состояние подключения: {channelStatusLabel(channel?.status ?? '')}
          </p>
        </section>
        <section className="workspace-card">
          <h2>Статистика</h2>
          <p>Нет данных от источника статистики.</p>
        </section>
      </div>
      <section className="workspace-panel workspace-channel-history">
        <div className="workspace-actions">
          <h2>История роликов</h2>
          <a
            href={`/publications?channel=${encodeURIComponent(channel?.id ?? '')}`}
          >
            Все публикации
          </a>
        </div>
        {history.length === 0 ? (
          <div className="workspace-empty">
            <p>Публикаций пока нет.</p>
            <a href="/publications">Отметить публикацию вручную</a>
          </div>
        ) : (
          <div className="workspace-version-list">
            {history.map((publication) => (
              <article className="workspace-version-row" key={publication.id}>
                <div>
                  <strong>{publication.title}</strong>
                  <p>
                    {dateText(publication.publishedAt)} ·{' '}
                    {publication.campaign ?? 'Кампания не указана'}
                  </p>
                  <p>
                    {publication.mediaRemoved ? 'Файл удалён' : 'MP4 сохранён'}
                  </p>
                </div>
                <a
                  href={publication.publishedUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Открыть ролик ↗
                </a>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

export function PublishingPage({
  api,
  csrfToken,
  page,
  id,
}: PublishingPageProps) {
  if (page === 'review')
    return id ? (
      <ReviewDetail api={api} csrfToken={csrfToken} id={id} />
    ) : (
      <ReviewList api={api} csrfToken={csrfToken} />
    );
  if (page === 'publications')
    return <PublicationsPage api={api} csrfToken={csrfToken} />;
  return <ChannelsPage csrfToken={csrfToken} id={id} />;
}

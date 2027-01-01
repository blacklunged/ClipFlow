import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ClipFlowApi, UploadRole } from './api.js';
import {
  type CatalogKind,
  detectMediaChromaKey,
  getMediaCatalogEntry,
  listMediaCatalog,
  listWorkspaceRuns,
  loadMediaThumbnail,
  type MaterialRole,
  type MediaCatalogEntry,
  type PersistedUploadDraft,
  readUploadDrafts,
  removeUploadDraft,
  saveUploadDraft,
  uploadCatalogMedia,
  type WorkspaceRunSummary,
} from './workspace-media-api.js';
import {
  WorkspaceFeedback,
  WorkspaceHeading,
  WorkspaceIcon,
  workspaceDate,
} from './workspace-ui.js';

export interface MediaPageProps {
  api: ClipFlowApi;
  csrfToken: string;
  id?: string;
  tab?: string;
}

export interface MaterialPickerProps {
  api: ClipFlowApi;
  csrfToken: string;
  workId?: string;
  value: string | null;
  onChange: (asset: MediaCatalogEntry | null) => void;
  materialRole?: MaterialRole;
  onUpload?: (
    file: File,
    role: UploadRole,
  ) => Promise<MediaCatalogEntry | undefined>;
}

const materialLabels: Record<MaterialRole, string> = {
  background: 'Фон',
  banner: 'Баннер',
  midroll: 'Мидролл',
  audio: 'Звук',
  other: 'Материал',
};

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Не удалось загрузить медиатеку.';
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs < 0)
    return 'Длительность не указана';
  const total = Math.floor(durationMs / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function runStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    recognizing: 'Распознавание',
    selecting: 'Отбор сцен',
    ready: 'Размечен',
    rendering: 'Рендер',
    completed: 'Готов',
    stopped: 'Остановлен',
    pending: 'Ожидает запуска',
    queued: 'В очереди',
    running: 'Идёт разметка',
    waiting_manual: 'Ожидает решения',
    waiting_review: 'Ожидает проверки',
    succeeded: 'Размечен',
    failed: 'Ошибка разметки',
    cancelled: 'Отменён',
    skipped: 'Пропущен',
  };
  return labels[status] ?? status;
}

function mediaStatus(
  entry: MediaCatalogEntry,
  runs: readonly WorkspaceRunSummary[],
): string {
  const latest = runs
    .filter((run) => run.sourceArtifactId === entry.artifact.id)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  return latest ? runStatusLabel(latest.status) : 'Загружен';
}

function Thumbnail({ entry }: { entry: MediaCatalogEntry }) {
  const element = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const isAudio = entry.link.role === 'audio';
  useEffect(() => {
    const node = element.current;
    if (!node || isAudio || entry.removalPending) return;
    const controller = new AbortController();
    let active = true;
    let objectUrl: string | null = null;
    const observer = new IntersectionObserver(
      (records) => {
        if (!records.some((record) => record.isIntersecting)) return;
        observer.disconnect();
        void loadMediaThumbnail(entry, controller.signal)
          .then((value) => {
            objectUrl = value;
            if (active) setUrl(value);
            else URL.revokeObjectURL(value);
          })
          .catch(() => {
            if (active) setFailed(true);
          });
      },
      { rootMargin: '220px' },
    );
    observer.observe(node);
    return () => {
      active = false;
      controller.abort();
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [entry, isAudio]);
  return (
    <div ref={element} className="workspace-media-thumb">
      {url ? (
        <img src={url} alt="" loading="lazy" />
      ) : (
        <span aria-hidden="true">
          {isAudio
            ? 'Звуковая дорожка'
            : failed || entry.removalPending
              ? 'Миниатюра недоступна'
              : 'Загрузка миниатюры'}
        </span>
      )}
      {entry.link.role === 'video' && (
        <span className="workspace-media-duration">
          {formatDuration(entry.durationMs)}
        </span>
      )}
    </div>
  );
}

function UploadDialog({
  api,
  csrfToken,
  workId,
  kind,
  onClose,
  onUploaded,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  workId?: string;
  kind: CatalogKind;
  onClose: () => void;
  onUploaded: () => void;
}) {
  const [files, setFiles] = useState<
    Array<{
      file: File;
      progress: number;
      state: string;
      workId?: string;
      session?: PersistedUploadDraft['session'];
    }>
  >([]);
  const [role, setRole] = useState<MaterialRole>('background');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement;
    if (!dialog.open) dialog.showModal();
    closeButtonRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus();
    };
  }, []);
  const addFiles = (selected: FileList | null) => {
    if (!selected) return;
    const drafts = readUploadDrafts();
    setFiles((current) => [
      ...current,
      ...Array.from(selected)
        .filter(
          (file) =>
            !current.some(
              (item) =>
                item.file.name === file.name &&
                item.file.size === file.size &&
                item.file.lastModified === file.lastModified,
            ),
        )
        .map((file) => {
          const draft = drafts.find(
            (item) =>
              item.filename === file.name &&
              item.sizeBytes === file.size &&
              item.lastModified === file.lastModified &&
              item.catalogKind === kind,
          );
          return {
            file,
            progress: draft?.session
              ? Math.round(
                  (draft.session.receivedBytes /
                    Math.max(1, draft.session.sizeBytes)) *
                    100,
                )
              : 0,
            state: draft ? 'Можно продолжить загрузку' : 'Ожидает загрузки',
            ...(draft ? { workId: draft.workId, session: draft.session } : {}),
          };
        }),
    ]);
  };
  const upload = async () => {
    if (!files.length) return;
    setBusy(true);
    setError(null);
    let hasFailure = false;
    for (let index = 0; index < files.length; index += 1) {
      const current = files[index];
      if (current.state === 'Загружен') continue;
      const fileRole: UploadRole = current.file.type.startsWith('audio/')
        ? 'audio'
        : current.file.type.startsWith('image/')
          ? 'image'
          : 'video';
      setFiles((items) =>
        items.map((item, at) =>
          at === index ? { ...item, state: 'Загрузка' } : item,
        ),
      );
      try {
        let destinationWorkId = current.workId ?? workId;
        if (!destinationWorkId) {
          const created = await api.createWork(current.file.name, csrfToken);
          destinationWorkId = created.id;
          setFiles((items) =>
            items.map((item, at) =>
              at === index ? { ...item, workId: created.id } : item,
            ),
          );
          saveUploadDraft({
            workId: created.id,
            filename: current.file.name,
            sizeBytes: current.file.size,
            lastModified: current.file.lastModified,
            role: fileRole,
            catalogKind: kind,
            materialRole: role,
            ...(current.session ? { session: current.session } : {}),
          });
        }
        await uploadCatalogMedia(
          api,
          destinationWorkId,
          current.file,
          kind,
          role,
          csrfToken,
          (progress) => {
            setFiles((items) =>
              items.map((item, at) =>
                at === index ? { ...item, progress } : item,
              ),
            );
          },
          {
            ...(current.session ? { session: current.session } : {}),
            onSession: (session) => {
              setFiles((items) =>
                items.map((item, at) =>
                  at === index ? { ...item, session } : item,
                ),
              );
              saveUploadDraft({
                workId: destinationWorkId,
                filename: current.file.name,
                sizeBytes: current.file.size,
                lastModified: current.file.lastModified,
                role: fileRole,
                catalogKind: kind,
                materialRole: role,
                session,
              });
            },
          },
        );
        removeUploadDraft(
          destinationWorkId,
          current.file.name,
          current.file.size,
          current.file.lastModified,
        );
        setFiles((items) =>
          items.map((item, at) =>
            at === index ? { ...item, progress: 100, state: 'Загружен' } : item,
          ),
        );
      } catch (reason) {
        hasFailure = true;
        setFiles((items) =>
          items.map((item, at) =>
            at === index ? { ...item, state: 'Ошибка' } : item,
          ),
        );
        setError(`${current.file.name}: ${errorText(reason)}`);
      }
    }
    setBusy(false);
    if (!hasFailure) onUploaded();
  };
  return (
    <dialog
      ref={dialogRef}
      className="workspace-upload-dialog"
      aria-labelledby="media-upload-title"
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={onClose}
    >
      <div className="workspace-actions">
        <h2 id="media-upload-title">Загрузка файлов</h2>
        <button
          ref={closeButtonRef}
          type="button"
          disabled={busy}
          onClick={() => dialogRef.current?.close()}
        >
          Закрыть
        </button>
      </div>
      <button
        type="button"
        className="workspace-card"
        onClick={() => inputRef.current?.click()}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          addFiles(event.dataTransfer.files);
        }}
      >
        Перетащите файлы сюда или выберите файлы
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          addFiles(event.currentTarget.files);
          event.currentTarget.value = '';
        }}
      />
      {kind === 'material' && (
        <label>
          Роль материала{' '}
          <select
            value={role}
            onChange={(event) => setRole(event.target.value as MaterialRole)}
          >
            <option value="background">Фон</option>
            <option value="banner">Баннер</option>
            <option value="midroll">Мидролл</option>
            <option value="audio">Звук</option>
            <option value="other">Другое</option>
          </select>
        </label>
      )}
      <ul className="workspace-grid">
        {files.map(({ file, progress, state, workId: uploadWorkId }) => (
          <li
            className="workspace-card"
            key={`${file.name}-${file.lastModified}-${file.size}`}
          >
            {file.name} · {Math.ceil(file.size / 1024)} КБ{' '}
            <progress value={progress} max={100} /> <span>{state}</span>
            {uploadWorkId && (
              <a href={`/works/${encodeURIComponent(uploadWorkId)}`}>
                Открыть работу
              </a>
            )}
          </li>
        ))}
      </ul>
      {error && <p role="alert">{error}</p>}
      <div className="workspace-actions">
        <button
          type="button"
          disabled={busy || files.length === 0}
          onClick={() => void upload()}
        >
          {busy ? 'Загрузка…' : 'Загрузить'}
        </button>
      </div>
    </dialog>
  );
}

export function MediaPage({ api, csrfToken, id, tab }: MediaPageProps) {
  const kind: CatalogKind = tab === 'materials' ? 'material' : 'source';
  const [items, setItems] = useState<MediaCatalogEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [tag, setTag] = useState('');
  const [stage, setStage] = useState('');
  const [role, setRole] = useState<MaterialRole | ''>('');
  const [sort, setSort] = useState<'recent' | 'oldest'>('recent');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [detail, setDetail] = useState<MediaCatalogEntry | null>(null);
  const [windowUrl, setWindowUrl] = useState<string>();
  const [detailBusy, setDetailBusy] = useState(false);
  const [chromaKeyMessage, setChromaKeyMessage] = useState('');
  const [workspaceRuns, setWorkspaceRuns] = useState<WorkspaceRunSummary[]>([]);
  const [detailRuns, setDetailRuns] = useState<WorkspaceRunSummary[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  useEffect(() => {
    if (id) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void listMediaCatalog(
      { kind, q: searchQuery, tag, role: role || undefined, sort },
      controller.signal,
    )
      .then(setItems)
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorText(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [kind, searchQuery, refresh, role, sort, tag]);
  useEffect(() => {
    if (!id) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setDetail(null);
    setError(null);
    void getMediaCatalogEntry(id, controller.signal)
      .then(setDetail)
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorText(reason));
      });
    return () => controller.abort();
  }, [id, refresh]);
  useEffect(() => {
    const controller = new AbortController();
    setRunsLoading(true);
    setRunsError(null);
    void listWorkspaceRuns(controller.signal)
      .then(setWorkspaceRuns)
      .catch((reason) => {
        if (!controller.signal.aborted) setRunsError(errorText(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setRunsLoading(false);
      });
    return () => controller.abort();
  }, [id, refresh]);
  useEffect(() => {
    if (!id) {
      setDetailRuns([]);
      return;
    }
    const controller = new AbortController();
    setRunsLoading(true);
    setRunsError(null);
    void listWorkspaceRuns(controller.signal, id)
      .then(setDetailRuns)
      .catch((reason) => {
        if (!controller.signal.aborted) setRunsError(errorText(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setRunsLoading(false);
      });
    return () => controller.abort();
  }, [id, refresh]);
  const selectedIds = useMemo(() => [...selected], [selected]);
  const toggleSelected = (artifactId: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(artifactId)) next.delete(artifactId);
      else next.add(artifactId);
      return next;
    });
  };
  if (id && !detail) {
    return (
      <>
        <WorkspaceHeading title="Карточка медиа" />
        <WorkspaceFeedback
          loading={!error}
          error={error ?? undefined}
          retry={() => setRefresh((value) => value + 1)}
        />
      </>
    );
  }
  if (id && detail) {
    async function detectChromaKey() {
      if (detailBusy || !detail) return;
      setDetailBusy(true);
      setError(null);
      setChromaKeyMessage('');
      try {
        const entry = await detectMediaChromaKey(detail.artifact.id, csrfToken);
        setDetail(entry);
        if (!entry.chromaKeyColor)
          setChromaKeyMessage('Цвет не определён. Его можно задать в пресете.');
      } catch (reason) {
        setError(errorText(reason));
      } finally {
        setDetailBusy(false);
      }
    }

    async function remove() {
      if (
        !detail ||
        detailBusy ||
        !window.confirm(`Удалить файл «${detail.link.filename}» из медиатеки?`)
      )
        return;
      setDetailBusy(true);
      setError(null);
      try {
        await api.json(
          `/media/${encodeURIComponent(detail.artifact.id)}`,
          'DELETE',
          undefined,
          csrfToken,
        );
        window.location.assign(
          kind === 'material' ? '/media/materials' : '/media',
        );
      } catch (reason) {
        setError(errorText(reason));
        setDetailBusy(false);
      }
    }

    async function viewWindow() {
      if (!detail || detailBusy) return;
      setDetailBusy(true);
      setError(null);
      try {
        const window = await api.createSourceWindow(
          detail.link.workId,
          {
            sourceArtifactId: detail.artifact.id,
            startMs: 0,
            endMs: Math.min(10_000, detail.durationMs ?? 10_000),
          },
          csrfToken,
        );
        setWindowUrl(window.contentUrl);
      } catch (reason) {
        setError(errorText(reason));
      } finally {
        setDetailBusy(false);
      }
    }

    return (
      <div className="workspace-panel">
        <WorkspaceHeading title={detail.link.filename}>
          {!detail.removalPending && detail.catalogKind === 'source' && (
            <a
              className="workspace-button workspace-primary"
              href={`/queue/new?sourceArtifactId=${encodeURIComponent(detail.artifact.id)}`}
            >
              Применить пресет
            </a>
          )}
          <button
            type="button"
            disabled={detailBusy}
            onClick={() => void remove()}
          >
            {detail.removalPending ? 'Повторить удаление' : 'Удалить файл'}
          </button>
        </WorkspaceHeading>
        {error && (
          <p className="workspace-error" role="alert">
            {error}
          </p>
        )}
        <div className="workspace-split workspace-media-detail">
          {windowUrl ? (
            <video
              className="workspace-source-window"
              src={windowUrl}
              preload="metadata"
              controls
              playsInline
            >
              <track kind="captions" />
            </video>
          ) : (
            <Thumbnail entry={detail} />
          )}
          <div>
            <p>{formatDuration(detail.durationMs)}</p>
            <p>
              {detail.width && detail.height
                ? `${detail.width} × ${detail.height}`
                : 'Размеры не указаны'}
            </p>
            <p>{workspaceDate(detail.link.createdAt)}</p>
            {!detail.removalPending &&
              (detail.materialRole === 'banner' ||
                detail.materialRole === 'midroll') && (
                <div className="workspace-actions">
                  {detail.chromaKeyColor && (
                    <span>
                      Хромакей{' '}
                      <code>{detail.chromaKeyColor.toUpperCase()}</code>
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={detailBusy}
                    onClick={() => void detectChromaKey()}
                  >
                    Определить цвет
                  </button>
                  {chromaKeyMessage && (
                    <span role="status">{chromaKeyMessage}</span>
                  )}
                </div>
              )}
            <p>
              {detail.tags.map((value) => (
                <span className="workspace-tag" key={value}>
                  {value}
                </span>
              ))}
            </p>
            {detail.artifact.mediaType?.startsWith('video/') &&
              !detail.removalPending && (
                <div className="workspace-actions">
                  <button
                    type="button"
                    disabled={detailBusy}
                    onClick={() => void viewWindow()}
                  >
                    Посмотреть отрывок
                  </button>
                  <a
                    href={api.artifactContentUrl(detail.artifact.id)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Открыть оригинал
                  </a>
                </div>
              )}
          </div>
        </div>
        {detail.catalogKind === 'source' && (
          <section className="workspace-panel workspace-source-history">
            <h2>История разметок</h2>
            {runsLoading ? (
              <p role="status">Загрузка истории…</p>
            ) : runsError ? (
              <p role="alert">{runsError}</p>
            ) : detailRuns.length === 0 ? (
              <p>Для этого исходника запусков пока нет.</p>
            ) : (
              <ul className="workspace-grid">
                {detailRuns.map((run) => (
                  <li className="workspace-card" key={run.id}>
                    <a href={`/queue/${encodeURIComponent(run.id)}`}>
                      {run.presetName}
                    </a>
                    <p>{runStatusLabel(run.status)}</p>
                    <p>{new Date(run.createdAt).toLocaleString('ru-RU')}</p>
                    {run.sceneCount !== null && <p>Сцен: {run.sceneCount}</p>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    );
  }
  const visible = stage
    ? items.filter((entry) => mediaStatus(entry, workspaceRuns) === stage)
    : items;
  return (
    <div className="workspace-panel">
      <WorkspaceHeading title="Медиатека">
        <button
          type="button"
          className="workspace-primary"
          onClick={() => setUploadOpen(true)}
        >
          Загрузить
        </button>
      </WorkspaceHeading>
      <nav className="workspace-tabs" aria-label="Тип медиа">
        <a
          className="workspace-button"
          aria-current={kind === 'source' ? 'page' : undefined}
          href="/media"
        >
          Исходники
        </a>
        <a
          className="workspace-button"
          aria-current={kind === 'material' ? 'page' : undefined}
          href="/media/materials"
        >
          Материалы
        </a>
      </nav>
      <div className="workspace-actions">
        <label>
          Поиск{' '}
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Название"
          />
        </label>
        <label>
          Тег{' '}
          <input
            value={tag}
            onChange={(event) => setTag(event.target.value)}
            placeholder="Любой тег"
          />
        </label>
        {kind === 'material' && (
          <label>
            Роль{' '}
            <select
              value={role}
              onChange={(event) =>
                setRole(event.target.value as MaterialRole | '')
              }
            >
              <option value="">Все</option>
              <option value="background">Фоны</option>
              <option value="banner">Баннеры</option>
              <option value="midroll">Мидроллы</option>
              <option value="audio">Звук</option>
              <option value="other">Другое</option>
            </select>
          </label>
        )}
        {kind === 'source' && (
          <label>
            Этап
            <select
              value={stage}
              onChange={(event) => setStage(event.target.value)}
            >
              <option value="">Все</option>
              {[
                'Загружен',
                'Распознавание',
                'Отбор сцен',
                'Размечен',
                'Рендер',
                'Готов',
                'Ошибка разметки',
              ].map((label) => (
                <option key={label}>{label}</option>
              ))}
            </select>
          </label>
        )}
        <label>
          Сортировка{' '}
          <select
            value={sort}
            onChange={(event) =>
              setSort(event.target.value as 'recent' | 'oldest')
            }
          >
            <option value="recent">Сначала новые</option>
            <option value="oldest">Сначала старые</option>
          </select>
        </label>
      </div>
      {error && (
        <section role="alert" className="workspace-card">
          <p>{error}</p>
          <button
            type="button"
            onClick={() => setRefresh((value) => value + 1)}
          >
            Повторить
          </button>
        </section>
      )}
      {loading ? (
        <div
          className="workspace-grid"
          role="status"
          aria-label="Загрузка медиатеки"
        >
          {[0, 1, 2, 3].map((value) => (
            <div className="workspace-card" key={value} aria-hidden="true">
              Загрузка…
            </div>
          ))}
        </div>
      ) : visible.length === 0 ? (
        <section className="workspace-card">
          <p>Пока нет файлов, подходящих под фильтр.</p>
          <button type="button" onClick={() => setUploadOpen(true)}>
            Загрузить файл
          </button>
        </section>
      ) : (
        <div
          className={
            kind === 'material'
              ? 'workspace-material-list workspace-material-library'
              : 'workspace-grid'
          }
          aria-busy={loading}
        >
          {visible.map((entry) => (
            <article className="workspace-card" key={entry.artifact.id}>
              {kind === 'source' && !entry.removalPending && (
                <label className="workspace-media-select">
                  <input
                    type="checkbox"
                    checked={selected.has(entry.artifact.id)}
                    onChange={() => toggleSelected(entry.artifact.id)}
                  />{' '}
                  Выбрать
                </label>
              )}
              <a
                href={`/media${entry.catalogKind === 'material' ? '/materials' : ''}/${encodeURIComponent(entry.artifact.id)}`}
                className="workspace-media-card-link"
              >
                <Thumbnail entry={entry} />
                <h2>{entry.link.filename}</h2>
              </a>
              <span className="workspace-status">
                <WorkspaceIcon
                  name={entry.removalPending ? 'warning' : 'media'}
                />
                {entry.removalPending
                  ? 'Удаление не завершилось'
                  : entry.catalogKind === 'material'
                    ? materialLabels[entry.materialRole ?? 'other']
                    : mediaStatus(entry, workspaceRuns)}
              </span>
              {entry.tags.length > 0 && (
                <div>
                  {entry.tags.slice(0, 3).map((tag) => (
                    <span className="workspace-tag" key={tag}>
                      {tag}
                    </span>
                  ))}
                </div>
              )}
              <div className="workspace-actions">
                {entry.catalogKind === 'source' && !entry.removalPending ? (
                  <>
                    <a
                      href={`/queue/new?workId=${encodeURIComponent(entry.link.workId)}&sourceArtifactId=${encodeURIComponent(entry.artifact.id)}`}
                    >
                      Применить пресет
                    </a>
                    <a
                      href={`/queue?workId=${encodeURIComponent(entry.link.workId)}&sourceArtifactId=${encodeURIComponent(entry.artifact.id)}`}
                    >
                      Открыть сцены
                    </a>
                  </>
                ) : (
                  <span>{formatDuration(entry.durationMs)}</span>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
      {!loading && !error && visible.length > 0 && (
        <p className="workspace-muted" role="status">
          Найдено файлов: {visible.length}
        </p>
      )}
      {kind === 'source' && selectedIds.length > 0 && (
        <aside
          className="workspace-actions workspace-sticky-actions"
          aria-live="polite"
        >
          <span>Выбрано исходников: {selectedIds.length}</span>
          <a
            className="workspace-button workspace-primary"
            href={`/queue/new?${selectedIds.map((id) => `sourceArtifactId=${encodeURIComponent(id)}`).join('&')}`}
          >
            Применить пресет
          </a>
        </aside>
      )}
      {uploadOpen && (
        <UploadDialog
          api={api}
          csrfToken={csrfToken}
          workId={id}
          kind={kind}
          onClose={() => setUploadOpen(false)}
          onUploaded={() => {
            setUploadOpen(false);
            setRefresh((value) => value + 1);
          }}
        />
      )}
    </div>
  );
}

export function MaterialPicker({
  api,
  csrfToken,
  workId,
  value,
  onChange,
  materialRole,
  onUpload,
}: MaterialPickerProps) {
  const inputId = useId();
  const [items, setItems] = useState<MediaCatalogEntry[]>([]);
  const [query, setQuery] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  const refresh = () => setRefreshVersion((value) => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError(null);
    void listMediaCatalog(
      { kind: 'material', role: materialRole, q: searchQuery },
      controller.signal,
    )
      .then(setItems)
      .catch((reason) => {
        if (!controller.signal.aborted) setError(errorText(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [materialRole, refreshVersion, searchQuery]);
  const uploadOne = async (file?: File) => {
    if (!file) return;
    setError(null);
    setUploadProgress(0);
    const uploadRole: UploadRole = file.type.startsWith('audio/')
      ? 'audio'
      : file.type.startsWith('image/')
        ? 'image'
        : 'video';
    try {
      if (onUpload) {
        const entry = await onUpload(file, uploadRole);
        if (entry) onChange(entry);
      } else {
        const draft = readUploadDrafts().find(
          (item) =>
            item.filename === file.name &&
            item.sizeBytes === file.size &&
            item.lastModified === file.lastModified &&
            item.catalogKind === 'material',
        );
        const destinationWorkId =
          workId ??
          draft?.workId ??
          (await api.createWork(`Материал: ${file.name}`, csrfToken)).id;
        saveUploadDraft({
          workId: destinationWorkId,
          filename: file.name,
          sizeBytes: file.size,
          lastModified: file.lastModified,
          role: uploadRole,
          catalogKind: 'material',
          materialRole: materialRole ?? 'other',
          ...(draft?.session ? { session: draft.session } : {}),
        });
        const entry = await uploadCatalogMedia(
          api,
          destinationWorkId,
          file,
          'material',
          materialRole ?? 'other',
          csrfToken,
          setUploadProgress,
          {
            ...(draft?.session ? { session: draft.session } : {}),
            onSession: (session) =>
              saveUploadDraft({
                workId: destinationWorkId,
                filename: file.name,
                sizeBytes: file.size,
                lastModified: file.lastModified,
                role: uploadRole,
                catalogKind: 'material',
                materialRole: materialRole ?? 'other',
                session,
              }),
          },
        );
        removeUploadDraft(
          destinationWorkId,
          file.name,
          file.size,
          file.lastModified,
        );
        onChange(entry);
      }
      refresh();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setUploadProgress(null);
    }
  };
  return (
    <section
      className="workspace-panel workspace-material-picker"
      aria-label="Выбор материала"
    >
      <div className="workspace-actions">
        <label>
          Поиск материала{' '}
          <input
            type="search"
            value={query}
            aria-label="Поиск материала"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="workspace-button" htmlFor={inputId}>
          Загрузить материал
          <input
            id={inputId}
            type="file"
            className="visually-hidden"
            aria-label="Файл материала для загрузки"
            onChange={(event) => {
              void uploadOne(event.currentTarget.files?.[0]);
              event.currentTarget.value = '';
            }}
          />
        </label>
      </div>
      {uploadProgress !== null && (
        <label>
          Загрузка материала{' '}
          <progress value={uploadProgress} max={100}>
            {uploadProgress}%
          </progress>
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      {busy ? (
        <p role="status">Загрузка материалов…</p>
      ) : (
        <div className="workspace-material-list">
          {items
            .filter(({ removalPending }) => !removalPending)
            .map((entry) => (
              <button
                type="button"
                className="workspace-card workspace-material-option"
                key={entry.artifact.id}
                aria-pressed={value === entry.artifact.id}
                onClick={() =>
                  onChange(value === entry.artifact.id ? null : entry)
                }
              >
                <Thumbnail entry={entry} />
                <span
                  className="workspace-material-name"
                  title={entry.link.filename}
                >
                  {entry.link.filename}
                </span>
                {entry.chromaKeyColor && (
                  <small title="Автоцвет хромакея">
                    {entry.chromaKeyColor.toUpperCase()}
                  </small>
                )}
              </button>
            ))}
        </div>
      )}
      {value &&
        !searchQuery &&
        !items.some((entry) => entry.artifact.id === value) && (
          <p>Выбранный материал больше не доступен в каталоге.</p>
        )}
    </section>
  );
}

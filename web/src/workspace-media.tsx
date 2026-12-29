import { useEffect, useMemo, useRef, useState } from 'react';
import type { ClipFlowApi, UploadRole } from './api.js';
import {
  type CatalogKind,
  getMediaCatalogEntry,
  listMediaCatalog,
  loadMediaThumbnail,
  type MaterialRole,
  type MediaCatalogEntry,
  uploadCatalogMedia,
} from './workspace-media-api.js';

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
  onUpload?: (file: File, role: UploadRole) => Promise<void>;
}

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

function mediaStatus(entry: MediaCatalogEntry): string {
  const state = entry.link.metadata.pipelineStatus;
  if (typeof state === 'string') {
    if (state === 'running' || state === 'queued') return 'Идёт разметка';
    if (state === 'completed' || state === 'succeeded') return 'Размечен';
    if (state === 'failed') return 'Ошибка разметки';
  }
  return 'Загружен';
}

function Thumbnail({
  api,
  entry,
  csrfToken,
}: {
  api: ClipFlowApi;
  entry: MediaCatalogEntry;
  csrfToken: string;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    let active = true;
    let objectUrl: string | null = null;
    const observer = new IntersectionObserver(
      (records) => {
        if (!records.some((record) => record.isIntersecting)) return;
        observer.disconnect();
        void loadMediaThumbnail(api, entry, csrfToken)
          .then((value) => {
            objectUrl = value;
            if (active) setUrl(value);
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
      observer.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, csrfToken, entry]);
  return (
    <div ref={element} className="workspace-media-thumb">
      {url ? (
        <img src={url} alt="" loading="lazy" />
      ) : (
        <span aria-hidden="true">
          {failed ? 'Миниатюра недоступна' : 'Загрузка миниатюры'}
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
    Array<{ file: File; progress: number; state: string }>
  >([]);
  const [role, setRole] = useState<MaterialRole>('background');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const addFiles = (selected: FileList | null) => {
    if (!selected) return;
    setFiles((current) => [
      ...current,
      ...Array.from(selected).map((file) => ({
        file,
        progress: 0,
        state: 'Ожидает загрузки',
      })),
    ]);
  };
  const upload = async () => {
    if (!files.length) return;
    if (!workId) {
      setError('Для загрузки выберите работу, к которой будет привязан файл.');
      return;
    }
    setBusy(true);
    setError(null);
    for (let index = 0; index < files.length; index += 1) {
      const current = files[index];
      if (current.state === 'Загружен') continue;
      setFiles((items) =>
        items.map((item, at) =>
          at === index ? { ...item, state: 'Загрузка' } : item,
        ),
      );
      try {
        await uploadCatalogMedia(
          api,
          workId,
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
        );
        setFiles((items) =>
          items.map((item, at) =>
            at === index ? { ...item, progress: 100, state: 'Загружен' } : item,
          ),
        );
      } catch (reason) {
        setFiles((items) =>
          items.map((item, at) =>
            at === index ? { ...item, state: 'Ошибка' } : item,
          ),
        );
        setError(`${current.file.name}: ${errorText(reason)}`);
      }
    }
    setBusy(false);
    onUploaded();
  };
  return (
    <div
      className="workspace-panel"
      role="dialog"
      aria-modal="true"
      aria-labelledby="media-upload-title"
    >
      <div className="workspace-actions">
        <h2 id="media-upload-title">Загрузка файлов</h2>
        <button type="button" onClick={onClose}>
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
        onChange={(event) => addFiles(event.currentTarget.files)}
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
        {files.map(({ file, progress, state }) => (
          <li
            className="workspace-card"
            key={`${file.name}-${file.lastModified}-${file.size}`}
          >
            {file.name} · {Math.ceil(file.size / 1024)} КБ{' '}
            <progress value={progress} max={100} /> <span>{state}</span>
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
    </div>
  );
}

export function MediaPage({ api, csrfToken, id, tab }: MediaPageProps) {
  const [kind, setKind] = useState<CatalogKind>(
    tab === 'materials' ? 'material' : 'source',
  );
  const [items, setItems] = useState<MediaCatalogEntry[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [tag, setTag] = useState('');
  const [role, setRole] = useState<MaterialRole | ''>('');
  const [sort, setSort] = useState<'recent' | 'oldest'>('recent');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [detail, setDetail] = useState<MediaCatalogEntry | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    setKind(tab === 'materials' ? 'material' : 'source');
  }, [tab]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void listMediaCatalog(
      { kind, q: query, tag, role: role || undefined, sort },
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
  }, [kind, query, refresh, role, sort, tag]);
  useEffect(() => {
    if (!id) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    void getMediaCatalogEntry(id, controller.signal)
      .then(setDetail)
      .catch((reason) => setError(errorText(reason)));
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
  if (id && detail) {
    return (
      <main className="workspace-panel">
        <nav aria-label="Хлебные крошки">
          <a href="/media">Медиатека</a> / {detail.link.filename}
        </nav>
        <div className="workspace-actions">
          <h1>{detail.link.filename}</h1>
          <a
            href={`/queue/new?workId=${encodeURIComponent(detail.link.workId)}&sourceArtifactId=${encodeURIComponent(detail.artifact.id)}`}
          >
            Применить пресет
          </a>
        </div>
        <div className="workspace-card workspace-media-detail">
          <div>
            <p>{formatDuration(detail.durationMs)}</p>
            <p>
              {detail.width && detail.height
                ? `${detail.width} × ${detail.height}`
                : 'Размеры не указаны'}
            </p>
            <p>
              {detail.link.role} · {detail.link.createdAt}
            </p>
            <p>
              {detail.tags.map((value) => (
                <span className="workspace-tag" key={value}>
                  {value}
                </span>
              ))}
            </p>
            {detail.artifact.mediaType?.startsWith('video/') && (
              <a
                href={api.artifactContentUrl(detail.artifact.id)}
                target="_blank"
                rel="noreferrer"
              >
                Открыть видео
              </a>
            )}
          </div>
        </div>
        <section className="workspace-panel">
          <h2>История разметок</h2>
          <p>История запусков появится после подключения каталога разметок.</p>
        </section>
      </main>
    );
  }
  return (
    <main className="workspace-panel">
      <div className="workspace-actions">
        <h1>Медиатека</h1>
        <button type="button" onClick={() => setUploadOpen(true)}>
          Загрузить
        </button>
      </div>
      <div role="tablist" aria-label="Тип медиа" className="workspace-actions">
        <button
          type="button"
          role="tab"
          aria-selected={kind === 'source'}
          onClick={() => {
            setKind('source');
            setSelected(new Set());
          }}
        >
          Исходники
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={kind === 'material'}
          onClick={() => {
            setKind('material');
            setSelected(new Set());
          }}
        >
          Материалы
        </button>
      </div>
      <div className="workspace-actions">
        <label>
          Поиск{' '}
          <input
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
      ) : items.length === 0 ? (
        <section className="workspace-card">
          <p>Пока нет файлов, подходящих под фильтр.</p>
          <button type="button" onClick={() => setUploadOpen(true)}>
            Загрузить файл
          </button>
        </section>
      ) : (
        <div className="workspace-grid">
          {items.map((entry) => (
            <article className="workspace-card" key={entry.artifact.id}>
              <label className="workspace-media-select">
                <input
                  type="checkbox"
                  checked={selected.has(entry.artifact.id)}
                  onChange={() => toggleSelected(entry.artifact.id)}
                />{' '}
                Выбрать
              </label>
              <a
                href={`/media/${encodeURIComponent(entry.artifact.id)}`}
                className="workspace-media-card-link"
              >
                <Thumbnail api={api} entry={entry} csrfToken={csrfToken} />
                <h2>{entry.link.filename}</h2>
              </a>
              <p>
                {entry.catalogKind === 'material'
                  ? (entry.materialRole ?? 'Материал')
                  : mediaStatus(entry)}
              </p>
              <div className="workspace-actions">
                {entry.catalogKind === 'source' ? (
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
      {selectedIds.length > 0 && (
        <aside className="workspace-panel" aria-live="polite">
          Выбрано исходников: {selectedIds.length}
          <a
            href={`/queue/new?workId=${encodeURIComponent(items.find((entry) => selected.has(entry.artifact.id))?.link.workId ?? '')}&sourceArtifactId=${encodeURIComponent(selectedIds[0])}`}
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
    </main>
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
  const [items, setItems] = useState<MediaCatalogEntry[]>([]);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const refresh = () => {
    setBusy(true);
    void listMediaCatalog({ kind: 'material', role: materialRole, q: query })
      .then(setItems)
      .catch((reason) => setError(errorText(reason)))
      .finally(() => setBusy(false));
  };
  useEffect(refresh, [query, materialRole]);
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
      if (workId) {
        const entry = await uploadCatalogMedia(
          api,
          workId,
          file,
          'material',
          materialRole ?? 'other',
          csrfToken,
          setUploadProgress,
        );
        onChange(entry);
      } else if (onUpload) {
        await onUpload(file, uploadRole);
      } else {
        throw new Error('Для загрузки материала нужна работа назначения.');
      }
      refresh();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setUploadProgress(null);
    }
  };
  return (
    <section className="workspace-panel" aria-label="Выбор материала">
      <div className="workspace-actions">
        <label>
          Поиск материала{' '}
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        {workId || onUpload ? (
          <label className="workspace-button">
            Загрузить материал
            <input
              type="file"
              hidden
              onChange={(event) =>
                void uploadOne(event.currentTarget.files?.[0])
              }
            />
          </label>
        ) : (
          <a href="/media/materials">Загрузить материал через медиатеку</a>
        )}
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
        <p>Загрузка материалов…</p>
      ) : (
        <div className="workspace-grid">
          {items.map((entry) => (
            <button
              type="button"
              className="workspace-card"
              key={entry.artifact.id}
              aria-pressed={value === entry.artifact.id}
              onClick={() =>
                onChange(value === entry.artifact.id ? null : entry)
              }
            >
              <Thumbnail api={api} entry={entry} csrfToken={csrfToken} />
              <span>
                {entry.materialRole ?? 'Материал'} · {entry.link.filename}
              </span>
              {value === entry.artifact.id && <strong>Выбрано</strong>}
            </button>
          ))}
        </div>
      )}
      {value && !items.some((entry) => entry.artifact.id === value) && (
        <p>Выбранный материал больше не доступен в каталоге.</p>
      )}
    </section>
  );
}

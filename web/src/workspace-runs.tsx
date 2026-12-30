import { type FormEvent, useEffect, useRef, useState } from 'react';
import { DEFAULT_WORKSPACE_SETTINGS } from '../../src/modules/catalog/workspace-preset-settings.js';
import type { ClipFlowApi } from './api.js';
import {
  listMediaCatalog,
  type MediaCatalogEntry,
} from './workspace-media-api.js';
import {
  listWorkspacePresets,
  recipeLabels,
  type WorkspacePresetDraft,
} from './workspace-preset-api.js';
import {
  WorkspaceStyleFields,
  workspacePresetName,
} from './workspace-presets.js';
import {
  createWorkspaceRun,
  getWorkspaceRun,
  listWorkspaceRuns,
  previewWorkspaceScene,
  renderWorkspaceScenes,
  retryWorkspaceOperation,
  saveWorkspaceScenes,
  type WorkspaceRunDetail,
  type WorkspaceRunOverrides,
  type WorkspaceRunScene,
  type WorkspaceRunStatus,
} from './workspace-runs-api.js';
import {
  useWorkspaceData,
  WorkspaceFeedback,
  WorkspaceHeading,
  WorkspaceIcon,
  workspaceDate,
  workspaceError,
  workspaceTime,
} from './workspace-ui.js';

const statusLabels: Record<WorkspaceRunStatus, string> = {
  recognizing: 'Распознавание',
  selecting: 'Отбор сцен',
  ready: 'Требует решения',
  rendering: 'Рендер',
  completed: 'Готово',
  failed: 'Ошибка',
  stopped: 'Остановлен',
};
const sceneLabels: Record<WorkspaceRunScene['status'], string> = {
  selected: 'Размечена',
  queued: 'В очереди',
  rendering: 'Рендер',
  completed: 'Готово',
  failed: 'Ошибка',
  stopped: 'Остановлена',
};
const filters = [
  { label: 'Все', values: [] },
  { label: 'В работе', values: ['recognizing', 'selecting', 'rendering'] },
  { label: 'Требуют действия', values: ['ready', 'stopped'] },
  { label: 'Готовы', values: ['completed'] },
  { label: 'С ошибкой', values: ['failed'] },
] as const;

function RunStatus({ status }: { status: WorkspaceRunStatus }) {
  return (
    <span className="workspace-status">
      <WorkspaceIcon
        name={
          status === 'failed'
            ? 'warning'
            : status === 'completed'
              ? 'done'
              : 'wait'
        }
      />
      {statusLabels[status] ?? status}
    </span>
  );
}

const runUrl = (id: string) => `/queue/${encodeURIComponent(id)}`;

function QueueList({ api }: { api: ClipFlowApi }) {
  const sourceArtifactId = new URLSearchParams(location.search).get(
    'sourceArtifactId',
  );
  const resource = useWorkspaceData(
    (signal) => listWorkspaceRuns(api, signal, sourceArtifactId),
    4000,
  );
  const [filter, setFilter] = useState(0);
  const matches: readonly string[] = filters[filter].values;
  const runs = (resource.data?.items ?? []).filter(
    (run) =>
      (!sourceArtifactId || run.sourceArtifactId === sourceArtifactId) &&
      (!matches.length || matches.includes(run.status)),
  );
  return (
    <>
      <WorkspaceHeading title="Очередь">
        <a className="workspace-button workspace-primary" href="/queue/new">
          Новый запуск
        </a>
      </WorkspaceHeading>
      <fieldset className="workspace-tabs" aria-label="Состояние запуска">
        {filters.map(({ label }, index) => (
          <button
            key={label}
            type="button"
            aria-pressed={filter === index}
            onClick={() => setFilter(index)}
          >
            {label}
          </button>
        ))}
      </fieldset>
      {resource.loading || resource.error || !runs.length ? (
        <WorkspaceFeedback
          {...resource}
          retry={resource.refresh}
          empty={
            resource.data?.items.length
              ? 'Нет запусков по этому фильтру.'
              : 'Выберите в медиатеке исходник для первого запуска.'
          }
        >
          <a href="/media">В медиатеку</a>
        </WorkspaceFeedback>
      ) : (
        <div className="workspace-stack">
          {runs.map((run) => (
            <article
              key={run.id}
              className="workspace-panel workspace-queue-row"
            >
              <div>
                <h2>
                  <a href={runUrl(run.id)}>{run.sourceTitle ?? run.title}</a>
                </h2>
                <p className="workspace-muted">
                  {run.presetName} · v{run.presetVersion}
                </p>
              </div>
              <RunStatus status={run.status} />
              <time dateTime={run.createdAt}>
                {workspaceDate(run.createdAt)}
              </time>
              {Boolean(run.sceneCount) && (
                <span className="workspace-time">
                  {run.completedSceneCount} / {run.sceneCount}
                </span>
              )}
              <a className="workspace-button" href={runUrl(run.id)}>
                {run.status === 'ready'
                  ? 'Открыть сцены'
                  : run.status === 'failed'
                    ? 'Открыть ошибку'
                    : 'Открыть запуск'}
              </a>
            </article>
          ))}
        </div>
      )}
    </>
  );
}

type StyleGroup = 'Композиция' | 'Субтитры' | 'Реклама';

function NewRun({ api, csrfToken }: { api: ClipFlowApi; csrfToken: string }) {
  const query = new URLSearchParams(window.location.search);
  const sourceCatalog = useWorkspaceData((signal) =>
    listMediaCatalog({ kind: 'source' }, signal),
  );
  const presetCatalog = useWorkspaceData((signal) =>
    listWorkspacePresets(api, signal),
  );
  const [sourceId, setSourceId] = useState(query.get('sourceArtifactId') ?? '');
  const [batchIds, setBatchIds] = useState(() => {
    const ids = [...new Set(query.getAll('sourceArtifactId'))];
    return ids.length > 1 ? ids : [];
  });
  const [launched, setLaunched] = useState<Record<string, string>>({});
  const [presetIndex, setPresetIndex] = useState('');
  const [draft, setDraft] = useState<WorkspacePresetDraft>();
  const [style, setStyle] = useState<StyleGroup>('Композиция');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sources = (sourceCatalog.data ?? []).filter(({ artifact }) =>
    batchIds.length ? batchIds.includes(artifact.id) : artifact.id === sourceId,
  );
  const remaining = sources.filter(({ artifact }) => !launched[artifact.id]);
  const presets = presetCatalog.data?.presets ?? [];
  const preset = presetIndex === '' ? undefined : presets[Number(presetIndex)];
  const settings = draft?.workspace ?? DEFAULT_WORKSPACE_SETTINGS;
  const mode =
    draft?.processingPresetId === 'funny-direct-v1' ? 'whole' : 'episode';

  function selectPreset(index: string) {
    setPresetIndex(index);
    const item = index !== '' ? presets[Number(index)] : undefined;
    setDraft(
      item
        ? {
            ...item.snapshot.preset,
            workspace: item.snapshot.preset.workspace ?? {
              ...DEFAULT_WORKSPACE_SETTINGS,
              title: workspacePresetName(item),
            },
          }
        : undefined,
    );
  }

  async function launch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!remaining.length || !preset || !draft || busy) return;
    setBusy(true);
    setError('');
    const failures: string[] = [];
    let lastId: string | undefined;
    for (const source of remaining) {
      try {
        const response = await createWorkspaceRun(api, csrfToken, {
          sourceWorkId: source.link.workId,
          sourceArtifactId: source.artifact.id,
          presetWorkId: preset.workId,
          presetId: preset.snapshot.id,
          presetVersion: preset.snapshot.version,
          settings,
          layers: draft.layers,
          captions: draft.captions,
        });
        lastId = response.run.id;
        setLaunched((items) => ({
          ...items,
          [source.artifact.id]: response.run.id,
        }));
      } catch (reason) {
        failures.push(`${source.link.filename} — ${workspaceError(reason)}`);
      }
    }
    if (failures.length) {
      setError(failures.join(' · '));
      setBusy(false);
    } else {
      window.location.assign(
        sources.length === 1 && lastId ? runUrl(lastId) : '/queue',
      );
    }
  }

  return (
    <>
      <WorkspaceHeading title="Новый запуск" />
      <form
        onSubmit={(event) => void launch(event)}
        className="workspace-panel workspace-run-form"
      >
        <fieldset disabled={busy}>
          {batchIds.length ? (
            <div>
              <h2>Исходники для запуска</h2>
              <ul>
                {sources.map((entry) => (
                  <li key={entry.artifact.id}>
                    {launched[entry.artifact.id] ? (
                      <a href={runUrl(launched[entry.artifact.id])}>
                        {entry.link.filename}
                      </a>
                    ) : (
                      entry.link.filename
                    )}
                  </li>
                ))}
              </ul>
              {!Object.keys(launched).length && (
                <button type="button" onClick={() => setBatchIds([])}>
                  Выбрать один исходник
                </button>
              )}
            </div>
          ) : (
            <label>
              Исходник
              <select
                required
                value={sourceId}
                onChange={(event) => setSourceId(event.target.value)}
              >
                <option value="">Выберите исходник</option>
                {sourceCatalog.data?.map((entry) => (
                  <option key={entry.artifact.id} value={entry.artifact.id}>
                    {entry.link.filename}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Версия пресета
            <select
              required
              value={presetIndex}
              onChange={(event) => selectPreset(event.target.value)}
            >
              <option value="">Выберите пресет</option>
              {presets.map((item, index) => (
                <option
                  key={`${item.workId}:${item.snapshot.id}:${item.snapshot.version}`}
                  value={index}
                >
                  {workspacePresetName(item)} · v{item.snapshot.version}
                </option>
              ))}
            </select>
          </label>
          {presetCatalog.data && !presets.length && (
            <p>
              <a href="/presets/new">Создать пресет</a>
            </p>
          )}
          {draft && (
            <>
              <p className="workspace-muted">
                {recipeLabels[draft.processingPresetId]}
              </p>
              {mode === 'episode' && (
                <>
                  <div className="workspace-field-grid">
                    <label>
                      Число сцен
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={settings.sceneCount}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            workspace: {
                              ...settings,
                              sceneCount: event.target.valueAsNumber,
                            },
                          })
                        }
                      />
                    </label>
                    <label>
                      Минимум, с
                      <input
                        type="number"
                        min={5}
                        max={175}
                        value={settings.minDurationMs / 1000}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            workspace: {
                              ...settings,
                              minDurationMs: event.target.valueAsNumber * 1000,
                            },
                          })
                        }
                      />
                    </label>
                    <label>
                      Максимум, с
                      <input
                        type="number"
                        min={10}
                        max={180}
                        value={settings.maxDurationMs / 1000}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            workspace: {
                              ...settings,
                              maxDurationMs: event.target.valueAsNumber * 1000,
                            },
                          })
                        }
                      />
                    </label>
                  </div>
                  <label>
                    <input
                      type="checkbox"
                      checked={settings.autoRender}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          workspace: {
                            ...settings,
                            autoRender: event.target.checked,
                          },
                        })
                      }
                    />
                    Сразу отправить на рендер
                  </label>
                </>
              )}
              <details>
                <summary>Настройки этого запуска</summary>
                <StyleTabs value={style} change={setStyle} />
                <WorkspaceStyleFields
                  api={api}
                  csrfToken={csrfToken}
                  draft={draft}
                  change={setDraft}
                  group={style}
                />
              </details>
            </>
          )}
          {(error || sourceCatalog.error || presetCatalog.error) && (
            <p role="alert" className="workspace-error">
              {error || sourceCatalog.error || presetCatalog.error}
            </p>
          )}
          <button
            type="submit"
            className="workspace-primary"
            disabled={!remaining.length || !preset || busy}
          >
            {busy
              ? 'Запускаем…'
              : mode === 'whole'
                ? 'Применить пресет'
                : 'Запустить разметку'}
          </button>
        </fieldset>
      </form>
    </>
  );
}

function StyleTabs({
  value,
  change,
}: {
  value: StyleGroup;
  change: (value: StyleGroup) => void;
}) {
  return (
    <div className="workspace-controls">
      {(['Композиция', 'Субтитры', 'Реклама'] as const).map((group) => (
        <button
          type="button"
          key={group}
          aria-pressed={value === group}
          onClick={() => change(group)}
        >
          {group}
        </button>
      ))}
    </div>
  );
}

type ScenePatch = Partial<
  Pick<WorkspaceRunScene, 'selected' | 'startMs' | 'endMs' | 'overrides'>
>;

function SceneThumbnail({
  api,
  csrfToken,
  source,
  startMs,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  source: MediaCatalogEntry;
  startMs: number;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<{ url: string; time: number }>();
  const url = data?.time === startMs ? data.url : undefined;
  useEffect(() => {
    const node = root.current;
    if (!node || !Number.isSafeInteger(startMs) || startMs < 0) return;
    const controller = new AbortController();
    const observer = new IntersectionObserver(
      (records) => {
        if (!records.some(({ isIntersecting }) => isIntersecting)) return;
        observer.disconnect();
        void api
          .createPreviewThumbnails(
            source.link.workId,
            {
              sourceArtifactId: source.artifact.id,
              positionsMs: [startMs],
            },
            csrfToken,
            controller.signal,
          )
          .then(([entry]) => {
            if (entry && !controller.signal.aborted)
              setData({ url: entry.contentUrl, time: startMs });
          })
          .catch(() => undefined);
      },
      { rootMargin: '80px' },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [api, csrfToken, source.artifact.id, source.link.workId, startMs]);
  return (
    <div className="workspace-poster" ref={root}>
      {url ? (
        <img alt="" loading="lazy" src={url} />
      ) : (
        <WorkspaceIcon name="play" />
      )}
    </div>
  );
}

function operationError(code: string) {
  const labels: Record<string, string> = {
    'CATALOG_INVALID_INPUT: workspace.insertAtMs':
      'Точка мидролла должна находиться внутри сцены.',
    DISK_SPACE_INSUFFICIENT:
      'Не хватает места для обработки. Освободите диск и повторите операцию.',
    EPISODE_PROVIDER_PAYMENT_REQUIRED:
      'Провайдер приостановил отбор из-за оплаты.',
    EPISODE_PROVIDER_RATE_LIMITED:
      'Лимит запросов к провайдеру отбора. Повторите позже.',
    EPISODE_PROVIDER_ACCESS_DENIED:
      'Провайдер отклонил доступ к модели отбора.',
    EPISODE_PROVIDER_CONNECTION_FAILED: 'Нет связи с провайдером отбора.',
    EPISODE_MODEL_UNAVAILABLE: 'Модель отбора недоступна.',
    WORKSPACE_RECOGNITION_EMPTY: 'Речь для разметки не найдена.',
  };
  return labels[code] ?? code;
}

function ScenePlayer({
  api,
  csrfToken,
  source,
  scene,
  preview,
  previewBusy,
  onPreview,
  onChange,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  source?: MediaCatalogEntry;
  scene: WorkspaceRunScene;
  preview?: string;
  previewBusy: boolean;
  onPreview: () => void;
  onChange: (change: ScenePatch) => void;
}) {
  const [raw, setRaw] = useState<{
    url: string;
    startMs: number;
    endMs: number;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selectedRaw =
    raw?.startMs === scene.startMs && raw.endMs === scene.endMs
      ? raw.url
      : undefined;
  async function showSource() {
    if (!source) return;
    setBusy(true);
    setError('');
    try {
      const response = await api.createSourceWindow(
        source.link.workId,
        {
          sourceArtifactId: source.artifact.id,
          startMs: scene.startMs,
          endMs: Math.min(scene.endMs, scene.startMs + 10_000),
        },
        csrfToken,
      );
      setRaw({
        url: response.contentUrl,
        startMs: scene.startMs,
        endMs: scene.endMs,
      });
    } catch (reason) {
      setError(workspaceError(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="workspace-panel workspace-scene-player">
      <h2>{scene.title ?? `Сцена ${scene.ordinal}`}</h2>
      {preview || selectedRaw ? (
        <video
          className="workspace-source-window"
          controls
          playsInline
          preload="metadata"
          src={preview ?? selectedRaw}
        >
          <track kind="captions" />
        </video>
      ) : (
        <div className="workspace-poster">
          {source?.thumbnailUrl && (
            <img alt="" loading="lazy" src={source.thumbnailUrl} />
          )}
        </div>
      )}
      <div className="workspace-field-grid">
        <label>
          Начало, с
          <input
            type="number"
            min={0}
            step={0.001}
            value={Number.isFinite(scene.startMs) ? scene.startMs / 1000 : ''}
            onChange={(event) =>
              onChange({
                startMs: Math.round(event.target.valueAsNumber * 1000),
              })
            }
          />
        </label>
        <label>
          Конец, с
          <input
            type="number"
            min={0.001}
            step={0.001}
            value={Number.isFinite(scene.endMs) ? scene.endMs / 1000 : ''}
            onChange={(event) =>
              onChange({ endMs: Math.round(event.target.valueAsNumber * 1000) })
            }
          />
        </label>
      </div>
      <p className="workspace-muted">
        Длительность {workspaceTime(scene.endMs - scene.startMs)}
      </p>
      {scene.selectionReason && <p>{scene.selectionReason}</p>}
      <div className="workspace-actions">
        <button
          type="button"
          disabled={!source || busy || scene.endMs <= scene.startMs}
          onClick={() => void showSource()}
        >
          {busy ? 'Загрузка…' : 'Посмотреть отрывок'}
        </button>
        <button type="button" disabled={previewBusy} onClick={onPreview}>
          {previewBusy ? 'Готовим…' : 'Предпросмотр оформления'}
        </button>
      </div>
      {error && (
        <p className="workspace-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function RunDetail({
  api,
  csrfToken,
  data,
  refresh,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  data: WorkspaceRunDetail;
  refresh: () => void;
}) {
  const { run } = data;
  const sourceCatalog = useWorkspaceData((signal) =>
    listMediaCatalog({ kind: 'source' }, signal),
  );
  const source = sourceCatalog.data?.find(
    (entry) => entry.artifact.id === run.sourceArtifactId,
  );
  const initialSceneId =
    new URLSearchParams(window.location.search).get('scene') ?? '';
  const [activeId, setActiveId] = useState(initialSceneId);
  const [patches, setPatches] = useState<Record<string, ScenePatch>>({});
  const [batch, setBatch] = useState<WorkspaceRunOverrides>();
  const [scope, setScope] = useState<'batch' | 'scene'>('batch');
  const [group, setGroup] = useState<StyleGroup>('Композиция');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [preview, setPreview] = useState<{ id: string; url: string }>();
  const scenes = data.scenes.map((scene) => ({
    ...scene,
    ...patches[scene.id],
  }));
  const active = scenes.find(({ id }) => id === activeId) ?? scenes[0];
  const selected = scenes.filter(({ selected }) => selected);
  const baseDraft = data.presetSnapshot.preset;
  const baseSettings = baseDraft?.workspace ?? {
    ...DEFAULT_WORKSPACE_SETTINGS,
    title: run.title || run.presetId,
  };
  const batchDraft = baseDraft && {
    ...baseDraft,
    workspace: {
      ...baseSettings,
      ...data.settings.workspace,
      ...batch?.settings,
    },
    layers: batch?.layers ?? data.settings.layers ?? baseDraft.layers,
    captions: batch?.captions ?? data.settings.captions ?? baseDraft.captions,
  };
  const sceneDraft = batchDraft && {
    ...batchDraft,
    workspace: { ...batchDraft.workspace, ...active?.overrides?.settings },
    layers: active?.overrides?.layers ?? batchDraft.layers,
    captions: active?.overrides?.captions ?? batchDraft.captions,
  };
  const dirty = Boolean(Object.keys(patches).length || batch);

  useEffect(() => {
    if (!dirty || busy || previewBusy) return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty, busy, previewBusy]);

  function patch(id: string, changes: ScenePatch) {
    setPreview(undefined);
    setPatches((current) => ({
      ...current,
      [id]: { ...current[id], ...changes },
    }));
  }

  function setDraft(draft: WorkspacePresetDraft) {
    const changes = {
      settings: draft.workspace,
      layers: draft.layers,
      captions: draft.captions,
    };
    setPreview(undefined);
    if (scope === 'batch') setBatch(changes);
    else if (active) patch(active.id, { overrides: changes });
  }

  async function persist() {
    if (!dirty) return;
    for (const scene of scenes) {
      if (
        !Number.isSafeInteger(scene.startMs) ||
        !Number.isSafeInteger(scene.endMs) ||
        scene.startMs < 0 ||
        scene.endMs <= scene.startMs ||
        (source?.durationMs != null && scene.endMs > source.durationMs)
      )
        throw new Error(
          `Проверьте таймкоды сцены «${scene.title ?? scene.ordinal}».`,
        );
    }
    await saveWorkspaceScenes(
      api,
      csrfToken,
      run.id,
      Object.entries(patches).map(([id, changes]) => ({ id, ...changes })),
      batch,
    );
    setPatches({});
    setBatch(undefined);
    refresh();
  }

  async function action(runAction: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await runAction();
      refresh();
    } catch (reason) {
      setError(workspaceError(reason));
    } finally {
      setBusy(false);
    }
  }

  async function showPreview() {
    if (!active) return;
    setPreviewBusy(true);
    setError('');
    try {
      await persist();
      const url = await previewWorkspaceScene(
        api,
        csrfToken,
        run.id,
        active.id,
      );
      setPreview({ id: active.id, url });
    } catch (reason) {
      setError(workspaceError(reason));
    } finally {
      setPreviewBusy(false);
    }
  }

  const canRender = selected.some(({ status }) =>
    ['selected', 'failed', 'stopped'].includes(status),
  );

  return (
    <>
      <WorkspaceHeading
        title={run.sourceTitle ?? source?.link.filename ?? run.title}
      >
        {run.completedSceneCount > 0 && (
          <a
            className="workspace-button"
            href={`/review?runId=${encodeURIComponent(run.id)}`}
          >
            Клипы запуска
          </a>
        )}
        <RunStatus status={run.status} />
      </WorkspaceHeading>
      <p className="workspace-muted">
        {baseDraft && recipeLabels[baseDraft.processingPresetId]} ·{' '}
        {baseSettings.title} · v{run.presetVersion}
        {' · '}
        {workspaceDate(run.createdAt)} · {scenes.length} сцен
      </p>
      {data.errorCode && (
        <p className="workspace-error" role="alert">
          {operationError(data.errorCode)}
        </p>
      )}
      {active && sceneDraft && batchDraft ? (
        <>
          <div className="workspace-scene-layout">
            <section className="workspace-stack" aria-label="Сцены">
              {scenes.map((scene) => (
                <article className="workspace-card" key={scene.id}>
                  {source && (
                    <SceneThumbnail
                      api={api}
                      csrfToken={csrfToken}
                      source={source}
                      startMs={scene.startMs}
                    />
                  )}
                  <button
                    type="button"
                    aria-pressed={active.id === scene.id}
                    onClick={() => setActiveId(scene.id)}
                  >
                    {scene.title ?? `Сцена ${scene.ordinal}`}
                  </button>
                  <label>
                    <input
                      type="checkbox"
                      checked={scene.selected}
                      onChange={(event) =>
                        patch(scene.id, { selected: event.target.checked })
                      }
                    />
                    Включить в рендер
                  </label>
                  <span className="workspace-time">
                    {workspaceTime(scene.startMs)} —{' '}
                    {workspaceTime(scene.endMs)}
                  </span>
                  <span className="workspace-status">
                    {sceneLabels[scene.status] ?? scene.status}
                  </span>
                  {scene.errorCode && (
                    <p className="workspace-error">
                      {operationError(scene.errorCode)}
                    </p>
                  )}
                  {scene.versionId && (
                    <a href={`/review/${encodeURIComponent(scene.versionId)}`}>
                      Открыть проверку
                    </a>
                  )}
                  {scene.status === 'failed' &&
                    data.operations.find(
                      ({ sceneId }) => sceneId === scene.id,
                    ) && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          const operation = data.operations.find(
                            ({ sceneId }) => sceneId === scene.id,
                          );
                          if (operation)
                            void action(async () => {
                              await retryWorkspaceOperation(
                                api,
                                csrfToken,
                                run.id,
                                operation.operationId,
                              );
                            });
                        }}
                      >
                        Повторить
                      </button>
                    )}
                </article>
              ))}
            </section>
            <ScenePlayer
              key={active.id}
              api={api}
              csrfToken={csrfToken}
              source={source}
              scene={active}
              onChange={(value) => patch(active.id, value)}
              preview={preview?.id === active.id ? preview.url : undefined}
              previewBusy={previewBusy}
              onPreview={() => void showPreview()}
            />
            <section className="workspace-panel">
              <h2>Оформление</h2>
              <div className="workspace-tabs">
                <button
                  type="button"
                  aria-pressed={scope === 'batch'}
                  onClick={() => setScope('batch')}
                >
                  Для выбранных сцен
                </button>
                <button
                  type="button"
                  aria-pressed={scope === 'scene'}
                  onClick={() => setScope('scene')}
                >
                  Эта сцена
                </button>
              </div>
              <StyleTabs value={group} change={setGroup} />
              <WorkspaceStyleFields
                api={api}
                csrfToken={csrfToken}
                draft={scope === 'batch' ? batchDraft : sceneDraft}
                change={setDraft}
                group={group}
              />
              {scope === 'scene' && active.overrides && (
                <button
                  type="button"
                  onClick={() => patch(active.id, { overrides: {} })}
                >
                  Вернуть настройки партии
                </button>
              )}
            </section>
          </div>
          <div className="workspace-actions workspace-sticky-actions">
            <span role="status">
              Выбрано {selected.length} из {scenes.length}
            </span>
            {dirty && (
              <button
                type="button"
                disabled={busy || previewBusy}
                onClick={() => void action(persist)}
              >
                Сохранить разметку
              </button>
            )}
            <button
              type="button"
              className="workspace-primary"
              disabled={busy || previewBusy || !canRender}
              onClick={() =>
                void action(async () => {
                  await persist();
                  await renderWorkspaceScenes(
                    api,
                    csrfToken,
                    run.id,
                    selected.map(({ id }) => id),
                  );
                })
              }
            >
              Отправить на рендер
            </button>
          </div>
        </>
      ) : (
        <WorkspaceFeedback
          empty={
            run.status === 'selecting'
              ? 'Сохраняем результаты отбора…'
              : run.status === 'recognizing'
                ? 'Распознаём речь…'
                : 'Сцен пока нет. Проверьте состояние запуска или откройте ручную разметку.'
          }
        >
          <a href={`/workbench?workId=${encodeURIComponent(run.sourceWorkId)}`}>
            Ручная разметка
          </a>
        </WorkspaceFeedback>
      )}
      {data.operations
        .filter(({ sceneId }) => !sceneId)
        .map((operation) => (
          <p key={operation.operationId} className="workspace-actions">
            {operation.kind === 'recognition'
              ? 'Распознавание'
              : operation.kind === 'selection'
                ? 'Отбор сцен'
                : operation.kind}
            {' · '}
            {operation.errorCode ?? operation.status}
            {operation.status === 'failed' && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void action(async () => {
                    await retryWorkspaceOperation(
                      api,
                      csrfToken,
                      run.id,
                      operation.operationId,
                    );
                  })
                }
              >
                Повторить
              </button>
            )}
          </p>
        ))}
      {error && (
        <p role="alert" className="workspace-error">
          {error}
        </p>
      )}
    </>
  );
}

function RunPage({
  api,
  csrfToken,
  id,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  id: string;
}) {
  const resource = useWorkspaceData(
    (signal) => getWorkspaceRun(api, id, signal),
    3500,
  );
  return resource.loading || !resource.data ? (
    <WorkspaceFeedback {...resource} retry={resource.refresh} />
  ) : (
    <>
      {resource.error && (
        <WorkspaceFeedback error={resource.error} retry={resource.refresh} />
      )}
      <RunDetail
        api={api}
        csrfToken={csrfToken}
        data={resource.data}
        refresh={resource.refresh}
      />
    </>
  );
}

export function QueuePage({
  api,
  csrfToken,
  id,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  id?: string;
}) {
  return id === 'new' ? (
    <NewRun api={api} csrfToken={csrfToken} />
  ) : id ? (
    <RunPage api={api} csrfToken={csrfToken} id={id} />
  ) : (
    <QueueList api={api} />
  );
}

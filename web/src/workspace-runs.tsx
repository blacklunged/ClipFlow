import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  EPISODE_SELECTION_MODELS,
  type EpisodeSelectionModel,
  isEpisodeSelectionModel,
  MAX_EPISODE_SELECTION_CRITERIA_LENGTH,
} from '../../src/contracts/episode-selection.js';
import { DEFAULT_WORKSPACE_SETTINGS } from '../../src/modules/catalog/workspace-preset-settings.js';
import type { ClipFlowApi } from './api.js';
import { listMediaCatalog } from './workspace-media-api.js';
import {
  listWorkspacePresets,
  presetKey,
  recipeLabels,
  type WorkspacePresetDraft,
} from './workspace-preset-api.js';
import {
  WorkspaceStyleFields,
  workspacePresetName,
} from './workspace-presets.js';
import {
  cancelWorkspaceRender,
  createWorkspaceRun,
  getWorkspaceRun,
  listWorkspaceRuns,
  previewWorkspaceScene,
  renderWorkspaceScenes,
  reselectWorkspaceScenes,
  retryWorkspaceOperation,
  saveWorkspaceScenes,
  stopWorkspaceRun,
  type WorkspaceRunDetail,
  type WorkspaceRunScene,
  type WorkspaceRunStatus,
  type WorkspaceRunSummary,
  type WorkspaceSceneOverrides,
} from './workspace-runs-api.js';
import {
  captionTooWideMessage,
  insertCaptionBoundaryMessage,
  insertCaptionGapMessage,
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

function RunTiming({
  progress,
}: {
  progress: NonNullable<WorkspaceRunSummary['progress']>;
}) {
  const [offsetMs, setOffsetMs] = useState(0);
  useEffect(() => {
    const received = performance.now();
    setOffsetMs(0);
    const timer = setInterval(
      () => setOffsetMs(performance.now() - received),
      1000,
    );
    return () => clearInterval(timer);
  }, [progress]);
  const remaining =
    progress.remainingMs === null ? 0 : progress.remainingMs - offsetMs;
  return (
    <span className="workspace-muted">
      Прошло {workspaceTime(progress.elapsedMs + offsetMs)} · До конца этапа{' '}
      {remaining > 0
        ? `≈ ${workspaceTime(Math.ceil(remaining / 1000) * 1000)}`
        : 'оценка уточняется'}
    </span>
  );
}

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
                {run.progress && <RunTiming progress={run.progress} />}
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

type StyleGroup = 'Композиция' | 'Субтитры' | 'Реклама' | 'Звук и экспорт';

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
  const [selectionModel, setSelectionModel] =
    useState<EpisodeSelectionModel>('kimi');
  const [selectionCriteria, setSelectionCriteria] = useState('');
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
          ...(mode === 'episode'
            ? {
                selectionOptions: {
                  model: selectionModel,
                  criteria: selectionCriteria.trim(),
                },
              }
            : {}),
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
                  <label>
                    Модель отбора сцен
                    <select
                      value={selectionModel}
                      onChange={(event) => {
                        const value = event.target.value;
                        if (isEpisodeSelectionModel(value))
                          setSelectionModel(value);
                      }}
                    >
                      {Object.entries(EPISODE_SELECTION_MODELS).map(
                        ([id, name]) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ),
                      )}
                    </select>
                  </label>
                  <label>
                    Что искать в выпуске
                    <textarea
                      rows={4}
                      maxLength={MAX_EPISODE_SELECTION_CRITERIA_LENGTH}
                      placeholder="Например: ищи неловкие диалоги и неожиданные ответы. Пропускай длинные объяснения и ссоры без развязки."
                      value={selectionCriteria}
                      onChange={(event) =>
                        setSelectionCriteria(event.target.value)
                      }
                    />
                  </label>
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
      {(['Композиция', 'Субтитры', 'Реклама', 'Звук и экспорт'] as const).map(
        (group) => (
          <button
            type="button"
            key={group}
            aria-pressed={value === group}
            onClick={() => change(group)}
          >
            {group}
          </button>
        ),
      )}
    </div>
  );
}

type ScenePatch = Partial<Pick<WorkspaceRunScene, 'startMs' | 'endMs'>>;

interface SceneStyleEdit {
  before: WorkspacePresetDraft;
  after: WorkspacePresetDraft;
  replace: boolean;
}

function editableScene({ status }: WorkspaceRunScene) {
  return status !== 'rendering' && status !== 'queued';
}

function sceneStyleDraft(
  base: WorkspacePresetDraft,
  overrides?: WorkspaceSceneOverrides,
): WorkspacePresetDraft {
  return {
    ...base,
    workspace: {
      ...(base.workspace ?? DEFAULT_WORKSPACE_SETTINGS),
      ...overrides?.settings,
    },
    layers: overrides?.layers ?? base.layers,
    captions: overrides?.captions ?? base.captions,
    audioMix:
      overrides?.audioMix === undefined ? base.audioMix : overrides.audioMix,
    renderProfile: overrides?.renderProfile ?? base.renderProfile,
  };
}

function styleOverrides(draft: WorkspacePresetDraft): WorkspaceSceneOverrides {
  return {
    settings: draft.workspace ?? DEFAULT_WORKSPACE_SETTINGS,
    layers: draft.layers,
    captions: draft.captions,
    audioMix: draft.audioMix,
    renderProfile: draft.renderProfile,
  };
}

function mergeStyleChange<T>(before: T, after: T, current: T): T {
  if (JSON.stringify(before) === JSON.stringify(after)) return current;
  const isFields = (value: unknown): value is Record<string, unknown> =>
    Boolean(value && typeof value === 'object' && !Array.isArray(value));
  if (!isFields(before) || !isFields(after) || !isFields(current)) return after;
  return Object.fromEntries(
    [
      ...new Set([
        ...Object.keys(current),
        ...Object.keys(before),
        ...Object.keys(after),
      ]),
    ]
      .map((key) => [
        key,
        mergeStyleChange(before[key], after[key], current[key]),
      ])
      .filter(([, value]) => value !== undefined),
  ) as T;
}

function applySceneStyleEdit(
  edit: SceneStyleEdit,
  target: WorkspacePresetDraft,
): WorkspacePresetDraft {
  if (edit.replace) return edit.after;
  const { before, after } = edit;
  const updatedRoles = new Set(
    [...before.layers, ...after.layers]
      .map(({ role }) => role)
      .filter(
        (role) =>
          JSON.stringify(before.layers.find((layer) => layer.role === role)) !==
          JSON.stringify(after.layers.find((layer) => layer.role === role)),
      ),
  );
  return {
    ...target,
    workspace: mergeStyleChange(
      before.workspace,
      after.workspace,
      target.workspace,
    ),
    layers: [
      ...target.layers.filter(({ role }) => !updatedRoles.has(role)),
      ...after.layers.filter(({ role }) => updatedRoles.has(role)),
    ],
    captions: mergeStyleChange(
      before.captions,
      after.captions,
      target.captions,
    ),
    audioMix: mergeStyleChange(
      before.audioMix,
      after.audioMix,
      target.audioMix,
    ),
    renderProfile: mergeStyleChange(
      before.renderProfile,
      after.renderProfile,
      target.renderProfile,
    ),
  };
}

function operationError(code: string) {
  const labels: Record<string, string> = {
    RENDER_CANCELLED: 'Рендер отменён.',
    CAPTION_INSERT_BOUNDARY: insertCaptionBoundaryMessage,
    INSERT_CAPTION_GAP_NOT_FOUND: insertCaptionGapMessage,
    CAPTION_TOO_WIDE: captionTooWideMessage,
    RENDER_PLAYBACK_FILTER_UNAVAILABLE:
      'В установленной версии FFmpeg нет фильтра скорости или высоты голоса.',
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
    EPISODE_PROVIDER_INVALID_RESULT:
      'Модель вернула ответ в неподдерживаемом формате. Повторите отбор сцен.',
    EPISODE_MODEL_UNAVAILABLE: 'Модель отбора недоступна.',
    WORKSPACE_RECOGNITION_EMPTY: 'Речь для разметки не найдена.',
  };
  return labels[code] ?? code;
}

function ScenePlayer({
  api,
  csrfToken,
  runId,
  sourceArtifactId,
  scene,
  overrides,
  onChange,
  onSave,
  onClose,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  runId: string;
  sourceArtifactId: string;
  scene: WorkspaceRunScene;
  overrides?: WorkspaceRunScene['overrides'];
  onChange: (change: ScenePatch) => void;
  onSave?: () => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const [preview, setPreview] = useState<{
    url: string;
    range: string;
    untimedCaptionCues?: boolean;
  }>();
  const [showStyled, setShowStyled] = useState(false);
  const [outputDuration, setOutputDuration] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const range = `${scene.startMs}:${scene.endMs}`;
  const valid =
    Number.isSafeInteger(scene.startMs) &&
    Number.isSafeInteger(scene.endMs) &&
    scene.startMs >= 0 &&
    scene.endMs > scene.startMs;

  useEffect(() => {
    const node = dialog.current;
    const trigger = document.activeElement;
    if (node && !node.open) node.showModal();
    closeButton.current?.focus();
    return () => {
      request.current?.abort();
      if (node?.open) node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected)
        trigger.focus();
    };
  }, []);

  async function buildPreview() {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const result = await previewWorkspaceScene(
        api,
        csrfToken,
        runId,
        scene.id,
        {
          startMs: scene.startMs,
          endMs: scene.endMs,
          overrides,
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setOutputDuration(undefined);
        setPreview({ ...result, range });
        setShowStyled(true);
      }
    } catch (reason) {
      if (!controller.signal.aborted)
        setError(operationError(workspaceError(reason)));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return (
    <dialog
      className="workspace-scene-dialog"
      ref={dialog}
      aria-label={scene.title ?? `Сцена ${scene.ordinal}`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="workspace-scene-dialog-heading">
        <h2>{scene.title ?? `Сцена ${scene.ordinal}`}</h2>
        <button ref={closeButton} type="button" onClick={onClose}>
          Закрыть
        </button>
      </div>
      <p className="workspace-muted">
        {workspaceTime(scene.startMs)} — {workspaceTime(scene.endMs)}
      </p>
      {valid &&
        (showStyled && preview?.range === range ? (
          <video
            className="workspace-source-window"
            src={preview.url}
            onLoadedMetadata={(event) => {
              const duration = event.currentTarget.duration;
              if (Number.isFinite(duration)) setOutputDuration(duration * 1000);
            }}
            controls
            playsInline
            preload="metadata"
          >
            <track kind="captions" />
          </video>
        ) : (
          <SceneSourceVideo
            key={range}
            url={api.artifactContentUrl(sourceArtifactId)}
            startMs={scene.startMs}
            endMs={scene.endMs}
          />
        ))}
      {showStyled &&
        preview?.range === range &&
        outputDuration !== undefined && (
          <p className="workspace-muted">
            Длительность с оформлением · {workspaceTime(outputDuration)}
          </p>
        )}
      <div className="workspace-actions">
        {preview?.range === range && (
          <button
            type="button"
            onClick={() => setShowStyled((shown) => !shown)}
          >
            {showStyled ? 'Посмотреть исходник' : 'Посмотреть с оформлением'}
          </button>
        )}
        <button
          type="button"
          disabled={!valid || busy}
          onClick={() => void buildPreview()}
        >
          {busy ? 'Собираем предпросмотр…' : 'Собрать предпросмотр оформления'}
        </button>
      </div>
      <div className="workspace-field-grid">
        <label>
          Начало, с
          <input
            type="number"
            min={0}
            step={0.001}
            value={Number.isFinite(scene.startMs) ? scene.startMs / 1000 : ''}
            disabled={busy || !onSave}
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
            disabled={busy || !onSave}
            onChange={(event) =>
              onChange({ endMs: Math.round(event.target.valueAsNumber * 1000) })
            }
          />
        </label>
      </div>
      {onSave && (
        <button
          type="button"
          disabled={!valid || busy}
          onClick={() => {
            setError('');
            void onSave().catch((reason) => setError(workspaceError(reason)));
          }}
        >
          Сохранить границы
        </button>
      )}
      {showStyled && preview?.range === range && preview.untimedCaptionCues && (
        <p className="workspace-muted">
          Для части реплик нет меток времени слов. Эти реплики показаны целиком.
        </p>
      )}
      {error && (
        <p className="workspace-error" role="alert">
          {error}
        </p>
      )}
      {scene.selectionReason && <p>{scene.selectionReason}</p>}
    </dialog>
  );
}

function SceneSourceVideo({
  url,
  startMs,
  endMs,
}: {
  url: string;
  startMs: number;
  endMs: number;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const start = startMs / 1000;
  const end = endMs / 1000;
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const stopAtEnd = (element: HTMLVideoElement) => {
    if (element.currentTime >= end) {
      element.pause();
      if (element.currentTime > end) element.currentTime = end;
    }
  };

  return (
    <div>
      <video
        ref={video}
        className="workspace-source-window"
        playsInline
        preload="metadata"
        src={`${url}#t=${start},${end}`}
        onLoadedMetadata={({ currentTarget }) => {
          currentTarget.currentTime = start;
          setReady(true);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onError={() => setFailed(true)}
        onTimeUpdate={({ currentTarget }) => {
          stopAtEnd(currentTarget);
          setPosition(
            Math.max(
              0,
              Math.min(end - start, currentTarget.currentTime - start),
            ),
          );
        }}
      >
        <track kind="captions" />
      </video>
      <div className="workspace-scene-playback">
        <button
          type="button"
          disabled={!ready || failed}
          onClick={() => {
            const element = video.current;
            if (!element) return;
            if (!element.paused) element.pause();
            else {
              if (element.currentTime < start || element.currentTime >= end)
                element.currentTime = start;
              void element.play().catch(() => setFailed(true));
            }
          }}
        >
          {playing ? 'Пауза' : 'Воспроизвести'}
        </button>
        <input
          aria-label="Позиция в отрывке"
          type="range"
          min={0}
          max={end - start}
          step={0.01}
          value={position}
          disabled={!ready || failed}
          onChange={(event) => {
            const next = event.target.valueAsNumber;
            if (video.current) video.current.currentTime = start + next;
            setPosition(next);
          }}
        />
        <span className="workspace-time">
          {workspaceTime(position * 1000)} / {workspaceTime(endMs - startMs)}
        </span>
      </div>
      {failed && (
        <p role="alert">
          Браузер не открыл исходник. Можно собрать предпросмотр оформления.
        </p>
      )}
    </div>
  );
}

function ReselectionDialog({
  api,
  csrfToken,
  data,
  onClose,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  data: WorkspaceRunDetail;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [model, setModel] = useState<EpisodeSelectionModel>(
    data.selectionOptions?.model ?? 'kimi',
  );
  const [criteria, setCriteria] = useState(
    data.selectionOptions?.criteria ?? '',
  );
  const [sceneCount, setSceneCount] = useState(
    data.settings.workspace.sceneCount,
  );
  const [minSeconds, setMinSeconds] = useState(
    data.settings.workspace.minDurationMs / 1000,
  );
  const [maxSeconds, setMaxSeconds] = useState(
    data.settings.workspace.maxDurationMs / 1000,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const node = dialog.current;
    const trigger = document.activeElement;
    node?.showModal();
    return () => {
      if (node?.open) node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected)
        trigger.focus();
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (maxSeconds < minSeconds + 5) {
      setError(
        'Максимальная длительность должна быть хотя бы на 5 секунд больше минимальной.',
      );
      return;
    }
    setBusy(true);
    setError('');
    try {
      const next = await reselectWorkspaceScenes(api, csrfToken, data.run.id, {
        sceneCount,
        minDurationMs: minSeconds * 1000,
        maxDurationMs: maxSeconds * 1000,
        selectionOptions: { model, criteria: criteria.trim() },
      });
      location.assign(runUrl(next.run.id));
    } catch (reason) {
      setError(workspaceError(reason));
      setBusy(false);
    }
  }

  const durationFields = [
    {
      label: 'Минимум, с',
      value: minSeconds,
      change: setMinSeconds,
      min: 5,
      max: 175,
    },
    {
      label: 'Максимум, с',
      value: maxSeconds,
      change: setMaxSeconds,
      min: 10,
      max: 180,
    },
  ];
  return (
    <dialog
      ref={dialog}
      aria-label="Новый отбор сцен"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="workspace-scene-dialog-heading">
        <h2>Новый отбор сцен</h2>
        <button type="button" disabled={busy} onClick={onClose}>
          Закрыть
        </button>
      </div>
      <p className="workspace-muted">
        Из сохранённой расшифровки будет создан отдельный запуск.
      </p>
      <form
        className="workspace-stack"
        onSubmit={(event) => void submit(event)}
      >
        <label>
          Модель отбора сцен
          <select
            value={model}
            disabled={busy}
            onChange={(event) => {
              if (isEpisodeSelectionModel(event.target.value))
                setModel(event.target.value);
            }}
          >
            {Object.entries(EPISODE_SELECTION_MODELS).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Что искать в выпуске
          <textarea
            rows={4}
            maxLength={MAX_EPISODE_SELECTION_CRITERIA_LENGTH}
            disabled={busy}
            value={criteria}
            onChange={(event) => setCriteria(event.target.value)}
          />
        </label>
        <div className="workspace-field-grid">
          <label>
            Число сцен
            <input
              type="number"
              min={1}
              max={10}
              required
              disabled={busy}
              value={Number.isFinite(sceneCount) ? sceneCount : ''}
              onChange={(event) => setSceneCount(event.target.valueAsNumber)}
            />
          </label>
          {durationFields.map(({ label, value, change, min, max }) => (
            <label key={label}>
              {label}
              <input
                type="number"
                min={min}
                max={max}
                required
                disabled={busy}
                value={Number.isFinite(value) ? value : ''}
                onChange={(event) => change(event.target.valueAsNumber)}
              />
            </label>
          ))}
        </div>
        {error && (
          <p className="workspace-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="workspace-primary" disabled={busy}>
          {busy ? 'Запускаем отбор…' : 'Запустить отбор'}
        </button>
      </form>
    </dialog>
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
  const presets = useWorkspaceData((signal) =>
    listWorkspacePresets(api, signal),
  );
  const [selectedIds, setSelectedIds] = useState(() => {
    const scene = new URLSearchParams(location.search).get('scene');
    return new Set(scene ? [scene] : []);
  });
  const [modalId, setModalId] = useState<string>();
  const [reselectionOpen, setReselectionOpen] = useState(false);
  const [ranges, setRanges] = useState<Record<string, ScenePatch>>({});
  const [edit, setEdit] = useState<SceneStyleEdit>();
  const [presetIndex, setPresetIndex] = useState('');
  const [group, setGroup] = useState<StyleGroup>('Композиция');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const scenes = data.scenes.map((scene) => ({
    ...scene,
    ...ranges[scene.id],
  }));
  const selected = scenes.filter(
    (scene) => selectedIds.has(scene.id) && editableScene(scene),
  );
  const base = data.presetSnapshot.preset;
  const baseDraft = {
    ...base,
    workspace: data.settings.workspace,
    layers: data.settings.layers,
    captions: data.settings.captions,
  };
  const draftFor = (scene: WorkspaceRunScene) =>
    sceneStyleDraft(baseDraft, scene.overrides);
  const reference = selected[0] ? draftFor(selected[0]) : baseDraft;
  const draft = edit ? applySceneStyleEdit(edit, reference) : reference;
  const modalScene = scenes.find(({ id }) => id === modalId);
  const blocked =
    busy || run.status === 'recognizing' || run.status === 'selecting';
  const dirty = Boolean(edit || Object.keys(ranges).length);

  useEffect(() => {
    if (!dirty) return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  function changeStyle(next: WorkspacePresetDraft) {
    setEdit((current) =>
      current
        ? {
            ...current,
            after: current.replace
              ? next
              : applySceneStyleEdit(
                  { before: draft, after: next, replace: false },
                  current.after,
                ),
          }
        : { before: reference, after: next, replace: false },
    );
  }

  function changeRange(id: string, change: ScenePatch) {
    setRanges((current) => ({
      ...current,
      [id]: { ...current[id], ...change },
    }));
  }

  function clearRanges(ids: readonly string[]) {
    setRanges((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => !ids.includes(id)),
      ),
    );
  }

  async function saveRange(scene: WorkspaceRunScene) {
    if (!ranges[scene.id]) return;
    await saveWorkspaceScenes(api, csrfToken, run.id, [
      { id: scene.id, ...ranges[scene.id] },
    ]);
    clearRanges([scene.id]);
    refresh();
  }

  async function applySelected(render: boolean) {
    if (!selected.length || blocked) return;
    const ids = selected.map(({ id }) => id);
    const updates = selected
      .filter(
        (scene) => edit || ranges[scene.id] || (render && !scene.selected),
      )
      .map((scene) => ({
        id: scene.id,
        ...ranges[scene.id],
        ...(edit
          ? {
              overrides: styleOverrides(
                applySceneStyleEdit(edit, draftFor(scene)),
              ),
            }
          : {}),
        ...(render && !scene.selected ? { selected: true } : {}),
      }));
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (updates.length) {
        await saveWorkspaceScenes(api, csrfToken, run.id, updates);
        clearRanges(ids);
        setEdit(undefined);
        setPresetIndex('');
      }
      if (render) {
        const response = await renderWorkspaceScenes(
          api,
          csrfToken,
          run.id,
          ids,
        );
        const failed = response.items.filter(
          ({ status }) => status === 'failed',
        );
        if (failed.length)
          setError(
            failed
              .map(
                ({ sceneId, errorCode }) =>
                  `Сцена ${scenes.find(({ id }) => id === sceneId)?.ordinal} · ${operationError(errorCode ?? 'Ошибка рендера')}`,
              )
              .join(' · '),
          );
        const count = response.items.length - failed.length;
        if (count)
          setNotice(
            `Рендер · сцены ${selected
              .filter(({ id }) => !failed.some(({ sceneId }) => sceneId === id))
              .map(({ ordinal }) => ordinal)
              .join(', ')}`,
          );
      } else
        setNotice(
          `Оформление сохранено · сцены ${selected.map(({ ordinal }) => ordinal).join(', ')}`,
        );
      refresh();
    } catch (reason) {
      setError(workspaceError(reason));
      refresh();
    } finally {
      setBusy(false);
    }
  }

  async function retry(operationId: string) {
    setBusy(true);
    setError('');
    try {
      await retryWorkspaceOperation(api, csrfToken, run.id, operationId);
      refresh();
    } catch (reason) {
      setError(workspaceError(reason));
    } finally {
      setBusy(false);
    }
  }

  const editable = scenes.filter(editableScene);
  const presetRecords = presets.data?.presets ?? [];
  const modified = Boolean(edit || selected.some(({ id }) => ranges[id]));
  const canRender =
    selected.length > 0 &&
    !blocked &&
    run.status !== 'stopped' &&
    (modified || selected.some(({ status }) => status !== 'completed'));

  return (
    <div className="workspace-run-detail">
      <WorkspaceHeading title={run.sourceTitle || run.title}>
        {data.canReselect && (
          <button
            type="button"
            disabled={busy || dirty}
            title={dirty ? 'Сначала сохраните правки' : undefined}
            onClick={() => setReselectionOpen(true)}
          >
            Новый отбор сцен
          </button>
        )}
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
        {run.presetName} · {workspaceDate(run.createdAt)}
      </p>
      {run.progress && <RunTiming progress={run.progress} />}
      {data.selectionOptions && (
        <details className="workspace-panel">
          <summary>
            Отбор сцен ·{' '}
            {EPISODE_SELECTION_MODELS[data.selectionOptions.model ?? 'kimi']}
          </summary>
          {data.selectionOptions.criteria && (
            <p>{data.selectionOptions.criteria}</p>
          )}
        </details>
      )}
      {!scenes.length && data.errorCode && (
        <p className="workspace-error" role="alert">
          {operationError(data.errorCode)}
        </p>
      )}
      {scenes.length ? (
        <div className="workspace-scene-layout">
          <section className="workspace-stack" aria-label="Сцены">
            <div className="workspace-actions">
              <button
                type="button"
                disabled={
                  blocked ||
                  !editable.length ||
                  selected.length === editable.length
                }
                onClick={() =>
                  setSelectedIds(new Set(editable.map(({ id }) => id)))
                }
              >
                Выбрать все
              </button>
              <button
                type="button"
                disabled={busy || !selectedIds.size}
                onClick={() => setSelectedIds(new Set())}
              >
                Снять выбор
              </button>
              <span role="status">
                Выбрано {selected.length} из {scenes.length}
              </span>
            </div>
            {scenes.map((scene) => (
              <article
                className="workspace-card workspace-scene-card"
                key={scene.id}
                data-selected={
                  selectedIds.has(scene.id) && editableScene(scene)
                }
              >
                <img
                  className="workspace-scene-thumb"
                  alt=""
                  loading="lazy"
                  src={`/api/v1/media/${encodeURIComponent(run.sourceArtifactId)}/thumbnail?positionMs=${scene.startMs}`}
                />
                <div>
                  <label>
                    <input
                      type="checkbox"
                      disabled={blocked || !editableScene(scene)}
                      checked={
                        selectedIds.has(scene.id) && editableScene(scene)
                      }
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelectedIds((current) => {
                          const next = new Set(current);
                          if (checked) next.add(scene.id);
                          else next.delete(scene.id);
                          return next;
                        });
                      }}
                    />
                    <strong>
                      {scene.ordinal}. {scene.title ?? 'Сцена'}
                    </strong>
                  </label>
                  <p className="workspace-muted">
                    {workspaceTime(scene.startMs)} —{' '}
                    {workspaceTime(scene.endMs)} · {sceneLabels[scene.status]}
                  </p>
                  {scene.errorCode && (
                    <p className="workspace-error">
                      {operationError(scene.errorCode)}
                    </p>
                  )}
                  <div className="workspace-actions">
                    <button type="button" onClick={() => setModalId(scene.id)}>
                      Предпросмотр сцены {scene.ordinal}
                    </button>
                    {(scene.status === 'queued' ||
                      scene.status === 'rendering') && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          setError('');
                          void cancelWorkspaceRender(
                            api,
                            csrfToken,
                            run.id,
                            scene.id,
                          )
                            .catch((reason) => setError(workspaceError(reason)))
                            .finally(() => {
                              refresh();
                              setBusy(false);
                            });
                        }}
                      >
                        Отменить рендер
                      </button>
                    )}
                    {scene.versionId && (
                      <a
                        href={`/review/${encodeURIComponent(scene.versionId)}`}
                      >
                        Открыть клип
                      </a>
                    )}
                  </div>
                </div>
              </article>
            ))}
          </section>
          <section
            className="workspace-panel workspace-scene-editor"
            aria-label="Оформление"
          >
            <h2>Оформление</h2>
            <p className="workspace-muted" role="status">
              {selected.length
                ? `Выбраны сцены ${selected.map(({ ordinal }) => ordinal).join(', ')}`
                : 'Отметьте сцены, которым нужно изменить оформление.'}
            </p>
            {selected.length > 0 && (
              <>
                <fieldset className="workspace-scene-style" disabled={blocked}>
                  <label>
                    Загрузить настройки пресета
                    <select
                      value={presetIndex}
                      onChange={(event) => {
                        const index = event.target.value;
                        setPresetIndex(index);
                        const choice =
                          index === ''
                            ? undefined
                            : presetRecords[Number(index)];
                        if (choice)
                          setEdit({
                            before: reference,
                            after: choice.snapshot.preset,
                            replace: true,
                          });
                      }}
                    >
                      <option value="">Выберите пресет</option>
                      {presetRecords.map((record, index) => (
                        <option key={presetKey(record)} value={index}>
                          {workspacePresetName(record)} · v
                          {record.snapshot.version}
                        </option>
                      ))}
                    </select>
                  </label>
                  {presets.error && <p role="alert">{presets.error}</p>}
                  <StyleTabs value={group} change={setGroup} />
                  <WorkspaceStyleFields
                    api={api}
                    csrfToken={csrfToken}
                    draft={draft}
                    change={changeStyle}
                    group={group}
                  />
                </fieldset>
                <div className="workspace-actions">
                  {edit && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setEdit(undefined);
                        setPresetIndex('');
                      }}
                    >
                      Сбросить правки
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={blocked || !modified}
                    onClick={() => void applySelected(false)}
                  >
                    Сохранить оформление
                  </button>
                  <button
                    type="button"
                    className="workspace-primary"
                    disabled={!canRender}
                    onClick={() => void applySelected(true)}
                  >
                    Применить и отправить на рендер ({selected.length})
                  </button>
                </div>
              </>
            )}
            {notice && <p role="status">{notice}</p>}
            {error && (
              <p className="workspace-error" role="alert">
                {error}
              </p>
            )}
          </section>
        </div>
      ) : (
        <WorkspaceFeedback
          empty={
            run.status === 'selecting'
              ? 'Сохраняем результаты отбора…'
              : run.status === 'recognizing'
                ? 'Распознаём речь…'
                : 'Сцен пока нет.'
          }
        >
          <a href={`/workbench?workId=${encodeURIComponent(run.sourceWorkId)}`}>
            Ручная разметка
          </a>
        </WorkspaceFeedback>
      )}
      {modalScene && (
        <ScenePlayer
          key={modalScene.id}
          api={api}
          csrfToken={csrfToken}
          runId={run.id}
          sourceArtifactId={run.sourceArtifactId}
          scene={modalScene}
          overrides={
            edit && selected.some(({ id }) => id === modalScene.id)
              ? styleOverrides(applySceneStyleEdit(edit, draftFor(modalScene)))
              : undefined
          }
          onChange={(change) => changeRange(modalScene.id, change)}
          onSave={
            editableScene(modalScene) && !blocked
              ? () => saveRange(modalScene)
              : undefined
          }
          onClose={() => setModalId(undefined)}
        />
      )}
      {reselectionOpen && (
        <ReselectionDialog
          api={api}
          csrfToken={csrfToken}
          data={data}
          onClose={() => setReselectionOpen(false)}
        />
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
            {operation.errorCode ??
              (operation.status === 'stopped'
                ? 'Остановлено'
                : operation.status)}
            {operation.kind === 'recognition' &&
              run.status === 'recognizing' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void stopWorkspaceRun(api, csrfToken, run.id)
                      .then(refresh)
                      .catch((reason) => setError(workspaceError(reason)))
                      .finally(() => setBusy(false));
                  }}
                >
                  Остановить
                </button>
              )}
            {(operation.status === 'failed' ||
              (operation.kind === 'recognition' &&
                operation.status === 'stopped')) && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void retry(operation.operationId)}
              >
                {operation.status === 'stopped' ? 'Продолжить' : 'Повторить'}
              </button>
            )}
          </p>
        ))}
      {!scenes.length && error && (
        <p className="workspace-error" role="alert">
          {error}
        </p>
      )}
    </div>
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
  return (
    <div className="workspace-run-page">
      {(resource.loading || resource.error || !resource.data) && (
        <WorkspaceFeedback
          loading={resource.loading}
          error={resource.error}
          retry={resource.refresh}
        />
      )}
      {resource.data && (
        <RunDetail
          api={api}
          csrfToken={csrfToken}
          data={resource.data}
          refresh={resource.refresh}
        />
      )}
    </div>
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

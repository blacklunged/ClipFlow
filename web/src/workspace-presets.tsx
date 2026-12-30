import { type CSSProperties, useEffect, useId, useState } from 'react';
import type { RenderLayerRef } from '../../src/modules/catalog/render-preset.js';
import {
  DEFAULT_WORKSPACE_SETTINGS,
  type WorkspacePresetSettings,
} from '../../src/modules/catalog/workspace-preset-settings.js';
import type { CaptionStyleSettings, ClipFlowApi } from './api.js';
import { MaterialPicker } from './workspace-media.js';
import {
  listMediaCatalog,
  type MediaCatalogEntry,
} from './workspace-media-api.js';
import {
  listWorkspacePresets,
  presetKey,
  presetUrl,
  previewWorkspacePreset,
  recipeLabels,
  saveWorkspacePreset,
  type WorkspacePresetDraft,
  type WorkspacePresetRecord,
  type WorkspaceRecipe,
} from './workspace-preset-api.js';
import {
  useWorkspaceData,
  WorkspaceFeedback,
  WorkspaceHeading,
  WorkspaceIcon,
  workspaceDate,
  workspaceError,
  workspaceTime,
} from './workspace-ui.js';

const groups = [
  'Обработка',
  'Композиция',
  'Субтитры',
  'Реклама',
  'Звук и экспорт',
] as const;
type Group = (typeof groups)[number];

const defaultCaptions: CaptionStyleSettings = {
  fontId: 'dejavu-sans',
  fontSize: 64,
  wordHighlight: true,
  singleLine: true,
};

export function workspacePresetName(record: WorkspacePresetRecord) {
  return record.snapshot.preset.workspace?.title ?? record.snapshot.id;
}

function formatPreset(draft: WorkspacePresetDraft) {
  return [
    recipeLabels[draft.processingPresetId],
    draft.workspace?.layout.kind === 'circle' ? 'Круг' : 'Полный кадр',
    ...(draft.layers.some(({ role }) => role === 'insert') ? ['Мидролл'] : []),
    ...(draft.layers.some(({ role }) => role === 'banner') ? ['Баннер'] : []),
    ...(draft.captions.enabled ? ['Субтитры'] : []),
    ...(draft.audioMix?.music ? ['Микс звука'] : []),
  ].join(' · ');
}

function defaultDraft(
  record?: WorkspacePresetRecord,
  copy = false,
): WorkspacePresetDraft {
  if (record) {
    const { version: _version, ...stored } = record.snapshot.preset;
    return {
      ...stored,
      ...(copy ? { id: `preset-${crypto.randomUUID()}` } : {}),
      workspace: {
        ...(stored.workspace ?? DEFAULT_WORKSPACE_SETTINGS),
        title: `${workspacePresetName(record)}${copy ? ' (копия)' : ''}`,
      },
    };
  }

  return {
    id: `preset-${crypto.randomUUID()}`,
    processingPresetId: 'funny-direct-v1',
    processingPresetVersion: 1,
    renderProfile: 'vertical-1080-v1',
    layers: [],
    captions: { enabled: false, styleId: null },
    audioMix: null,
    workspace: DEFAULT_WORKSPACE_SETTINGS,
  };
}

function entryRef(
  role: RenderLayerRef['role'],
  asset: MediaCatalogEntry,
): RenderLayerRef {
  return {
    role,
    artifactId: asset.artifact.id,
    sha256: asset.artifact.sha256,
    startMs: null,
    endMs: null,
  };
}

function PresetList({ records }: { records: WorkspacePresetRecord[] }) {
  const [query, setQuery] = useState('');
  const [recipe, setRecipe] = useState('');
  const latest = new Map<string, WorkspacePresetRecord>();
  for (const record of records) {
    const key = presetKey(record);
    if ((latest.get(key)?.snapshot.version ?? 0) < record.snapshot.version)
      latest.set(key, record);
  }
  const visible = Array.from(latest.values()).filter(
    (item) =>
      workspacePresetName(item)
        .toLowerCase()
        .includes(query.trim().toLowerCase()) &&
      (!recipe || item.snapshot.preset.processingPresetId === recipe),
  );
  return (
    <>
      <WorkspaceHeading title="Пресеты">
        <a className="workspace-button workspace-primary" href="/presets/new">
          Создать пресет
        </a>
      </WorkspaceHeading>
      <div className="workspace-controls">
        <input
          type="search"
          aria-label="Поиск по названию"
          placeholder="Поиск по названию"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <select
          aria-label="Тип контента"
          value={recipe}
          onChange={(event) => setRecipe(event.target.value)}
        >
          <option value="">Все типы контента</option>
          {Object.entries(recipeLabels).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {visible.length ? (
        <div className="workspace-grid">
          {visible.map((item) => (
            <article className="workspace-card" key={presetKey(item)}>
              <span className="workspace-status">
                Версия {item.snapshot.version}
              </span>
              <h2>
                <a href={presetUrl(item)}>{workspacePresetName(item)}</a>
              </h2>
              <p className="workspace-muted">
                {formatPreset(item.snapshot.preset)}
              </p>
              <div className="workspace-actions">
                <a className="workspace-button" href={presetUrl(item)}>
                  Открыть
                </a>
                <a
                  className="workspace-button"
                  href={`${presetUrl(item)}?copy=1`}
                >
                  Копировать
                </a>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <WorkspaceFeedback
          empty={
            records.length
              ? 'Пресеты по этим фильтрам не найдены.'
              : 'Создайте первый пресет.'
          }
        />
      )}
    </>
  );
}

function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
}: {
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
  min: number;
  max?: number;
  step?: number;
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        value={value ?? ''}
        min={min}
        max={max}
        step={step}
        onChange={(event) =>
          onChange(
            event.target.value === '' ? null : event.target.valueAsNumber,
          )
        }
      />
    </label>
  );
}

export function WorkspaceStyleFields({
  api,
  csrfToken,
  group,
  draft,
  change,
  onPick,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  group: Group;
  draft: WorkspacePresetDraft;
  change: (value: WorkspacePresetDraft) => void;
  onPick?: (asset: MediaCatalogEntry) => void;
}) {
  const settings = draft.workspace ?? DEFAULT_WORKSPACE_SETTINGS;
  const id = useId();
  const layout = settings.layout;
  const layer = (role: RenderLayerRef['role']) =>
    draft.layers.find((item) => item.role === role);
  const update = (changes: Partial<WorkspacePresetSettings>) =>
    change({ ...draft, workspace: { ...settings, ...changes } });
  const setLayer = (role: RenderLayerRef['role'], value?: RenderLayerRef) =>
    change({
      ...draft,
      layers: [
        ...draft.layers.filter((item) => item.role !== role),
        ...(value ? [value] : []),
      ],
    });
  const ad = layer('insert') ?? layer('banner');

  if (group === 'Композиция')
    return (
      <>
        <label htmlFor={`${id}-layout`}>Кадр</label>
        <select
          id={`${id}-layout`}
          value={layout.kind}
          onChange={(event) => {
            const kind = event.target.value === 'circle' ? 'circle' : 'cover';
            change({
              ...draft,
              renderProfile:
                kind === 'circle' ? 'vertical-1080-v1' : draft.renderProfile,
              workspace: { ...settings, layout: { ...layout, kind } },
              layers:
                kind === 'cover'
                  ? draft.layers.filter(({ role }) => role !== 'background')
                  : draft.layers,
            });
          }}
        >
          <option value="cover">Полноэкранный 9:16</option>
          <option value="circle">Круг</option>
        </select>
        {(
          [
            ['focusX', 'Область кадра по горизонтали'],
            ['focusY', 'Область кадра по вертикали'],
            ...(layout.kind === 'circle'
              ? [
                  ['sizeByWidth', 'Диаметр круга'],
                  ['centerX', 'Центр круга по горизонтали'],
                  ['centerY', 'Центр круга по вертикали'],
                ]
              : []),
          ] as const
        ).map(([key, title]) => {
          const field = key as
            | 'focusX'
            | 'focusY'
            | 'centerX'
            | 'centerY'
            | 'sizeByWidth';
          return (
            <NumberField
              key={field}
              label={`${title}, %`}
              value={Math.round(layout[field] * 100)}
              min={field === 'sizeByWidth' ? 5 : 0}
              max={100}
              onChange={(value) =>
                update({ layout: { ...layout, [field]: (value ?? 0) / 100 } })
              }
            />
          );
        })}
        <NumberField
          label="Масштаб"
          value={layout.zoom}
          min={1}
          max={4}
          step={0.05}
          onChange={(value) =>
            update({ layout: { ...layout, zoom: value ?? 1 } })
          }
        />
        {layout.kind === 'circle' && (
          <MaterialPicker
            api={api}
            csrfToken={csrfToken}
            materialRole="background"
            value={layer('background')?.artifactId ?? null}
            onChange={(entry) => {
              if (entry) onPick?.(entry);
              setLayer(
                'background',
                entry ? entryRef('background', entry) : undefined,
              );
            }}
          />
        )}
      </>
    );
  if (group === 'Субтитры') {
    const style = settings.captionStyle ?? defaultCaptions;
    return (
      <>
        <label>
          <input
            type="checkbox"
            checked={draft.captions.enabled}
            onChange={(event) =>
              change({
                ...draft,
                captions: { enabled: event.target.checked, styleId: null },
                workspace: {
                  ...settings,
                  captionStyle: event.target.checked ? style : null,
                },
              })
            }
          />
          Включить субтитры из транскрипции
        </label>
        {draft.captions.enabled && (
          <>
            <label>
              Шрифт
              <select
                value={style.fontId}
                onChange={(event) =>
                  update({
                    captionStyle: { ...style, fontId: event.target.value },
                  })
                }
              >
                <option value="dejavu-sans">DejaVu Sans</option>
                <option value="lato">Lato</option>
              </select>
            </label>
            <NumberField
              label="Размер, px"
              value={style.fontSize}
              min={32}
              max={112}
              onChange={(value) =>
                update({ captionStyle: { ...style, fontSize: value ?? 64 } })
              }
            />
            {(
              [
                ['singleLine', 'Одна строка'],
                ['splitLongCues', 'Делить длинные реплики'],
                ['wordHighlight', 'Подсветить произносимое слово'],
              ] as const
            ).map(([field, title]) => (
              <label key={field}>
                <input
                  type="checkbox"
                  checked={Boolean(style[field])}
                  onChange={(event) =>
                    update({
                      captionStyle: { ...style, [field]: event.target.checked },
                    })
                  }
                />
                {title}
              </label>
            ))}
          </>
        )}
      </>
    );
  }
  if (group === 'Реклама') {
    const banner = layer('banner');
    const rect = settings.bannerRect ?? {
      x: 0,
      y: 0,
      width: 1080,
      height: 1920,
    };
    return (
      <>
        <div>
          <p>Баннер</p>
          <MaterialPicker
            api={api}
            csrfToken={csrfToken}
            materialRole="banner"
            value={banner?.artifactId ?? null}
            onChange={(entry) => {
              if (entry) onPick?.(entry);
              change({
                ...draft,
                layers: [
                  ...draft.layers.filter(
                    ({ role }) =>
                      role !== 'banner' && (!entry || role !== 'insert'),
                  ),
                  ...(entry ? [entryRef('banner', entry)] : []),
                ],
              });
            }}
          />
        </div>
        <div>
          <p>Полноэкранная вставка</p>
          <MaterialPicker
            api={api}
            csrfToken={csrfToken}
            materialRole="midroll"
            value={layer('insert')?.artifactId ?? null}
            onChange={(entry) => {
              if (entry) onPick?.(entry);
              change({
                ...draft,
                layers: [
                  ...draft.layers.filter(
                    ({ role }) =>
                      role !== 'insert' && (!entry || role !== 'banner'),
                  ),
                  ...(entry ? [entryRef('insert', entry)] : []),
                ],
              });
            }}
          />
        </div>
        {ad?.role === 'insert' && (
          <NumberField
            label="Мидролл после начала сцены, с"
            value={
              settings.insertAtMs === null ? null : settings.insertAtMs / 1000
            }
            min={0.001}
            step={0.001}
            onChange={(value) =>
              update({
                insertAtMs: value === null ? null : Math.round(value * 1000),
              })
            }
          />
        )}
        {banner && (
          <>
            <label>
              <input
                type="checkbox"
                checked={banner.startMs !== null}
                onChange={(event) =>
                  setLayer('banner', {
                    ...banner,
                    startMs: event.target.checked ? 0 : null,
                    endMs: event.target.checked ? 5000 : null,
                  })
                }
              />
              Показывать в заданном интервале
            </label>
            {banner.startMs !== null && (
              <div className="workspace-field-grid">
                <NumberField
                  label="Начало, с"
                  min={0}
                  step={0.001}
                  value={banner.startMs / 1000}
                  onChange={(value) =>
                    setLayer('banner', {
                      ...banner,
                      startMs: Math.round((value ?? 0) * 1000),
                    })
                  }
                />
                <NumberField
                  label="Конец, с"
                  min={0.001}
                  step={0.001}
                  value={(banner.endMs ?? 0) / 1000}
                  onChange={(value) =>
                    setLayer('banner', {
                      ...banner,
                      endMs: Math.round((value ?? 0) * 1000),
                    })
                  }
                />
              </div>
            )}
            <div className="workspace-field-grid">
              {(
                [
                  ['x', 'Слева'],
                  ['y', 'Сверху'],
                  ['width', 'Ширина'],
                  ['height', 'Высота'],
                ] as const
              ).map(([field, label]) => (
                <NumberField
                  key={field}
                  label={`${label}, px`}
                  min={field === 'x' || field === 'y' ? 0 : 1}
                  value={rect[field]}
                  onChange={(value) =>
                    update({ bannerRect: { ...rect, [field]: value ?? 0 } })
                  }
                />
              ))}
            </div>
            <label>
              Хромакей видео
              <input
                type="color"
                value={settings.bannerKeyColor ?? '#00ff00'}
                onChange={(event) =>
                  update({ bannerKeyColor: event.target.value })
                }
              />
            </label>
          </>
        )}
      </>
    );
  }
  if (group === 'Звук и экспорт') {
    const mix = draft.audioMix ?? {
      source: {
        gainDb: 0,
        normalize: false,
        levelChanges: [],
        muteIntervals: [],
        fades: [],
      },
      music: null,
    };
    return (
      <>
        <NumberField
          label="Громкость исходной дорожки, дБ"
          min={-60}
          max={12}
          step={0.5}
          value={mix.source.gainDb}
          onChange={(value) =>
            change({
              ...draft,
              audioMix: {
                ...mix,
                source: { ...mix.source, gainDb: value ?? 0 },
              },
            })
          }
        />
        <label>
          <input
            type="checkbox"
            checked={mix.source.normalize}
            onChange={(event) =>
              change({
                ...draft,
                audioMix: {
                  ...mix,
                  source: { ...mix.source, normalize: event.target.checked },
                },
              })
            }
          />
          Нормализовать исходную дорожку
        </label>
        <p>Дополнительная дорожка</p>
        <MaterialPicker
          api={api}
          csrfToken={csrfToken}
          materialRole="audio"
          value={mix.music?.artifactId ?? null}
          onChange={(asset) => {
            if (asset) onPick?.(asset);
            change({
              ...draft,
              audioMix: {
                ...mix,
                music: asset
                  ? {
                      artifactId: asset.artifact.id,
                      sha256: asset.artifact.sha256,
                      offsetMs: 0,
                      loop: true,
                      gainDb: -18,
                      ducking: null,
                    }
                  : null,
              },
            });
          }}
        />
        {mix.music && (
          <NumberField
            label="Громкость дополнительной дорожки, дБ"
            min={-60}
            max={12}
            step={0.5}
            value={mix.music.gainDb}
            onChange={(value) => {
              if (mix.music)
                change({
                  ...draft,
                  audioMix: {
                    ...mix,
                    music: { ...mix.music, gainDb: value ?? -18 },
                  },
                });
            }}
          />
        )}
        <label>
          Профиль экспорта
          <select
            value={draft.renderProfile}
            onChange={(event) =>
              change({ ...draft, renderProfile: event.target.value })
            }
          >
            <option value="vertical-1080-v1">
              Вертикальный MP4 · 1080 × 1920
            </option>
            <option
              value="youtube-shorts-pass-through-v1"
              disabled={draft.processingPresetId !== 'funny-direct-v1'}
            >
              Исходный MP4 при совместимом профиле
            </option>
          </select>
        </label>
      </>
    );
  }
  return null;
}

function missingSettings(draft: WorkspacePresetDraft): string {
  const settings = draft.workspace ?? DEFAULT_WORKSPACE_SETTINGS;
  if (!settings.title.trim()) return 'Введите название.';
  if (
    settings.layout.kind === 'circle' &&
    !draft.layers.some(({ role }) => role === 'background')
  )
    return 'Выберите материал для фона.';
  if (
    draft.layers.some(({ role }) => role === 'insert') &&
    settings.insertAtMs === null
  )
    return 'Укажите точку мидролла.';
  if (
    draft.processingPresetId !== 'funny-direct-v1' &&
    settings.maxDurationMs - settings.minDurationMs < 5000
  )
    return 'Между минимальной и максимальной длительностью должно быть не меньше 5 секунд.';
  return '';
}

function PresetEditor({
  api,
  csrfToken,
  record,
  records,
  recipes,
  copy,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  record?: WorkspacePresetRecord;
  records: WorkspacePresetRecord[];
  recipes: WorkspaceRecipe[];
  copy: boolean;
}) {
  const [initial] = useState(() => defaultDraft(record, copy));
  const [draft, setDraft] = useState(initial);
  const [group, setGroup] = useState<Group>('Обработка');
  const [mobilePreview, setMobilePreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [pick, setPick] = useState<Record<string, MediaCatalogEntry>>({});
  const dirty = JSON.stringify(initial) !== JSON.stringify(draft);
  const settings = draft.workspace ?? DEFAULT_WORKSPACE_SETTINGS;
  const problem = missingSettings(draft);

  useEffect(() => {
    if (!dirty || saving) return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty, saving]);

  async function save() {
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError('');
    try {
      const saved = await saveWorkspacePreset(
        api,
        csrfToken,
        draft,
        copy ? undefined : record?.workId,
      );
      window.location.assign(presetUrl({ ...saved, createdAt: '' }));
    } catch (reason) {
      setError(workspaceError(reason));
      setSaving(false);
    }
  }

  function setRecipe(value: string) {
    const next = recipes.find(({ presetId }) => presetId === value);
    if (!next) return;
    setDraft({
      ...draft,
      processingPresetId: next.presetId,
      processingPresetVersion: next.version,
      renderProfile:
        next.mode === 'direct' ? draft.renderProfile : 'vertical-1080-v1',
      workspace: {
        ...settings,
        minDurationMs:
          next.candidateRange?.minDurationMs ?? settings.minDurationMs,
        maxDurationMs:
          next.candidateRange?.maxDurationMs ?? settings.maxDurationMs,
      },
    });
  }

  const recipe = recipes.find(
    ({ presetId }) => presetId === draft.processingPresetId,
  );

  return (
    <>
      <WorkspaceHeading
        title={
          record && !copy
            ? workspacePresetName(record)
            : copy
              ? 'Копия пресета'
              : 'Новый пресет'
        }
      >
        {record && !copy && (
          <span className="workspace-status">
            Версия {record.snapshot.version}
          </span>
        )}
      </WorkspaceHeading>
      <div className="workspace-mobile-preview workspace-tabs">
        <button
          type="button"
          aria-pressed={!mobilePreview}
          onClick={() => setMobilePreview(false)}
        >
          Настройки
        </button>
        <button
          type="button"
          aria-pressed={mobilePreview}
          onClick={() => setMobilePreview(true)}
        >
          Предпросмотр
        </button>
      </div>
      <div
        className={`workspace-designer ${mobilePreview ? 'is-preview' : ''}`}
      >
        <nav className="workspace-designer-nav" aria-label="Группы настроек">
          {groups.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={group === item}
              onClick={() => setGroup(item)}
            >
              {item}
            </button>
          ))}
        </nav>
        <section className="workspace-panel workspace-editor-fields">
          <h2>{group}</h2>
          {group === 'Обработка' ? (
            <>
              <label>
                Название
                <input
                  maxLength={120}
                  value={settings.title}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      workspace: { ...settings, title: event.target.value },
                    })
                  }
                />
              </label>
              <label>
                Рецепт
                <select
                  value={draft.processingPresetId}
                  onChange={(event) => setRecipe(event.target.value)}
                >
                  {recipes.map(({ presetId, version }) => (
                    <option key={`${presetId}:${version}`} value={presetId}>
                      {recipeLabels[presetId]}
                    </option>
                  ))}
                </select>
              </label>
              {recipe?.mode !== 'direct' && (
                <>
                  <NumberField
                    label="Число сцен"
                    min={1}
                    max={10}
                    value={settings.sceneCount}
                    onChange={(value) =>
                      setDraft({
                        ...draft,
                        workspace: { ...settings, sceneCount: value ?? 1 },
                      })
                    }
                  />
                  <div className="workspace-field-grid">
                    <NumberField
                      label="Минимум, с"
                      min={5}
                      max={175}
                      value={settings.minDurationMs / 1000}
                      onChange={(value) =>
                        setDraft({
                          ...draft,
                          workspace: {
                            ...settings,
                            minDurationMs: (value ?? 5) * 1000,
                          },
                        })
                      }
                    />
                    <NumberField
                      label="Максимум, с"
                      min={10}
                      max={180}
                      value={settings.maxDurationMs / 1000}
                      onChange={(value) =>
                        setDraft({
                          ...draft,
                          workspace: {
                            ...settings,
                            maxDurationMs: (value ?? 10) * 1000,
                          },
                        })
                      }
                    />
                  </div>
                  <p className="workspace-muted">
                    Паузы при отборе ·{' '}
                    {recipe?.pausePolicy === 'preserve-comedic'
                      ? 'комедийный ритм'
                      : recipe?.pausePolicy === 'trim-service-pauses'
                        ? 'избегать длинных служебных пауз'
                        : 'естественный темп'}
                  </p>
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
            </>
          ) : (
            <WorkspaceStyleFields
              api={api}
              csrfToken={csrfToken}
              group={group}
              draft={draft}
              change={setDraft}
              onPick={(entry) =>
                setPick((current) => ({
                  ...current,
                  [entry.artifact.id]: entry,
                }))
              }
            />
          )}
          {record && !copy && (
            <details className="workspace-version-history">
              <summary>История версий</summary>
              <ul>
                {records
                  .filter((item) => presetKey(item) === presetKey(record))
                  .map((item) => (
                    <li key={item.snapshot.version}>
                      <a href={presetUrl(item, true)}>
                        Версия {item.snapshot.version}
                      </a>{' '}
                      · {workspaceDate(item.createdAt)}
                    </li>
                  ))}
              </ul>
            </details>
          )}
        </section>
        <PresetPreview
          api={api}
          csrfToken={csrfToken}
          draft={draft}
          picked={pick}
        />
      </div>
      <div className="workspace-sticky-actions workspace-actions">
        <span className="workspace-muted">
          {formatPreset(draft)}
          {dirty && ' · Есть изменения'}
        </span>
        <button
          className="workspace-primary"
          type="button"
          disabled={saving}
          onClick={() => void save()}
        >
          {saving ? 'Сохранение…' : 'Сохранить новую версию'}
        </button>
        {(error || (problem && dirty)) && (
          <span role={error ? 'alert' : undefined} className="workspace-error">
            {error || problem}
          </span>
        )}
      </div>
    </>
  );
}

function PresetPreview({
  api,
  csrfToken,
  draft,
  picked,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  draft: WorkspacePresetDraft;
  picked: Record<string, MediaCatalogEntry>;
}) {
  const settings = draft.workspace ?? DEFAULT_WORKSPACE_SETTINGS;
  const sources = useWorkspaceData((signal) =>
    listMediaCatalog({ kind: 'source' }, signal),
  );
  const materials = useWorkspaceData((signal) =>
    listMediaCatalog({ kind: 'material' }, signal),
  );
  const [sourceId, setSourceId] = useState('');
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(12);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ url: string; fingerprint: string }>();
  const source = sources.data?.find((entry) => entry.artifact.id === sourceId);
  const backgroundId = draft.layers.find(
    ({ role }) => role === 'background',
  )?.artifactId;
  const ad = draft.layers.find(
    ({ role }) => role === 'insert' || role === 'banner',
  );
  const assets = {
    ...Object.fromEntries(
      (materials.data ?? []).map((entry) => [entry.artifact.id, entry]),
    ),
    ...picked,
  };
  const background = backgroundId
    ? assets[backgroundId]?.thumbnailUrl
    : undefined;
  const adImage = ad ? assets[ad.artifactId]?.thumbnailUrl : undefined;
  const fingerprint = JSON.stringify({ draft, sourceId, start, end });
  const current = result?.fingerprint === fingerprint;
  const layout = settings.layout;
  const posterStyles: CSSProperties | undefined =
    layout.kind === 'circle'
      ? {
          left: `${layout.centerX * 100}%`,
          top: `${layout.centerY * 100}%`,
          width: `${layout.sizeByWidth * 100}%`,
          borderRadius: '50%',
          transform: 'translate(-50%, -50%)',
          aspectRatio: '1',
        }
      : undefined;

  async function renderPreview() {
    if (!source) return;
    setBusy(true);
    setError('');
    try {
      const url = await previewWorkspacePreset(api, csrfToken, draft, {
        artifactId: source.artifact.id,
        workId: source.link.workId,
        startMs: Math.round(start * 1000),
        endMs: Math.round(end * 1000),
      });
      setResult({ url, fingerprint });
    } catch (reason) {
      setError(workspaceError(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="workspace-panel workspace-preview-panel">
      <h2>Предпросмотр</h2>
      <div className="workspace-preview-frame">
        {result && current ? (
          <video src={result.url} controls playsInline preload="metadata">
            <track kind="captions" />
          </video>
        ) : (
          <>
            {background && (
              <img
                className="workspace-preview-background"
                src={background}
                alt=""
              />
            )}
            <div className="workspace-preview-window" style={posterStyles}>
              {source?.thumbnailUrl ? (
                <img
                  src={source.thumbnailUrl}
                  alt=""
                  style={{
                    objectPosition: `${layout.focusX * 100}% ${layout.focusY * 100}%`,
                    transform: `scale(${layout.zoom})`,
                  }}
                />
              ) : (
                <WorkspaceIcon name="play" />
              )}
            </div>
            {ad?.role === 'banner' && adImage && (
              <img
                className="workspace-preview-banner"
                src={adImage}
                alt=""
                style={
                  settings.bannerRect
                    ? {
                        left: `${settings.bannerRect.x / 10.8}%`,
                        top: `${settings.bannerRect.y / 19.2}%`,
                        width: `${settings.bannerRect.width / 10.8}%`,
                        height: `${settings.bannerRect.height / 19.2}%`,
                      }
                    : undefined
                }
              />
            )}
            {draft.captions.enabled && (
              <span
                className="workspace-caption-sample"
                style={
                  settings.captionStyle
                    ? {
                        fontSize: `${settings.captionStyle.fontSize / 56}em`,
                        whiteSpace: settings.captionStyle.singleLine
                          ? 'nowrap'
                          : 'normal',
                      }
                    : undefined
                }
              >
                Пример{' '}
                {settings.captionStyle?.wordHighlight ? (
                  <strong>субтитров</strong>
                ) : (
                  'субтитров'
                )}
              </span>
            )}
          </>
        )}
      </div>
      {ad?.role === 'insert' && settings.insertAtMs !== null && (
        <p className="workspace-preview-note">
          Мидролл · {workspaceTime(settings.insertAtMs)}
        </p>
      )}
      {result && (
        <p role="status" className="workspace-preview-note">
          {current
            ? `Серверное превью · ${source?.link.filename} · ${start}–${end} с`
            : 'Предпросмотр устарел. Обновите после правок.'}
        </p>
      )}
      <label>
        Исходник для предпросмотра
        <select
          value={sourceId}
          onChange={(event) => {
            const id = event.target.value;
            const length = sources.data?.find(
              (entry) => entry.artifact.id === id,
            )?.durationMs;
            setSourceId(id);
            setStart(0);
            setEnd(length ? Math.min(12, Math.floor(length) / 1000) : 12);
          }}
        >
          <option value="">Выберите исходник</option>
          {sources.data?.map((entry) => (
            <option key={entry.artifact.id} value={entry.artifact.id}>
              {entry.link.filename}
            </option>
          ))}
        </select>
      </label>
      {source && (
        <div className="workspace-field-grid">
          <NumberField
            label="Начало, с"
            min={0}
            step={0.001}
            value={start}
            onChange={(value) => setStart(value ?? 0)}
          />
          <NumberField
            label="Конец, с"
            min={0.001}
            step={0.001}
            value={end}
            max={
              source.durationMs == null ? undefined : source.durationMs / 1000
            }
            onChange={(value) => setEnd(value ?? 0)}
          />
        </div>
      )}
      <button
        type="button"
        disabled={
          !source || busy || end <= start || Boolean(missingSettings(draft))
        }
        onClick={() => void renderPreview()}
      >
        {busy ? 'Готовим превью…' : 'Собрать превью'}
      </button>
      {(error || sources.error) && (
        <p role="alert" className="workspace-error">
          {error || sources.error}
        </p>
      )}
    </section>
  );
}

export function PresetsPage({
  api,
  csrfToken,
  path,
}: {
  api: ClipFlowApi;
  csrfToken: string;
  path: readonly string[];
}) {
  const catalog = useWorkspaceData((signal) =>
    listWorkspacePresets(api, signal),
  );
  if (catalog.loading || catalog.error || !catalog.data)
    return (
      <>
        <WorkspaceHeading title="Пресеты" />
        <WorkspaceFeedback {...catalog} retry={catalog.refresh} />
      </>
    );
  if (!path.length) return <PresetList records={catalog.data.presets} />;
  const [work, id] = path;
  const query = new URLSearchParams(window.location.search);
  const version = query.get('version');
  const record = catalog.data.presets
    .filter(
      (item) =>
        item.workId === work &&
        item.snapshot.id === id &&
        (!version || String(item.snapshot.version) === version),
    )
    .sort((a, b) => b.snapshot.version - a.snapshot.version)[0];
  if (work !== 'new' && !record)
    return <WorkspaceFeedback error="Пресет недоступен." />;
  return (
    <PresetEditor
      api={api}
      csrfToken={csrfToken}
      record={record}
      records={catalog.data.presets}
      recipes={catalog.data.recipes}
      copy={query.get('copy') === '1'}
    />
  );
}

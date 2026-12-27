import { useMemo } from 'react';
import {
  BANNER_CANVAS,
  type BannerKey,
  type BannerRect,
} from '../../src/modules/clips/composition/banner-settings.js';
import {
  InsertSettingsError,
  parseInsertSettings,
  resolveInsertTiming,
  type InsertSettings,
} from '../../src/modules/clips/composition/insert-settings.js';
import type { NormalizedMediaProbe } from '../../src/modules/sources/media-probe.js';
import type { WorkArtifactView } from './api.js';
import './insert-editor.css';

type Props = {
  artifacts: WorkArtifactView[];
  sourceArtifactId: string;
  sceneStartMs: number;
  sceneEndMs: number;
  punchlineMs: number | null;
  captionsEnabled: boolean;
  disabled?: boolean;
  value: InsertSettings | null;
  onChange: (value: InsertSettings | null) => void;
  onPreview: () => void;
  previewBusy?: boolean;
};

const DEFAULT_KEY: BannerKey = {
  color: '00ff00',
  similarity: 0.3,
  blend: 0.1,
};
const DEFAULT_RECT: BannerRect = {
  x: 240,
  y: 480,
  width: 600,
  height: 960,
};

function durationMs(item: WorkArtifactView): number | null {
  const probe = item.link.metadata.probe as NormalizedMediaProbe | undefined;
  const video = probe?.streams?.find(
    (stream) => stream.kind === 'video' && !stream.attachedPicture,
  );
  return video?.durationMs ?? probe?.durationMs ?? null;
}

function hasAudio(item: WorkArtifactView): boolean {
  const probe = item.link.metadata.probe as NormalizedMediaProbe | undefined;
  return Boolean(probe?.streams?.some((stream) => stream.kind === 'audio'));
}

function name(item: WorkArtifactView): string {
  return item.link.filename || item.artifact.id;
}

function createDefault(
  artifactId: string,
  duration: number | null,
  sceneStartMs: number,
  sceneEndMs: number,
  punchlineMs: number | null,
  audio: InsertSettings['audio'],
): InsertSettings {
  return {
    artifactId,
    startMs: 0,
    endMs: Math.min(duration ?? 5_000, 5_000),
    punchlineMs: punchlineMs ?? Math.floor((sceneStartMs + sceneEndMs) / 2),
    leadMs: 0,
    audio,
    captions: 'off',
  };
}

function Field({
  label,
  value,
  onChange,
  min = 0,
  max,
  step = 1,
}: {
  label: string;
  value: number | '';
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => {
          const next = Number(event.currentTarget.value);
          if (Number.isFinite(next))
            onChange(step === 1 ? Math.round(next) : next);
        }}
      />
    </label>
  );
}

export function InsertEditor({
  artifacts,
  sourceArtifactId,
  sceneStartMs,
  sceneEndMs,
  punchlineMs,
  captionsEnabled,
  disabled = false,
  value,
  onChange,
  onPreview,
  previewBusy = false,
}: Props) {
  const videos = useMemo(
    () => artifacts.filter(({ link }) => link.role === 'video'),
    [artifacts],
  );
  const enabled = value !== null;
  const selected = videos.find(
    ({ artifact }) => artifact.id === value?.artifactId,
  );
  const materialDurationMs = selected ? durationMs(selected) : null;
  const currentM = value?.punchlineMs ?? punchlineMs ?? 0;
  const mIsSet = currentM > 0;
  const resolved = useMemo(() => {
    if (!value || !selected || !mIsSet) return null;
    try {
      const normalized = parseInsertSettings(value);
      return resolveInsertTiming(
        { ...normalized, punchlineMs: currentM },
        {
          artifactId: sourceArtifactId,
          startMs: sceneStartMs,
          endMs: sceneEndMs,
        },
        {
          durationMs: durationMs(selected) ?? Number.MAX_SAFE_INTEGER,
          hasAudio: hasAudio(selected),
        },
      );
    } catch (error) {
      return error instanceof InsertSettingsError ? error : null;
    }
  }, [
    currentM,
    mIsSet,
    sceneEndMs,
    sceneStartMs,
    selected,
    sourceArtifactId,
    value,
  ]);
  const update = (patch: Partial<InsertSettings>) => {
    if (!value) return;
    onChange({ ...value, ...patch });
  };
  const updateChroma = (
    patch: Partial<NonNullable<InsertSettings['chromaKey']>>,
  ) => {
    if (!value?.chromaKey) return;
    onChange({
      ...value,
      chromaKey: { ...value.chromaKey, ...patch },
    });
  };
  const selectMaterial = (artifactId: string) => {
    const item = videos.find(({ artifact }) => artifact.id === artifactId);
    if (!item) return;
    const next = value
      ? {
          ...value,
          artifactId,
          audio: hasAudio(item) ? value.audio : 'silence',
          ...(artifactId === sourceArtifactId
            ? {}
            : { captions: 'off' as const }),
        }
      : createDefault(
          artifactId,
          durationMs(item),
          sceneStartMs,
          sceneEndMs,
          punchlineMs,
          hasAudio(item) ? 'source' : 'silence',
        );
    onChange(next);
  };
  const toggle = (next: boolean) => {
    if (!next) {
      onChange(null);
      return;
    }
    const item =
      videos.find(({ artifact }) => artifact.id === sourceArtifactId) ??
      videos[0];
    if (!item) return;
    onChange(
      createDefault(
        item.artifact.id,
        durationMs(item),
        sceneStartMs,
        sceneEndMs,
        punchlineMs ?? 0,
        hasAudio(item) ? 'source' : 'silence',
      ),
    );
  };
  const error =
    resolved instanceof InsertSettingsError
      ? resolved.code === 'INSERT_AUDIO_MISSING'
        ? 'У выбранного материала нет звука. Выберите тишину или другой файл.'
        : 'Проверьте M, G и границы вставки: диапазон должен быть внутри файла, а G — до M.'
      : null;
  const repeatWarning = Boolean(
    resolved &&
      !(resolved instanceof InsertSettingsError) &&
      resolved.repeatsScene,
  );
  const canPreview = Boolean(
    enabled &&
      value &&
      selected &&
      !error &&
      !disabled &&
      !previewBusy &&
      mIsSet,
  );

  return (
    <section className="insert-editor" aria-label="Рекламная вставка">
      <h4>Рекламная вставка</h4>
      <label className="insert-toggle">
        <input
          type="checkbox"
          checked={enabled}
          disabled={disabled || videos.length === 0}
          onChange={(event) => toggle(event.currentTarget.checked)}
        />
        Добавить вставку перед панчлайном
      </label>
      {!mIsSet && (
        <p className="warning">
          Укажите M — точку перед панчлайном, где основная сцена продолжится
          после вставки.
        </p>
      )}
      {videos.length === 0 && (
        <p className="warning">Нет принятых видео для рекламной вставки.</p>
      )}
      {enabled && value && (
        <fieldset disabled={disabled || previewBusy}>
          <label>
            Видео и диапазон
            <select
              value={value.artifactId}
              onChange={(event) => selectMaterial(event.currentTarget.value)}
            >
              {videos.map((item) => (
                <option key={item.artifact.id} value={item.artifact.id}>
                  {name(item)}
                  {item.artifact.id === sourceArtifactId
                    ? ' · исходник сцены'
                    : ''}
                </option>
              ))}
            </select>
          </label>
          {selected && (
            <p className="meta">
              {materialDurationMs === null
                ? 'Длительность не указана в медиапробе.'
                : `Длительность файла: ${materialDurationMs} мс.`}
              {selected.artifact.id === sourceArtifactId &&
                ' Можно выбрать диапазон исходной сцены; такое вхождение будет повторено.'}
            </p>
          )}
          <div className="time-fields">
            <Field
              label="M — продолжить сцену, мс"
              value={mIsSet ? currentM : ''}
              min={1}
              max={sceneEndMs}
              onChange={(nextM) => update({ punchlineMs: nextM })}
            />
            <Field
              label="Начало диапазона, мс"
              value={value.startMs}
              max={materialDurationMs ?? undefined}
              onChange={(startMs) => update({ startMs })}
            />
            <Field
              label="Конец диапазона, мс"
              value={value.endMs}
              min={1}
              max={materialDurationMs ?? undefined}
              onChange={(endMs) => update({ endMs })}
            />
            <Field
              label="G — отступ до M, мс"
              value={value.leadMs}
              max={
                !mIsSet ? undefined : Math.max(0, currentM - sceneStartMs - 1)
              }
              onChange={(leadMs) => update({ leadMs })}
            />
          </div>
          <p className="meta">
            M: {mIsSet ? `${currentM} мс` : 'не задана'}. Вставка заканчивается
            в точке M − G.
          </p>
          <button
            type="button"
            disabled={disabled || !mIsSet}
            onClick={() => update({ leadMs: 0 })}
          >
            Вернуться к M (сбросить G)
          </button>
          <fieldset className="insert-options">
            <legend>Звук и титры</legend>
            <label>
              Звук вставки
              <select
                value={value.audio}
                onChange={(event) =>
                  update({
                    audio: event.currentTarget.value as InsertSettings['audio'],
                  })
                }
              >
                <option
                  value="source"
                  disabled={selected ? !hasAudio(selected) : false}
                >
                  Звук исходного видео
                </option>
                <option value="silence">Тишина</option>
              </select>
            </label>
            <label>
              Титры вставки
              <select
                value={value.captions}
                disabled={
                  !captionsEnabled || selected?.artifact.id !== sourceArtifactId
                }
                onChange={(event) =>
                  update({
                    captions: event.currentTarget
                      .value as InsertSettings['captions'],
                  })
                }
              >
                <option value="off">Без титров</option>
                <option value="source">
                  Титры исходника для этого диапазона
                </option>
              </select>
            </label>
            {(!captionsEnabled ||
              selected?.artifact.id !== sourceArtifactId) && (
              <p className="meta">
                Титры доступны для исходного файла сцены при включённых титрах
                клипа.
              </p>
            )}
          </fieldset>
          <label className="insert-toggle">
            <input
              type="checkbox"
              checked={Boolean(value.chromaKey)}
              onChange={(event) =>
                update({
                  chromaKey: event.currentTarget.checked
                    ? { rect: DEFAULT_RECT, key: DEFAULT_KEY }
                    : undefined,
                })
              }
            />
            Применить хромакей и положить видео поверх стоп-кадра
          </label>
          {value.chromaKey && (
            <>
              <p className="meta">
                Положение и размер видео на вертикальном холсте 1080 × 1920 px.
              </p>
              <div className="time-fields">
                {(['x', 'y', 'width', 'height'] as const).map((key) => (
                  <Field
                    key={key}
                    label={
                      {
                        x: 'X, px',
                        y: 'Y, px',
                        width: 'Ширина, px',
                        height: 'Высота, px',
                      }[key]
                    }
                    value={value.chromaKey?.rect[key] ?? 0}
                    min={key === 'width' || key === 'height' ? 1 : 0}
                    max={
                      key === 'x' || key === 'width'
                        ? BANNER_CANVAS.width
                        : BANNER_CANVAS.height
                    }
                    onChange={(next) => {
                      if (!value.chromaKey) return;
                      updateChroma({
                        rect: { ...value.chromaKey.rect, [key]: next },
                      });
                    }}
                  />
                ))}
              </div>
              <label>
                Цвет хромакея
                <input
                  type="color"
                  value={`#${value.chromaKey.key.color}`}
                  onChange={(event) => {
                    if (!value.chromaKey) return;
                    updateChroma({
                      key: {
                        ...value.chromaKey.key,
                        color: event.currentTarget.value.slice(1),
                      },
                    });
                  }}
                />
              </label>
              <div className="time-fields">
                <Field
                  label="Допуск цвета"
                  value={value.chromaKey.key.similarity}
                  min={0.01}
                  max={1}
                  step={0.01}
                  onChange={(similarity) => {
                    if (!value.chromaKey) return;
                    updateChroma({
                      key: { ...value.chromaKey.key, similarity },
                    });
                  }}
                />
                <Field
                  label="Мягкость края"
                  value={value.chromaKey.key.blend}
                  min={0}
                  max={1}
                  step={0.01}
                  onChange={(blend) => {
                    if (!value.chromaKey) return;
                    updateChroma({
                      key: { ...value.chromaKey.key, blend },
                    });
                  }}
                />
              </div>
            </>
          )}
          {error && (
            <p className="warning" role="alert">
              {error}
            </p>
          )}
          {repeatWarning && (
            <p className="warning" role="status">
              Диапазон вставки пересекает выбранную сцену. Этот момент появится
              повторно в рекламном блоке.
            </p>
          )}
          <div className="actions">
            <button type="button" disabled={!canPreview} onClick={onPreview}>
              {previewBusy ? 'Готовим предпросмотр…' : 'Предпросмотр стыка'}
            </button>
          </div>
          <p className="meta">
            Предпросмотр использует тот же рендер и настройки, что и итоговый
            вариант.
          </p>
        </fieldset>
      )}
    </section>
  );
}

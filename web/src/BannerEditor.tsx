import { useEffect, useMemo, useRef, useState } from 'react';
import { BANNER_CANVAS } from '../../src/modules/clips/composition/banner-settings.js';
import {
  displayVideoGeometry,
  type NormalizedMediaProbe,
  primaryVideo,
} from '../../src/modules/sources/media-probe.js';
import type {
  AcceptedMediaView,
  BannerFrameInput,
  BannerSettings,
  ClipFlowApi,
  WorkArtifactView,
} from './api.js';
import { ApiError } from './api.js';

type Props = {
  api: ClipFlowApi;
  workId: string;
  csrfToken: string;
  artifacts: WorkArtifactView[];
  onAccepted: (result: WorkArtifactView) => void;
  disabled?: boolean;
  sceneStartMs: number;
  durationMs: number;
  value: BannerSettings | null;
  onChange: (value: BannerSettings | null) => void;
};

const number = (value: string, step: number): number => {
  const parsed = Number(value);
  return step === 1 ? Math.round(parsed) : parsed;
};
function displayVideoSize(item: WorkArtifactView | undefined) {
  const probe = item?.link.metadata.probe as NormalizedMediaProbe | undefined;
  const stream = primaryVideo(probe);
  const geometry = stream && displayVideoGeometry(stream);
  return {
    width: geometry?.width ?? BANNER_CANVAS.width,
    height: geometry?.height ?? BANNER_CANVAS.height,
    durationMs: stream?.durationMs ?? probe?.durationMs ?? 0,
    known: Boolean(geometry),
  };
}
const Field = ({
  label,
  value,
  onChange,
  min = 0,
  max,
  step = 1,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
}) => (
  <label>
    {label}
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onChange(number(event.target.value, step))}
    />
  </label>
);

export function BannerEditor({
  api,
  workId,
  csrfToken,
  artifacts,
  onAccepted,
  disabled = false,
  sceneStartMs,
  durationMs,
  value,
  onChange,
}: Props) {
  const [frameSource, setFrameSource] = useState('');
  const [positionMs, setPositionMs] = useState(0);
  const [crop, setCrop] = useState({ x: 0, y: 0, width: 1080, height: 1920 });
  const [frameSize, setFrameSize] = useState({ width: 360, height: 640 });
  const [frameBusy, setFrameBusy] = useState(false);
  const [frameError, setFrameError] = useState('');
  const [frameResult, setFrameResult] = useState<AcceptedMediaView | null>(
    null,
  );
  const frameRequest = useRef<AbortController | null>(null);
  useEffect(() => () => frameRequest.current?.abort(), []);
  const images = useMemo(
    () =>
      artifacts.filter(
        ({ artifact, link }) =>
          link.role === 'image' && artifact.mediaType === 'image/png',
      ),
    [artifacts],
  );
  const videos = artifacts.filter(({ link }) => link.role === 'video');
  const usableFrames = images.filter(
    ({ link }) =>
      link.origin === 'render' && link.metadata.bannerFrame !== undefined,
  );
  const selectedFrameSource =
    videos.find(({ artifact }) => artifact.id === frameSource) ?? videos[0];
  const sourceSize = displayVideoSize(selectedFrameSource);
  useEffect(() => {
    if (!selectedFrameSource) return;
    setFrameSource(selectedFrameSource.artifact.id);
    setCrop({ x: 0, y: 0, width: sourceSize.width, height: sourceSize.height });
  }, [selectedFrameSource?.artifact.id, sourceSize.width, sourceSize.height]);
  const update = (patch: Partial<BannerSettings>) => {
    const next: BannerSettings = {
      material: value?.material ?? {
        kind: 'png',
        artifactId: images[0]?.artifact.id ?? '',
      },
      rect: value?.rect ?? { x: 0, y: 1200, width: 1080, height: 600 },
      timing: value?.timing ?? { mode: 'all' },
      ...value,
      ...patch,
    };
    if (next.timing.mode !== 'beforePunchline') delete next.punchlineMs;
    onChange(next);
  };
  async function createFrame() {
    const source = selectedFrameSource;
    if (!source) {
      setFrameError('Выберите принятое видео для стоп-кадра.');
      return;
    }
    if (!sourceSize.known) {
      setFrameError(
        'У видео отсутствуют размеры из медиапроба. Выберите видео с проверенной геометрией.',
      );
      return;
    }
    if (
      !Number.isSafeInteger(positionMs) ||
      positionMs < 0 ||
      (sourceSize.durationMs > 0 && positionMs >= sourceSize.durationMs)
    ) {
      setFrameError(
        'Абсолютное время должно быть целым числом внутри длительности видео.',
      );
      return;
    }
    if (
      !Object.values(crop).every(Number.isSafeInteger) ||
      crop.x < 0 ||
      crop.y < 0 ||
      crop.width < 1 ||
      crop.height < 1 ||
      crop.x + crop.width > sourceSize.width ||
      crop.y + crop.height > sourceSize.height
    ) {
      setFrameError(
        `Обрезка должна находиться внутри кадра ${sourceSize.width} × ${sourceSize.height} px.`,
      );
      return;
    }
    if (
      !Number.isSafeInteger(frameSize.width) ||
      !Number.isSafeInteger(frameSize.height) ||
      frameSize.width < 1 ||
      frameSize.width > 1080 ||
      frameSize.height < 1 ||
      frameSize.height > 1920
    ) {
      setFrameError(
        'Размер PNG должен быть целым числом в пределах 1–1080 × 1–1920 px.',
      );
      return;
    }
    setFrameBusy(true);
    setFrameError('');
    setFrameResult(null);
    frameRequest.current?.abort();
    const controller = new AbortController();
    frameRequest.current = controller;
    try {
      const result = await api.createBannerFrame(
        workId,
        {
          sourceArtifactId: source.artifact.id,
          positionMs,
          crop,
          width: frameSize.width,
          height: frameSize.height,
        } satisfies BannerFrameInput,
        csrfToken,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setFrameResult(result);
      onAccepted(result);
      update({
        material: { kind: 'frame', artifactId: result.artifact.id },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const field =
        error instanceof ApiError &&
        error.payload &&
        typeof error.payload === 'object' &&
        'field' in error.payload &&
        typeof error.payload.field === 'string'
          ? ` · поле ${error.payload.field}`
          : '';
      setFrameError(
        error instanceof Error
          ? `${error.message}${field}`
          : 'Не удалось получить PNG.',
      );
    } finally {
      if (frameRequest.current === controller) frameRequest.current = null;
      if (!controller.signal.aborted) setFrameBusy(false);
    }
  }
  return (
    <section className="banner-editor" aria-label="Баннер">
      <h4>Баннер</h4>
      <fieldset disabled={frameBusy || disabled}>
        <label>
          Материал
          <select
            value={value?.material.kind ?? 'off'}
            onChange={(event) => {
              const kind = event.target.value as
                | 'off'
                | 'png'
                | 'frame'
                | 'video';
              if (kind === 'off') onChange(null);
              else if (kind === 'video')
                update({
                  material: {
                    kind,
                    artifactId: videos[0]?.artifact.id ?? '',
                    startMs: 0,
                    key: { color: '00ff00', similarity: 0.3, blend: 0.1 },
                  },
                });
              else
                update({
                  material: {
                    kind,
                    artifactId:
                      (kind === 'frame' ? usableFrames : images)[0]?.artifact
                        .id ?? '',
                  },
                });
            }}
          >
            <option value="off">Отключён</option>
            <option value="png" disabled={images.length === 0}>
              PNG
            </option>
            <option value="frame" disabled={usableFrames.length === 0}>
              Стоп-кадр
            </option>
            <option value="video" disabled={videos.length === 0}>
              Видео с хромакеем
            </option>
          </select>
        </label>
        {value && (
          <>
            {(value.material.kind === 'png' ||
              value.material.kind === 'frame') && (
              <label>
                Принятый PNG
                <select
                  value={value.material.artifactId}
                  onChange={(event) =>
                    update({
                      material: {
                        ...value.material,
                        artifactId: event.target.value,
                      },
                    })
                  }
                >
                  {(value.material.kind === 'frame'
                    ? usableFrames
                    : images
                  ).map(({ artifact, link }) => (
                    <option key={link.id} value={artifact.id}>
                      {link.filename} · {artifact.mediaType}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {value.material.kind === 'video' &&
              (() => {
                const material = value.material;
                const key = material.key;
                return (
                  <>
                    <label>
                      Видео
                      <select
                        value={material.artifactId}
                        onChange={(event) =>
                          update({
                            material: {
                              ...material,
                              artifactId: event.target.value,
                            },
                          })
                        }
                      >
                        {videos.map(({ artifact, link }) => (
                          <option key={link.id} value={artifact.id}>
                            {link.filename}
                          </option>
                        ))}
                      </select>
                    </label>
                    <Field
                      label="Абсолютное время начала видео, мс"
                      value={material.startMs}
                      onChange={(startMs) =>
                        update({ material: { ...material, startMs } })
                      }
                    />
                    <label>
                      <input
                        type="checkbox"
                        checked={Boolean(key)}
                        onChange={(event) => {
                          const { key: _key, ...video } = material;
                          update({
                            material: event.target.checked
                              ? {
                                  ...video,
                                  key: {
                                    color: '00ff00',
                                    similarity: 0.3,
                                    blend: 0.1,
                                  },
                                }
                              : video,
                          });
                        }}
                      />
                      Включить хромакей
                    </label>
                    {key && (
                      <>
                        <label>
                          Цвет ключа, hex без #
                          <input
                            value={key.color}
                            pattern="[0-9a-fA-F]{6}"
                            onChange={(event) =>
                              update({
                                material: {
                                  ...material,
                                  key: {
                                    ...key,
                                    color: event.target.value,
                                  },
                                },
                              })
                            }
                          />
                        </label>
                        <Field
                          label="Порог сходства, similarity (0,01–1)"
                          min={0.01}
                          max={1}
                          step={0.01}
                          value={key.similarity}
                          onChange={(similarity) =>
                            update({
                              material: {
                                ...material,
                                key: { ...key, similarity },
                              },
                            })
                          }
                        />
                        <Field
                          label="Смешивание, blend (0–1)"
                          max={1}
                          step={0.01}
                          value={key.blend}
                          onChange={(blend) =>
                            update({
                              material: {
                                ...material,
                                key: { ...key, blend },
                              },
                            })
                          }
                        />
                      </>
                    )}
                  </>
                );
              })()}
            <p>
              Канонический холст 1080 × 1920. Координаты и размеры задаются в
              отображаемых пикселях.
            </p>
            <div className="split">
              {(['x', 'y', 'width', 'height'] as const).map((key) => (
                <Field
                  key={key}
                  label={
                    { x: 'X', y: 'Y', width: 'Ширина', height: 'Высота' }[key]
                  }
                  min={key === 'width' || key === 'height' ? 1 : 0}
                  max={key === 'x' || key === 'width' ? 1080 : 1920}
                  value={value.rect[key]}
                  onChange={(next) =>
                    update({ rect: { ...value.rect, [key]: next } })
                  }
                />
              ))}
            </div>
            <label>
              Интервал
              <select
                value={value.timing.mode}
                onChange={(event) =>
                  update({
                    timing:
                      event.target.value === 'all'
                        ? { mode: 'all' }
                        : event.target.value === 'beforePunchline'
                          ? {
                              mode: 'beforePunchline',
                              durationMs: Math.min(3000, durationMs),
                            }
                          : { mode: 'interval', startMs: 0, endMs: durationMs },
                    ...(event.target.value === 'beforePunchline'
                      ? { punchlineMs: value.punchlineMs ?? sceneStartMs }
                      : {}),
                  })
                }
              >
                <option value="all">Весь выходной фрагмент</option>
                <option value="interval">Заданный интервал, мс</option>
                <option value="beforePunchline">До панчлайна</option>
              </select>
            </label>
            {value.timing.mode === 'interval' &&
              (() => {
                const timing = value.timing;
                return (
                  <div className="split">
                    <Field
                      label="Начало, мс"
                      max={durationMs}
                      value={timing.startMs}
                      onChange={(startMs) =>
                        update({ timing: { ...timing, startMs } })
                      }
                    />
                    <Field
                      label="Конец, мс"
                      min={1}
                      max={durationMs}
                      value={timing.endMs}
                      onChange={(endMs) =>
                        update({ timing: { ...timing, endMs } })
                      }
                    />
                  </div>
                );
              })()}
            {value.timing.mode === 'beforePunchline' && (
              <div className="split">
                <Field
                  label="Длительность до панчлайна, мс"
                  min={1}
                  max={durationMs}
                  value={value.timing.durationMs}
                  onChange={(durationMs) =>
                    update({ timing: { mode: 'beforePunchline', durationMs } })
                  }
                />
                <Field
                  label="Абсолютное время M (punchlineMs), мс"
                  value={value.punchlineMs ?? 0}
                  onChange={(punchlineMs) => update({ punchlineMs })}
                />
              </div>
            )}
          </>
        )}
        {value &&
          (value.material.kind === 'png' || value.material.kind === 'frame') &&
          images.some(
            ({ artifact }) => artifact.id === value.material.artifactId,
          ) && (
            <img
              alt="Выбранный PNG баннера"
              width={240}
              src={api.artifactContentUrl(value.material.artifactId)}
            />
          )}
        <details>
          <summary>Создать PNG из стоп-кадра принятого видео</summary>
          <label>
            Видео
            <select
              value={selectedFrameSource?.artifact.id ?? ''}
              onChange={(event) => {
                setFrameSource(event.target.value);
              }}
            >
              {videos.map(({ artifact, link }) => (
                <option key={link.id} value={artifact.id}>
                  {link.filename}
                </option>
              ))}
            </select>
          </label>
          <Field
            label="Абсолютное время, мс"
            value={positionMs}
            max={Math.max(0, sourceSize.durationMs - 1)}
            onChange={setPositionMs}
          />
          <p>
            Отображаемый источник {sourceSize.width} × {sourceSize.height} px.
            Обрезка измеряется в отображаемых пикселях; размер PNG ограничен
            1080 × 1920.
          </p>
          <div className="split">
            {(['x', 'y', 'width', 'height'] as const).map((key) => (
              <Field
                key={key}
                label={`Обрезка: ${{ x: 'X', y: 'Y', width: 'ширина', height: 'высота' }[key]}`}
                min={key === 'width' || key === 'height' ? 1 : 0}
                value={crop[key]}
                max={
                  key === 'x' || key === 'width'
                    ? sourceSize.width
                    : sourceSize.height
                }
                onChange={(next) => setCrop({ ...crop, [key]: next })}
              />
            ))}
          </div>
          <div className="split">
            <Field
              label="PNG ширина"
              min={1}
              max={1080}
              value={frameSize.width}
              onChange={(width) => setFrameSize({ ...frameSize, width })}
            />
            <Field
              label="PNG высота"
              min={1}
              max={1920}
              value={frameSize.height}
              onChange={(height) => setFrameSize({ ...frameSize, height })}
            />
          </div>
          <button
            type="button"
            disabled={frameBusy || !selectedFrameSource}
            onClick={() => void createFrame()}
          >
            {frameBusy ? 'Создаём PNG…' : 'Создать и выбрать PNG'}
          </button>
          {frameError && (
            <p role="alert" className="error">
              {frameError}
            </p>
          )}
          {frameResult && (
            <img
              alt="Созданный PNG баннера"
              width={
                frameResult.artifact.mediaType === 'image/png'
                  ? frameSize.width
                  : undefined
              }
              src={api.artifactContentUrl(frameResult.artifact.id)}
            />
          )}
        </details>
      </fieldset>
    </section>
  );
}

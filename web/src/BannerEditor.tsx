import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AcceptedMediaView,
  BannerFrameInput,
  BannerSettings,
  ClipFlowApi,
  WorkArtifactView,
} from './api.js';

type Props = {
  api: ClipFlowApi;
  workId: string;
  csrfToken: string;
  artifacts: WorkArtifactView[];
  onAccepted: (result: WorkArtifactView) => void;
  durationMs: number;
  value: BannerSettings | null;
  onChange: (value: BannerSettings | null) => void;
};

const number = (value: string): number => Math.round(Number(value));
function displayVideoSize(item: WorkArtifactView | undefined) {
  const probe = item?.link.metadata.probe as
    | {
        streams?: Array<{
          kind?: string;
          width?: number;
          height?: number;
          rotationDegrees?: number | null;
          sampleAspectRatio?: string | null;
        }>;
        durationMs?: number;
      }
    | undefined;
  const stream = probe?.streams?.find(
    (candidate) => candidate.kind === 'video',
  );
  const sar = stream?.sampleAspectRatio?.split(':').map(Number);
  const ratio =
    sar?.length === 2 && sar[0] > 0 && sar[1] > 0 ? sar[0] / sar[1] : 1;
  const width = Math.max(1, Math.trunc((stream?.width ?? 1080) * ratio));
  const height = stream?.height ?? 1920;
  const rotated =
    stream?.rotationDegrees === 90 || stream?.rotationDegrees === 270;
  return {
    width: rotated ? height : width,
    height: rotated ? width : height,
    durationMs: probe?.durationMs ?? 0,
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
      onChange={(event) => onChange(number(event.target.value))}
    />
  </label>
);

export function BannerEditor({
  api,
  workId,
  csrfToken,
  artifacts,
  onAccepted,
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
          link.role === 'image' &&
          (artifact.mediaType === 'image/png' ||
            link.metadata.bannerFrame !== undefined),
      ),
    [artifacts],
  );
  const videos = artifacts.filter(({ link }) => link.role === 'video');
  const selectedFrameSource =
    videos.find(({ artifact }) => artifact.id === frameSource) ?? videos[0];
  const sourceSize = displayVideoSize(selectedFrameSource);
  useEffect(() => {
    if (!selectedFrameSource) return;
    setFrameSource(selectedFrameSource.artifact.id);
    setCrop({ x: 0, y: 0, width: sourceSize.width, height: sourceSize.height });
  }, [selectedFrameSource?.artifact.id, sourceSize.width, sourceSize.height]);
  const update = (patch: Partial<BannerSettings>) =>
    onChange({
      material: value?.material ?? {
        kind: 'png',
        artifactId: images[0]?.artifact.id ?? '',
      },
      rect: value?.rect ?? { x: 0, y: 1200, width: 1080, height: 600 },
      timing: value?.timing ?? { mode: 'all' },
      ...value,
      ...patch,
    });
  async function createFrame() {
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
          sourceArtifactId: frameSource,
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
      onChange({
        material: { kind: 'frame', artifactId: result.artifact.id },
        rect: value?.rect ?? { x: 0, y: 1200, width: 1080, height: 600 },
        timing: value?.timing ?? { mode: 'all' },
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      setFrameError(
        error instanceof Error ? error.message : 'Не удалось получить PNG.',
      );
    } finally {
      if (frameRequest.current === controller) frameRequest.current = null;
      if (!controller.signal.aborted) setFrameBusy(false);
    }
  }
  return (
    <section className="banner-editor" aria-label="Баннер">
      <h4>Баннер</h4>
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
              onChange({
                material: {
                  kind,
                  artifactId: videos[0]?.artifact.id ?? '',
                  startMs: 0,
                  key: { color: '00ff00', similarity: 0.3, blend: 0.1 },
                },
                rect: value?.rect ?? {
                  x: 0,
                  y: 1200,
                  width: 1080,
                  height: 600,
                },
                timing: value?.timing ?? { mode: 'all' },
              });
            else
              onChange({
                material: { kind, artifactId: images[0]?.artifact.id ?? '' },
                rect: value?.rect ?? {
                  x: 0,
                  y: 1200,
                  width: 1080,
                  height: 600,
                },
                timing: value?.timing ?? { mode: 'all' },
              });
          }}
        >
          <option value="off">Отключён</option>
          <option value="png">PNG</option>
          <option value="frame">Стоп-кадр</option>
          <option value="video">Видео с хромакеем</option>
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
                {images.map(({ artifact, link }) => (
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
                    Цвет ключа, hex без #
                    <input
                      value={material.key.color}
                      pattern="[0-9a-fA-F]{6}"
                      onChange={(event) =>
                        update({
                          material: {
                            ...material,
                            key: { ...material.key, color: event.target.value },
                          },
                        })
                      }
                    />
                  </label>
                  <Field
                    label="Similarity (0.01–1)"
                    min={0.01}
                    max={1}
                    step={0.01}
                    value={material.key.similarity}
                    onChange={(similarity) =>
                      update({
                        material: {
                          ...material,
                          key: { ...material.key, similarity },
                        },
                      })
                    }
                  />
                  <Field
                    label="Blend (0–1)"
                    max={1}
                    step={0.01}
                    value={material.key.blend}
                    onChange={(blend) =>
                      update({
                        material: {
                          ...material,
                          key: { ...material.key, blend },
                        },
                      })
                    }
                  />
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
                label={key}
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
                      : { mode: 'interval', startMs: 0, endMs: durationMs },
                })
              }
            >
              <option value="all">Весь выходной фрагмент</option>
              <option value="interval">Заданный интервал, мс</option>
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
              const next = displayVideoSize(
                videos.find(
                  ({ artifact }) => artifact.id === event.target.value,
                ),
              );
              setCrop({ x: 0, y: 0, width: next.width, height: next.height });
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
          Обрезка измеряется в отображаемых пикселях; размер PNG ограничен 1080
          × 1920.
        </p>
        <div className="split">
          {(['x', 'y', 'width', 'height'] as const).map((key) => (
            <Field
              key={key}
              label={`crop.${key}`}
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
    </section>
  );
}

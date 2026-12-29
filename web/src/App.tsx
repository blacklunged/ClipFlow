import { useEffect, useRef, useState } from 'react';
import {
  InsertSettingsError,
  parseInsertSettings,
  resolveInsertTiming,
} from '../../src/modules/clips/composition/insert-settings.js';
import {
  CompositionLayoutError,
  createDefaultLayout,
  resolveLayoutWindow,
  validateCompositionLayout,
} from '../../src/modules/clips/composition/layout.js';
import { RENDER_PROFILES } from '../../src/modules/clips/render/clip-renderer.js';
import {
  type NormalizedMediaProbe,
  primaryVideo,
} from '../../src/modules/sources/media-probe.js';
import {
  ApiError,
  type BannerSettings,
  ClipFlowApi,
  type ClipResultView,
  formatBytes,
  type InsertSettings,
  type Mp4QualityReport,
  manualStep,
  type RenderCaptionReference,
  type RenderInput,
  type RenderProfileName,
  type RenderResultView,
  type S3ImportView,
  type SessionView,
  type TranscriptView,
  type UploadCompleteView,
  type UploadRole,
  type UploadSessionView,
  uploadPercent,
  type WorkArtifactView,
  type WorkView,
} from './api.js';
import { BannerEditor } from './BannerEditor.js';
import { CandidatePanel } from './CandidatePanel.js';
import { ClipLibraryPanel } from './ClipLibraryPanel.js';
import { CompositionEditor } from './CompositionEditor.js';
import { type CaptionMatch, captionSceneSeek } from './captions.js';
import type { CompositionVariant } from './composition.js';
import { EpisodePresetForm } from './EpisodePresetForm.js';
import {
  HighlightEditor,
  type SceneRenderSelection,
} from './HighlightEditor.js';
import { InsertEditor } from './InsertEditor.js';
import { MontagePresetForm } from './MontagePresetForm.js';
import { RemoteSourcePanel } from './RemoteSourcePanel.js';
import { TranscriptEditor } from './TranscriptEditor.js';

const api = new ClipFlowApi();
const PRIMARY_MODEL = 'moonshotai/kimi-k3.1-pro';
const FALLBACK_MODEL = 'minimax/minimax-m4';
const ECONOMY_MODEL = 'deepseek/deepseek-v4.1-flash-1214';

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'API недоступен. Повторите запрос позже.';
}

function renderErrorText(error: unknown): string {
  if (error instanceof CompositionLayoutError)
    return 'Проверьте размер и положение окна компоновки.';
  if (!(error instanceof ApiError)) return errorText(error);
  const payload = error.payload as
    | {
        field?: unknown;
        conflict?: {
          startMs?: unknown;
          boundarySourceMs?: unknown;
          cueIndex?: unknown;
          role?: unknown;
          suggestedLeadMs?: unknown;
          endMs?: unknown;
          suggestedRect?: {
            x?: unknown;
            y?: unknown;
            width?: unknown;
            height?: unknown;
          } | null;
        };
      }
    | undefined;
  if (error.code === 'CAPTION_BANNER_OVERLAP' && payload?.conflict) {
    const { startMs, endMs, suggestedRect } = payload.conflict;
    const interval = `Баннер перекрывает титры на ${String(startMs)}–${String(endMs)} мс. Титры не изменены.`;
    if (!suggestedRect)
      return `${interval} Автоматическое положение не найдено. Вручную измените прямоугольник или интервал баннера в редакторе.`;
    return `${interval} Предложенный прямоугольник: x=${String(suggestedRect.x ?? 'не указано')}, y=${String(suggestedRect.y ?? 'не указано')}, width=${String(suggestedRect.width ?? 'не указано')}, height=${String(suggestedRect.height ?? 'не указано')}.`;
  }
  if (
    error.code === 'INVALID_BANNER' ||
    error.code === 'BANNER_VIDEO_TOO_SHORT'
  )
    return `${error.code}: поле ${typeof payload?.field === 'string' ? payload.field : 'баннера'}.`;
  if (error.code === 'CAPTION_INSERT_BOUNDARY' && payload?.conflict) {
    const { cueIndex, role, boundarySourceMs, suggestedLeadMs } =
      payload.conflict;
    const cue =
      typeof cueIndex === 'number' ? `реплика ${cueIndex + 1}` : 'реплика';
    const point =
      typeof boundarySourceMs === 'number' ? ` на ${boundarySourceMs} мс` : '';
    const action =
      role === 'insert'
        ? 'Перенесите границу диапазона вставки в паузу или поправьте реплику вручную.'
        : typeof suggestedLeadMs === 'number'
          ? `Попробуйте G = ${suggestedLeadMs} мс или поправьте реплику вручную. M сохранится.`
          : 'Подберите G, чтобы стык пришёлся на паузу, или поправьте реплику вручную. M сохранится.';
    return `Стык${point} разрывает титры (${cue}). ${action}`;
  }
  if (error.code === 'INSERT_AUDIO_MISSING')
    return 'Во вставке нет звуковой дорожки. Выберите тишину явно.';
  if (error.code === 'INVALID_INSERTION')
    return insertionFieldError(payload?.field);
  if (error.code === 'BANNER_INSERTION_CONFLICT')
    return 'Баннер несовместим с рекламной вставкой в этой композиции.';
  if (error.code === 'INVALID_LAYOUT')
    return 'Проверьте параметры компоновки и фон варианта.';
  return errorText(error);
}

function insertionFieldError(field: unknown): string {
  switch (field) {
    case 'insertion.artifactId':
      return 'Выберите принятое видео для вставки.';
    case 'insertion.startMs':
    case 'insertion.endMs':
      return 'Укажите непустой диапазон внутри видео вставки.';
    case 'insertion.punchlineMs':
      return 'Укажите абсолютное время шутки M внутри сцены.';
    case 'insertion.leadMs':
      return 'Уменьшите опережение, чтобы до вставки оставалась часть сцены.';
    case 'insertion.audio':
      return 'Выберите звук вставки или тишину.';
    case 'captions.transcriptId':
      return 'Выберите редакцию титров, привязанную к исходнику сцены.';
    case 'insertion.captions':
      return 'Титры вставки доступны для диапазона исходного файла с выбранной редакцией титров.';
    default:
      return 'Проверьте параметры вставки и хромакея.';
  }
}

function captionChoice(reference: RenderCaptionReference): string {
  return JSON.stringify([reference.transcriptId, reference.revision]);
}

function clipMetadataText(metadata: Record<string, unknown>): string {
  const parts: string[] = [];
  const engine = metadata.engine as
    | { name?: unknown; version?: unknown; revision?: unknown }
    | undefined;
  if (engine?.name)
    parts.push(
      `${String(engine.name)} ${String(engine.version ?? '')} (${String(engine.revision ?? '').slice(0, 12)})`,
    );
  if (typeof metadata.model === 'string')
    parts.push(`модель ${metadata.model}`);
  if (typeof metadata.provider === 'string')
    parts.push(`провайдер ${metadata.provider}`);
  const cost = metadata.cost as { status?: string; usd?: number } | undefined;
  if (cost?.status === 'reported' && typeof cost.usd === 'number')
    parts.push(`расход $${cost.usd}`);
  else if (cost) parts.push('расход unknown');
  const bounds = metadata.boundaries as
    | { startMs?: number; endMs?: number; durationMs?: number }
    | undefined;
  if (bounds)
    parts.push(
      `границы ${Math.round((bounds.startMs ?? 0) / 1000)}–${Math.round((bounds.endMs ?? 0) / 1000)} с`,
    );
  return parts.join(' · ');
}

function RenderQuality({ quality }: { quality: Mp4QualityReport }) {
  return (
    <>
      <p>
        {quality.passed
          ? 'Техническая проверка пройдена'
          : 'Техническая проверка не пройдена'}
        {quality.observed.durationMs !== null &&
          ` · ${quality.observed.durationMs / 1000} с`}
        {quality.observed.videoCodec === 'h264' && ' · H.264'}
      </p>
      {quality.findings.length > 0 && (
        <ul>
          {quality.findings.map((finding) => (
            <li key={finding.code} className={finding.severity}>
              {finding.code === 'AUDIO_SILENT'
                ? 'Звуковая дорожка содержит тишину.'
                : finding.code === 'AUDIO_STREAM_MISSING'
                  ? 'Звуковая дорожка отсутствует.'
                  : `${finding.code} · ${finding.message}`}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function RenderForm({
  workId,
  csrfToken,
  videos,
  artifacts,
  transcriptRefreshToken,
  sceneSelection,
  onAccepted,
}: {
  workId: string;
  csrfToken: string;
  videos: WorkArtifactView[];
  artifacts: WorkArtifactView[];
  transcriptRefreshToken: number;
  sceneSelection?: SceneRenderSelection;
  onAccepted: (result: WorkArtifactView) => void;
}) {
  const [source, setSource] = useState('');
  const [start, setStart] = useState('10');
  const [end, setEnd] = useState('40');
  const [profile, setProfile] = useState<RenderProfileName>('vertical-1080-v1');
  const [transcripts, setTranscripts] = useState<TranscriptView[]>([]);
  const [variants, setVariants] = useState<CompositionVariant[]>(() => [
    {
      id: 'initial',
      name: 'Основной вариант',
      layout: createDefaultLayout('contain'),
      selected: true,
      captions: null,
    },
  ]);
  const [activeVariantId, setActiveVariantId] = useState('initial');
  const [captionLoadError, setCaptionLoadError] = useState('');
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [outputs, setOutputs] = useState<
    { variantId: string; name: string; render: RenderResultView }[]
  >([]);
  const [banner, setBanner] = useState<BannerSettings | null>(null);
  const [insertion, setInsertion] = useState<InsertSettings | null>(null);
  const [preview, setPreview] = useState<RenderResultView | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const previewVideo = useRef<HTMLVideoElement | null>(null);
  const request = useRef<AbortController | null>(null);
  const attempts = useRef(
    new Map<string, { parameters: string; key: string }>(),
  );
  const handledScene = useRef<SceneRenderSelection | undefined>(undefined);
  useEffect(() => {
    if (
      !sceneSelection ||
      handledScene.current === sceneSelection ||
      pending ||
      previewPending
    )
      return;
    handledScene.current = sceneSelection;
    setSource(sceneSelection.sourceArtifactId);
    setStart(String(sceneSelection.startMs / 1000));
    setEnd(String(sceneSelection.endMs / 1000));
    setInsertion(
      (current) =>
        current && {
          ...current,
          punchlineMs: sceneSelection.punchlineMs,
          leadMs: sceneSelection.leadMs,
          ...(current.artifactId === sceneSelection.sourceArtifactId
            ? {}
            : { captions: 'off' as const }),
        },
    );
    setPreview(null);
    setPreviewError('');
  }, [sceneSelection, pending, previewPending]);
  const rendering = pending || previewPending;
  const sourceArtifactId = videos.some(({ artifact }) => artifact.id === source)
    ? source
    : (videos[0]?.artifact.id ?? '');
  const activeVariant = variants.find(({ id }) => id === activeVariantId);
  const selectedVariants = variants.filter((variant) => variant.selected);
  const captionOptions = transcripts.map((transcript) => ({
    transcriptId: transcript.id,
    revision: transcript.revision,
  }));
  const currentCaptions = activeVariant?.captions;
  const hasPinnedEdition = Boolean(
    currentCaptions &&
      !captionOptions.some(
        (reference) =>
          captionChoice(reference) === captionChoice(currentCaptions),
      ),
  );
  if (hasPinnedEdition && currentCaptions) captionOptions.push(currentCaptions);
  const { width: canvasWidth, height: canvasHeight } = RENDER_PROFILES[profile];
  const previewInterval = preview?.metadata.bannerInterval as
    | { startMs: number; endMs: number }
    | undefined;
  const previewInsertion = preview?.metadata.insertionInterval as
    | { startMs: number; endMs: number }
    | undefined;
  const previewDuration = preview?.quality.observed.durationMs ?? 0;
  const savedInsertions = artifacts.filter(
    ({ link }) => link.role === 'clip' && link.metadata.insertion,
  );

  function invalidatePreview(): void {
    setPreview(null);
    setPreviewError('');
  }

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    let cancelled = false;
    setCaptionLoadError('');
    api
      .listTranscripts(workId)
      .then((list) => {
        if (cancelled) return;
        setTranscripts(list);
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setCaptionLoadError(errorText(loadError));
      });
    return () => {
      cancelled = true;
    };
  }, [workId, transcriptRefreshToken]);

  async function render(asPreview: boolean): Promise<void> {
    const targets = asPreview
      ? activeVariant
        ? [activeVariant]
        : []
      : selectedVariants;
    if (request.current || !sourceArtifactId || targets.length === 0) return;
    const reportError = asPreview ? setPreviewError : setError;
    const setBusy = asPreview ? setPreviewPending : setPending;
    if (asPreview) invalidatePreview();
    else setOutputs([]);
    reportError('');
    const startMs = Math.round(Number(start) * 1000);
    const endMs = Math.round(Number(end) * 1000);
    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < 0 ||
      endMs <= startMs
    ) {
      reportError('Укажите границы фрагмента. Конец должен быть позже начала.');
      return;
    }
    if (banner) {
      const { x, y, width, height } = banner.rect;
      if (
        ![x, y, width, height].every(Number.isSafeInteger) ||
        x < 0 ||
        y < 0 ||
        width < 1 ||
        height < 1 ||
        x + width > 1080 ||
        y + height > 1920
      ) {
        reportError(
          'Баннер: прямоугольник должен находиться внутри холста 1080 × 1920 px.',
        );
        return;
      }
      if (
        banner.timing.mode === 'interval' &&
        (!Number.isSafeInteger(banner.timing.startMs) ||
          !Number.isSafeInteger(banner.timing.endMs) ||
          banner.timing.startMs < 0 ||
          banner.timing.endMs <= banner.timing.startMs ||
          banner.timing.endMs > endMs - startMs)
      ) {
        reportError(
          'Баннер: интервал должен быть целым диапазоном внутри выходного фрагмента.',
        );
        return;
      }
      if (banner.timing.mode === 'beforePunchline') {
        const punchline = banner.punchlineMs;
        if (
          punchline === undefined ||
          !Number.isSafeInteger(punchline) ||
          punchline <= startMs ||
          punchline >= endMs
        ) {
          reportError('Укажите абсолютное время панчлайна внутри фрагмента.');
          return;
        }
        if (
          !Number.isSafeInteger(banner.timing.durationMs) ||
          banner.timing.durationMs < 1 ||
          banner.timing.durationMs > punchline - startMs
        ) {
          reportError(
            'Сократите длительность баннера, чтобы показ поместился до панчлайна.',
          );
          return;
        }
      }
      if (
        banner.material.kind === 'video' &&
        (!Number.isSafeInteger(banner.material.startMs) ||
          banner.material.startMs < 0 ||
          !/^[0-9a-f]{6}$/i.test(banner.material.key.color) ||
          banner.material.key.similarity < 0.01 ||
          !Number.isFinite(banner.material.key.similarity) ||
          banner.material.key.similarity > 1 ||
          banner.material.key.blend < 0 ||
          !Number.isFinite(banner.material.key.blend) ||
          banner.material.key.blend > 1)
      ) {
        reportError(
          'Баннер: проверьте абсолютное время видео, цвет и параметры хромакея.',
        );
        return;
      }
    }
    if (insertion) {
      try {
        const settings = parseInsertSettings(insertion);
        const item = videos.find(
          ({ artifact }) => artifact.id === settings.artifactId,
        );
        const probe = item?.link.metadata.probe as
          | NormalizedMediaProbe
          | undefined;
        const video = primaryVideo(probe);
        if (!video || !probe)
          throw new InsertSettingsError('insertion.artifactId');
        if (
          settings.captions === 'source' &&
          targets.some((variant) => !variant.captions)
        )
          throw new InsertSettingsError('insertion.captions');
        resolveInsertTiming(
          settings,
          { artifactId: sourceArtifactId, startMs, endMs },
          {
            durationMs: probe.durationMs ?? video.durationMs ?? 0,
            hasAudio: probe.streams.some(({ kind }) => kind === 'audio'),
          },
        );
      } catch (validation) {
        if (!(validation instanceof InsertSettingsError)) throw validation;
        reportError(
          validation.code === 'INSERT_AUDIO_MISSING'
            ? 'Во вставке нет звуковой дорожки. Выберите тишину явно.'
            : insertionFieldError(validation.field),
        );
        return;
      }
    }
    const outputProfile = asPreview
      ? ('vertical-360-preview' as const)
      : profile;
    const { width, height } = RENDER_PROFILES[outputProfile];
    let prepared: {
      variantId: string;
      name: string;
      input: RenderInput;
    }[];
    try {
      prepared = targets.map((variant) => {
        const checkedLayout = validateCompositionLayout(variant.layout);
        resolveLayoutWindow(checkedLayout, width, height);
        return {
          variantId: variant.id,
          name: variant.name,
          input: {
            sourceArtifactId,
            startMs,
            endMs,
            profile: outputProfile,
            layout: checkedLayout,
            ...(variant.captions ? { captions: variant.captions } : {}),
            ...(banner ? { banner } : {}),
            ...(insertion ? { insertion } : {}),
          },
        };
      });
    } catch (validation) {
      reportError(renderErrorText(validation));
      return;
    }
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    let currentName = prepared[0]?.name ?? '';
    try {
      for (const [index, entry] of prepared.entries()) {
        currentName = entry.name;
        if (!asPreview)
          setProgress(
            `Экспорт ${index + 1} из ${prepared.length} · ${entry.name}`,
          );
        const attemptId = `${asPreview ? 'preview' : 'final'}:${entry.variantId}`;
        const parameters = JSON.stringify(entry.input);
        const previous = attempts.current.get(attemptId);
        const key =
          previous?.parameters === parameters
            ? previous.key
            : crypto.randomUUID();
        attempts.current.set(attemptId, { parameters, key });
        const { run } = await api.renderClipBackground(
          workId,
          { ...entry.input, idempotencyKey: key },
          csrfToken,
          { signal: abort.signal },
        );
        if (abort.signal.aborted) return;
        if (run.status !== 'succeeded') {
          const failureCode =
            run.steps[0]?.latestAttempt?.failureCode ?? run.status;
          attempts.current.delete(attemptId);
          if (failureCode === 'RENDER_QUALITY_CHECK_FAILED')
            throw new Error('Экспорт не прошёл техническую проверку.');
          throw new Error(`Рендер завершился с ошибкой ${failureCode}.`);
        }
        const resultRef = run.steps[0]?.acceptedResultRef;
        if (!resultRef)
          throw new Error('Фоновый экспорт завершён без принятого файла.');
        const workArtifacts = await api.listArtifacts(workId);
        if (abort.signal.aborted) return;
        const accepted = workArtifacts.find(
          ({ artifact, link }) =>
            artifact.id === resultRef.id &&
            link.origin === 'render' &&
            link.originRef === `render:key:${key}`,
        );
        if (!accepted) throw new Error('Принятый MP4 не найден в работе.');
        const quality = accepted.link.metadata.quality as
          | Mp4QualityReport
          | undefined;
        if (!quality || accepted.link.metadata.profile !== entry.input.profile)
          throw new Error(
            'У принятого MP4 отсутствуют данные профиля или проверки.',
          );
        if (
          JSON.stringify(
            validateCompositionLayout(accepted.link.metadata.layout),
          ) !== JSON.stringify(entry.input.layout)
        )
          throw new Error('Компоновка принятого MP4 отличается от выбранной.');
        const rendered: RenderResultView = {
          ...accepted,
          reused: false,
          metadata: accepted.link.metadata,
          profile: entry.input.profile ?? 'vertical-1080-v1',
          quality,
        };
        if (asPreview) setPreview(rendered);
        else
          setOutputs((previousOutputs) => [
            ...previousOutputs.filter(
              (output) => output.variantId !== entry.variantId,
            ),
            {
              variantId: entry.variantId,
              name: entry.name,
              render: rendered,
            },
          ]);
        onAccepted(rendered);
      }
    } catch (failure) {
      if (abort.signal.aborted) return;
      reportError(
        [currentName, renderErrorText(failure)].filter(Boolean).join(' · '),
      );
    } finally {
      request.current = null;
      if (!abort.signal.aborted) {
        setBusy(false);
        setProgress('');
      }
    }
  }

  return (
    <>
      <h3 id="render-editor">Экспорт MP4 по границам</h3>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void render(false);
        }}
      >
        <label htmlFor="render-source">Видео для экспорта</label>
        <select
          id="render-source"
          value={sourceArtifactId}
          disabled={rendering || videos.length === 0}
          onChange={(event) => {
            setSource(event.target.value);
            invalidatePreview();
          }}
        >
          {videos.length === 0 && (
            <option value="">Загрузите исходное видео</option>
          )}
          {videos.map(({ artifact, link }) => (
            <option value={artifact.id} key={link.id}>
              {link.filename}
            </option>
          ))}
        </select>
        <div className="split">
          <div>
            <label htmlFor="render-start">Начало, с</label>
            <input
              id="render-start"
              type="number"
              min="0"
              step="0.001"
              required
              value={start}
              disabled={rendering}
              onChange={(event) => {
                setStart(event.target.value);
                invalidatePreview();
              }}
            />
          </div>
          <div>
            <label htmlFor="render-end">Конец, с</label>
            <input
              id="render-end"
              type="number"
              min="0.001"
              step="0.001"
              required
              value={end}
              disabled={rendering}
              onChange={(event) => {
                setEnd(event.target.value);
                invalidatePreview();
              }}
            />
          </div>
        </div>
        <label htmlFor="render-profile">Профиль экспорта</label>
        <select
          id="render-profile"
          value={profile}
          disabled={rendering}
          onChange={(event) =>
            setProfile(event.target.value as RenderProfileName)
          }
        >
          <option value="vertical-1080-v1">Вертикальный 1080 × 1920</option>
          <option value="vertical-360-preview">Вертикальный 360 × 640</option>
        </select>
        <CompositionEditor
          variants={variants}
          onChange={(next) => {
            setVariants(next);
            invalidatePreview();
          }}
          disabled={rendering}
          canvasWidth={canvasWidth}
          canvasHeight={canvasHeight}
          activeVariantId={activeVariantId}
          onActivate={(id) => {
            setActiveVariantId(id);
            invalidatePreview();
          }}
          artifacts={artifacts}
        />
        {activeVariant && (
          <>
            <label htmlFor="render-transcript">
              Титры для вшивания в активный вариант
            </label>
            <select
              id="render-transcript"
              value={currentCaptions ? captionChoice(currentCaptions) : ''}
              disabled={rendering || captionOptions.length === 0}
              onChange={(event) => {
                const choice = event.currentTarget.value;
                const captions =
                  captionOptions.find(
                    (reference) => captionChoice(reference) === choice,
                  ) ?? null;
                setVariants((current) =>
                  current.map((variant) =>
                    variant.id === activeVariant.id
                      ? { ...variant, captions }
                      : variant,
                  ),
                );
                invalidatePreview();
              }}
            >
              <option value="">Без титров</option>
              {captionOptions.map((reference) => (
                <option
                  key={captionChoice(reference)}
                  value={captionChoice(reference)}
                >
                  {reference.transcriptId} · редакция {reference.revision}
                </option>
              ))}
            </select>
          </>
        )}
        <BannerEditor
          api={api}
          workId={workId}
          csrfToken={csrfToken}
          artifacts={artifacts}
          onAccepted={onAccepted}
          disabled={rendering || insertion !== null}
          sceneStartMs={Math.round(Number(start) * 1000)}
          durationMs={Math.max(
            1,
            Math.round((Number(end) - Number(start)) * 1000),
          )}
          value={banner}
          onChange={(next) => {
            invalidatePreview();
            setBanner(next);
          }}
        />
        {artifacts.some(
          ({ link }) => link.role === 'clip' && link.metadata.banner,
        ) && (
          <label>
            Восстановить баннер из сохранённого варианта
            <select
              value=""
              disabled={rendering || insertion !== null}
              onChange={(event) => {
                const saved = artifacts.find(
                  ({ artifact }) => artifact.id === event.target.value,
                );
                const settings = saved?.link.metadata.banner;
                if (settings && typeof settings === 'object') {
                  invalidatePreview();
                  setBanner(settings as BannerSettings);
                }
              }}
            >
              <option value="">Выберите вариант…</option>
              {artifacts
                .filter(
                  ({ link }) => link.role === 'clip' && link.metadata.banner,
                )
                .map(({ artifact, link }) => (
                  <option key={link.id} value={artifact.id}>
                    {String(link.metadata.profile)} ·{' '}
                    {Number(link.metadata.startMs) / 1000}–
                    {Number(link.metadata.endMs) / 1000} с ·{' '}
                    {new Date(link.createdAt).toLocaleTimeString('ru-RU')}
                  </option>
                ))}
            </select>
          </label>
        )}
        <InsertEditor
          artifacts={videos}
          sourceArtifactId={sourceArtifactId}
          sceneStartMs={Math.round(Number(start) * 1000)}
          sceneEndMs={Math.round(Number(end) * 1000)}
          punchlineMs={
            sceneSelection?.sourceArtifactId === sourceArtifactId
              ? sceneSelection.punchlineMs
              : null
          }
          leadMs={
            sceneSelection?.sourceArtifactId === sourceArtifactId
              ? sceneSelection.leadMs
              : 0
          }
          captionsEnabled={Boolean(currentCaptions)}
          disabled={rendering || banner !== null}
          value={insertion}
          onChange={(next) => {
            invalidatePreview();
            setInsertion(next);
          }}
          onPreview={() => void render(true)}
          previewBusy={previewPending}
        />
        {savedInsertions.length > 0 && (
          <label>
            Восстановить сохранённую вставку
            <select
              value=""
              disabled={rendering || banner !== null}
              onChange={(event) => {
                const saved = savedInsertions.find(
                  ({ artifact }) => artifact.id === event.target.value,
                )?.link.metadata;
                if (!saved) return;
                const settings = parseInsertSettings(saved.insertion);
                setInsertion(settings);
                setSource(String(saved.sourceArtifactId));
                setStart(String(Number(saved.startMs) / 1000));
                setEnd(String(Number(saved.endMs) / 1000));
                if (saved.profile === 'vertical-1080-v1')
                  setProfile(saved.profile);
                invalidatePreview();
              }}
            >
              <option value="">Выберите вариант…</option>
              {savedInsertions.map(({ artifact, link }) => (
                <option key={link.id} value={artifact.id}>
                  {Number(link.metadata.startMs) / 1000}–
                  {Number(link.metadata.endMs) / 1000} с ·{' '}
                  {new Date(link.createdAt).toLocaleTimeString('ru-RU')}
                </option>
              ))}
            </select>
          </label>
        )}
        {captionLoadError && <p className="error">{captionLoadError}</p>}
        <button
          type="submit"
          disabled={
            rendering || !sourceArtifactId || selectedVariants.length === 0
          }
        >
          {pending
            ? 'Экспортируем MP4 в фоне…'
            : 'Экспортировать выбранные варианты'}
        </button>
        {pending && progress && <p role="status">{progress}</p>}
      </form>
      <button
        type="button"
        disabled={rendering || !sourceArtifactId || !activeVariant}
        onClick={() => void render(true)}
      >
        {previewPending
          ? 'Создаём предпросмотр…'
          : 'Создать предпросмотр 360 × 640'}
      </button>
      {previewError && (
        <p role="alert" className="error">
          {previewError}
        </p>
      )}
      {preview && (
        <div>
          {/* biome-ignore lint/a11y/useMediaCaption: Selected subtitles are burned into the rendered preview. */}
          <video
            ref={previewVideo}
            controls
            preload="none"
            src={api.artifactContentUrl(preview.artifact.id)}
          />
          {previewInterval && (
            <div className="actions">
              {previewInterval.startMs > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    if (previewVideo.current)
                      previewVideo.current.currentTime = Math.max(
                        0,
                        previewInterval.startMs / 1000 - 1,
                      );
                  }}
                >
                  До баннера
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (previewVideo.current)
                    previewVideo.current.currentTime =
                      (previewInterval.startMs + previewInterval.endMs) / 2000;
                }}
              >
                Интервал баннера
              </button>
              {previewInterval.endMs <= previewDuration - 1000 / 30 && (
                <button
                  type="button"
                  onClick={() => {
                    if (previewVideo.current)
                      previewVideo.current.currentTime = Math.min(
                        (previewDuration - 1000 / 30) / 1000,
                        previewInterval.endMs / 1000 + 1,
                      );
                  }}
                >
                  После баннера
                </button>
              )}
            </div>
          )}
          {previewInsertion && (
            <div className="actions">
              {[
                ['Прослушать вход во вставку', previewInsertion.startMs],
                ['Прослушать возврат к сцене', previewInsertion.endMs],
              ].map(([label, point]) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => {
                    const player = previewVideo.current;
                    if (!player) return;
                    player.currentTime = Math.max(0, Number(point) / 1000 - 1);
                    void player.play().catch(() => undefined);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <a
            className="button-link"
            href={api.artifactContentUrl(preview.artifact.id, true)}
          >
            Скачать предпросмотр
          </a>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {outputs.length > 0 && (
        <ul className="artifact-list" aria-live="polite">
          {outputs.map(({ variantId, name, render }) => (
            <li className="artifact" key={variantId}>
              <strong>{name}</strong>
              <RenderQuality quality={render.quality} />
              <a
                className="button-link"
                href={api.artifactContentUrl(render.artifact.id, true)}
              >
                Скачать MP4 · {formatBytes(render.artifact.sizeBytes)}
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

export function App() {
  const [montageMode, setMontageMode] = useState<'funny' | 'episode'>('funny');
  const [token, setToken] = useState('');
  const [session, setSession] = useState<SessionView | null>(null);
  const [title, setTitle] = useState('Новая работа');
  const [workId, setWorkId] = useState(
    () => new URLSearchParams(location.search).get('workId') ?? '',
  );
  const [work, setWork] = useState<WorkView | null>(null);
  const [operation, setOperation] = useState('manualReview');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [artifacts, setArtifacts] = useState<WorkArtifactView[]>([]);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadRole, setUploadRole] = useState<UploadRole>('video');
  const [uploadPurpose, setUploadPurpose] = useState<'clip' | 'markup'>('clip');
  const [uploadSession, setUploadSession] = useState<UploadSessionView | null>(
    null,
  );
  const [uploaded, setUploaded] = useState<UploadCompleteView | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const [s3Bucket, setS3Bucket] = useState('');
  const [s3Key, setS3Key] = useState('');
  const [s3VersionId, setS3VersionId] = useState('');
  const [s3Etag, setS3Etag] = useState('');
  const [s3Filename, setS3Filename] = useState('');
  const [s3Role, setS3Role] = useState<UploadRole>('video');
  const [s3Busy, setS3Busy] = useState(false);
  const [s3Error, setS3Error] = useState('');
  const [s3Result, setS3Result] = useState<S3ImportView | null>(null);
  const [clipSource, setClipSource] = useState('');
  const [clipModel, setClipModel] = useState(PRIMARY_MODEL);
  const [clipFallback, setClipFallback] = useState(FALLBACK_MODEL);
  const [clipIdempotencyKey, setClipIdempotencyKey] = useState<string>(() =>
    crypto.randomUUID(),
  );
  const [clipBusy, setClipBusy] = useState(false);
  const [clipError, setClipError] = useState('');
  const [clipResult, setClipResult] = useState<ClipResultView | null>(null);
  const uploadFileInputRef = useRef<HTMLInputElement | null>(null);
  const [transcriptRefreshToken, setTranscriptRefreshToken] = useState(0);
  const [sceneRenderSelection, setSceneRenderSelection] = useState<{
    workId: string;
    scene: SceneRenderSelection;
  }>();
  const [sceneSeekRequest, setSceneSeekRequest] = useState<ReturnType<
    typeof captionSceneSeek
  > | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const id = new URLSearchParams(location.search).get('workId');
    async function restore() {
      const operator = await api.currentSession(controller.signal);
      if (controller.signal.aborted) return;
      setSession(operator);
      if (!id) return;
      const [savedWork, files] = await Promise.all([
        api.getWork(id),
        api.listArtifacts(id),
      ]);
      if (controller.signal.aborted) return;
      setWork(savedWork);
      setArtifacts(files);
      setClipSource(
        files.find(({ link }) => link.role === 'video')?.artifact.id ?? '',
      );
    }
    void restore().catch(() => undefined);
    return () => controller.abort();
  }, []);

  function openCaptionMatch(match: CaptionMatch): void {
    setSceneSeekRequest((current) =>
      captionSceneSeek(match, (current?.requestId ?? 0) + 1),
    );
    document
      .getElementById('scene-editor')
      ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function resetIntake(): void {
    setArtifacts([]);
    setUploadFile(null);
    setUploadSession(null);
    setUploaded(null);
    setUploadError('');
    setS3Result(null);
    setS3Error('');
    setClipSource('');
    setClipResult(null);
    setClipError('');
  }

  async function refreshArtifacts(
    targetWorkId: string,
  ): Promise<WorkArtifactView[]> {
    const list = await api.listArtifacts(targetWorkId);
    setArtifacts(list);
    setClipSource((current) => {
      if (current && list.some((item) => item.artifact.id === current))
        return current;
      return list.find((item) => item.link.role === 'video')?.artifact.id ?? '';
    });
    return list;
  }

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setMessage('');
    try {
      await action();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  const signIn = () =>
    run(async () => {
      setSession(null);
      setWork(null);
      resetIntake();
      const next = await api.session(token);
      setSession(next);
      setToken('');
      setMessage(`Сеанс открыт для ${next.actorId}.`);
    });
  const create = () =>
    run(async () => {
      if (!session) throw new Error('Сначала откройте сеанс.');
      const next = await api.createWork(title, session.csrfToken);
      setWork(next);
      setWorkId(next.id);
      resetIntake();
      setMessage(`Работа ${next.id} создана.`);
    });
  const open = () =>
    run(async () => {
      if (!session) throw new Error('Сначала откройте сеанс.');
      setWork(null);
      resetIntake();
      const next = await api.getWork(workId);
      setWork(next);
      await refreshArtifacts(next.id);
      setMessage(`Работа ${next.id} загружена.`);
    });
  const addManual = () =>
    run(async () => {
      if (!session || !work) throw new Error('Сначала откройте работу.');
      const result = manualStep(
        work.id,
        session.actorId,
        operation,
        crypto.randomUUID(),
      );
      const next = await api.importResult(
        work.id,
        work.revision,
        result,
        session.csrfToken,
      );
      setWork(next);
      setMessage(
        `Черновик операции ${result.id} сохранён сервером. Шаг ещё не выполнен.`,
      );
    });
  const exportWork = () =>
    run(async () => {
      if (!session || !work) throw new Error('Сначала откройте работу.');
      const manifest = await api.exportWork(work.id, session.csrfToken);
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(manifest, null, 2)], {
          type: 'application/json',
        }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `${work.id}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage(`Описание работы ${work.id} выгружено.`);
    });

  const startUpload = async (): Promise<void> => {
    if (!session || !work || !uploadFile || uploadBusy) return;
    setUploadBusy(true);
    setUploadError('');
    setUploaded(null);
    setMessage('');
    let latest = uploadSession;
    try {
      const { run } = await api.uploadFileBackground(
        work.id,
        uploadFile,
        uploadRole,
        session.csrfToken,
        {
          session: latest ?? undefined,
          onSession: (next) => {
            latest = next;
            setUploadSession(next);
          },
          onProgress: (next) => {
            latest = next;
            setUploadSession(next);
          },
          onAccepted: (accepted) => {
            setMessage(
              `Файл передан. Фоновая задача ${accepted.runId} выполняется.`,
            );
          },
        },
      );
      if (run.status !== 'succeeded') {
        const failureCode =
          run.steps[0]?.latestAttempt?.failureCode ?? run.status;
        throw new Error(`Фоновая проверка файла завершилась: ${failureCode}.`);
      }
      if (!latest) throw new Error('Сеанс загрузки не найден.');
      const completedSession = await api.getUpload(work.id, latest.id);
      const artifactId =
        run.steps[0]?.acceptedResultRef?.id ?? completedSession.artifactId;
      const list = await refreshArtifacts(work.id);
      const accepted = list.find((item) => item.artifact.id === artifactId);
      if (!accepted) throw new Error('Принятый файл не найден в работе.');
      const result: UploadCompleteView = {
        session: completedSession,
        media: {
          artifact: accepted.artifact,
          link: accepted.link,
          reused: false,
          metadata: accepted.link.metadata,
        },
      };
      setUploadSession(result.session);
      setUploaded(result);
      setMessage(
        `Файл ${result.media.link.filename} принят как ${result.media.link.role} (${formatBytes(result.media.artifact.sizeBytes)}).`,
      );
    } catch (error) {
      setUploadError(errorText(error));
      if (latest) {
        try {
          setUploadSession(await api.getUpload(work.id, latest.id));
        } catch {
          /* Keep the last known progress. */
        }
      }
    } finally {
      setUploadBusy(false);
    }
  };

  const importS3 = async (): Promise<void> => {
    if (!session || !work || s3Busy) return;
    setS3Busy(true);
    setS3Error('');
    setS3Result(null);
    setMessage('');
    try {
      const result = await api.importS3(
        work.id,
        {
          bucket: s3Bucket.trim(),
          key: s3Key.trim(),
          ...(s3VersionId.trim() ? { versionId: s3VersionId.trim() } : {}),
          ...(s3Etag.trim() ? { expectedEtag: s3Etag.trim() } : {}),
          ...(s3Filename.trim() ? { filename: s3Filename.trim() } : {}),
          role: s3Role,
        },
        session.csrfToken,
      );
      setS3Result(result);
      await refreshArtifacts(work.id);
      setMessage(
        `S3-объект ${result.source.bucket}/${result.source.key} импортирован (${formatBytes(result.source.sizeBytes)}).`,
      );
    } catch (error) {
      setS3Error(errorText(error));
    } finally {
      setS3Busy(false);
    }
  };

  const runClip = async (): Promise<void> => {
    if (!session || !work || clipBusy) return;
    setClipBusy(true);
    setClipError('');
    setClipResult(null);
    setMessage('');
    try {
      const result = await api.runClip(
        work.id,
        {
          sourceArtifactId: clipSource,
          model: clipModel,
          ...(clipFallback ? { fallbackModel: clipFallback } : {}),
          ...(clipIdempotencyKey.trim()
            ? { idempotencyKey: clipIdempotencyKey.trim() }
            : {}),
        },
        session.csrfToken,
      );
      setClipResult(result);
      await refreshArtifacts(work.id);
      setMessage(
        `clipyyy вернул ${result.link.filename}; модель ${result.model}, провайдер ${result.provider}.`,
      );
    } catch (error) {
      setClipError(errorText(error));
    } finally {
      setClipBusy(false);
    }
  };

  const progress = uploadSession ? uploadPercent(uploadSession) : 0;
  const missing = uploadSession?.missingChunks ?? [];
  const missingText = uploadSession
    ? missing.length
      ? `${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ` и ещё ${missing.length - 12}` : ''}`
      : 'нет'
    : '—';
  const videoArtifacts = artifacts.filter((item) => item.link.role === 'video');
  const markupArtifacts = artifacts.filter((item) =>
    ['video', 'clip'].includes(item.link.role),
  );

  function showMontageWork(target: WorkView): void {
    setWorkId(target.id);
    void run(async () => {
      setWork(null);
      resetIntake();
      setWork(await api.getWork(target.id));
      await refreshArtifacts(target.id);
      setTranscriptRefreshToken((current) => current + 1);
      setMessage(`Работа ${target.id} загружена.`);
    });
  }

  return (
    <main className="shell">
      <header className="topbar">
        <a href="/media">
          <strong>ClipFlow</strong>
        </a>
        <span className="badge">Карточка работы · Stage A</span>
      </header>
      <section className="heading">
        <h1>Монтаж видео</h1>
        {!session && <p>Откройте сеанс, чтобы собрать ролик по пресету.</p>}
      </section>
      {session && (
        <div>
          <label htmlFor="montage-mode">Режим монтажа</label>
          <select
            id="montage-mode"
            value={montageMode}
            onChange={(event) =>
              setMontageMode(
                event.target.value === 'episode' ? 'episode' : 'funny',
              )
            }
          >
            <option value="funny">Смешные видео целиком</option>
            <option value="episode">Сериалы и стендап</option>
          </select>
          <div hidden={montageMode !== 'funny'}>
            <MontagePresetForm
              key={session.csrfToken}
              api={api}
              csrfToken={session.csrfToken}
              formatError={renderErrorText}
              showWork={showMontageWork}
            />
          </div>
          <div hidden={montageMode !== 'episode'}>
            <EpisodePresetForm
              key={session.csrfToken}
              api={api}
              csrfToken={session.csrfToken}
              openWork={work}
              artifacts={artifacts}
              formatError={renderErrorText}
              showWork={showMontageWork}
            />
          </div>
        </div>
      )}
      <div className="columns">
        <section className="panel">
          <h2>Сеанс и работа</h2>
          <label htmlFor="token">Токен оператора</label>
          <input
            id="token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          <button type="button" disabled={busy || !token} onClick={signIn}>
            Открыть сеанс
          </button>
          <p>Оператор: {session?.actorId ?? 'нет сеанса'}</p>
          <label htmlFor="title">Название новой работы</label>
          <input
            id="title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <button
            type="button"
            disabled={busy || !session || !title.trim()}
            onClick={create}
          >
            Создать работу
          </button>
          <label htmlFor="work-id">ID работы</label>
          <input
            id="work-id"
            value={workId}
            onChange={(event) => {
              setWorkId(event.target.value);
              setWork(null);
            }}
          />
          <button
            type="button"
            disabled={busy || !session || !workId.trim()}
            onClick={open}
          >
            Открыть работу
          </button>
        </section>
        <section className="panel">
          <h2>Операция</h2>
          <p>
            <strong>Входы:</strong>{' '}
            {work
              ? `${work.title} · редакция ${work.revision}`
              : 'работа не открыта'}
          </p>
          <p>
            <strong>Ручные записи:</strong> {work?.results.length ?? 0}
          </p>
          <p className="warning">
            Ручной маршрут открыт отдельно от автоматического clipyyy и не
            требует ASR.
          </p>
          <label htmlFor="operation">Название ручной операции</label>
          <input
            id="operation"
            value={operation}
            onChange={(event) => setOperation(event.target.value)}
          />
          <div className="actions">
            <button type="button" disabled={busy || !work} onClick={addManual}>
              Сохранить черновик
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                setMessage(
                  'Автоматический запуск находится в блоке clipyyy ниже.',
                )
              }
            >
              Выполнить
            </button>
            <button type="button" disabled={busy || !work} onClick={exportWork}>
              Экспортировать
            </button>
          </div>
          <p className="status" role="status">
            {message}
          </p>
        </section>
      </div>
      <section className="panel intake-panel">
        <h2>Приём источника</h2>
        <p className="meta">
          Направление: с компьютера или S3 · выбранный режим:{' '}
          {uploadPurpose === 'clip'
            ? 'короткий файл целиком'
            : 'полный ролик для разметки'}
        </p>
        <div className="split">
          <div>
            <h3>С компьютера</h3>
            <fieldset className="radio-row">
              <legend>Назначение</legend>
              <label>
                <input
                  type="radio"
                  name="upload-purpose"
                  checked={uploadPurpose === 'clip'}
                  onChange={() => {
                    setUploadPurpose('clip');
                    setUploadRole('video');
                    setUploadSession(null);
                    setUploadError('');
                  }}
                  disabled={uploadBusy}
                />{' '}
                Короткий файл целиком
              </label>
              <label>
                <input
                  type="radio"
                  name="upload-purpose"
                  checked={uploadPurpose === 'markup'}
                  onChange={() => {
                    setUploadPurpose('markup');
                    setUploadSession(null);
                    setUploadError('');
                  }}
                  disabled={uploadBusy}
                />{' '}
                Полный ролик для разметки
              </label>
            </fieldset>
            <label htmlFor="upload-file">
              {uploadPurpose === 'clip'
                ? 'Короткий файл целиком'
                : 'Полный файл'}
            </label>
            <input
              id="upload-file"
              type="file"
              ref={uploadFileInputRef}
              disabled={uploadBusy || !work}
              onChange={(event) => {
                const selected = event.target.files?.[0] ?? null;
                setUploadFile(selected);
                setUploaded(null);
                setUploadError('');
                if (
                  !selected ||
                  !uploadSession ||
                  uploadSession.filename !== selected.name ||
                  uploadSession.sizeBytes !== selected.size ||
                  uploadSession.role !== uploadRole
                )
                  setUploadSession(null);
              }}
            />
            <label htmlFor="upload-role">Роль файла</label>
            <select
              id="upload-role"
              value={uploadRole}
              disabled={uploadBusy}
              onChange={(event) => {
                setUploadRole(event.target.value as UploadRole);
                setUploadSession(null);
                setUploadError('');
              }}
            >
              <option value="video">Видео</option>
              <option value="audio" disabled={uploadPurpose === 'clip'}>
                Аудио
              </option>
              <option value="image" disabled={uploadPurpose === 'clip'}>
                Изображение
              </option>
            </select>
            <p>
              <strong>Направление:</strong>{' '}
              {uploadPurpose === 'clip'
                ? 'короткий фрагмент для clipyyy'
                : 'полный тестовый ролик для разметки'}
            </p>
            <p>
              <strong>Файл:</strong>{' '}
              {uploadFile
                ? `${uploadFile.name} · ${formatBytes(uploadFile.size)}`
                : 'не выбран'}
            </p>
            <p>
              <strong>Прогресс:</strong> {progress}% ·{' '}
              {uploadSession
                ? `${formatBytes(uploadSession.receivedBytes)} / ${formatBytes(uploadSession.sizeBytes)}`
                : '—'}
            </p>
            <progress max={100} value={progress} />
            <p>
              <strong>Части:</strong>{' '}
              {uploadSession
                ? `${uploadSession.totalChunks - missing.length}/${uploadSession.totalChunks}`
                : '—'}{' '}
              · недостающие: {missingText}
            </p>
            <div className="actions">
              <button
                type="button"
                disabled={uploadBusy || !work || !uploadFile}
                onClick={() => void startUpload()}
              >
                {uploadBusy
                  ? 'Передача…'
                  : uploadSession && uploadSession.receivedBytes > 0
                    ? 'Продолжить или повторить'
                    : 'Загрузить файл'}
              </button>
            </div>
            {uploadError && <p className="error">{uploadError}</p>}
            {uploaded && (
              <p className="status">
                {uploadPurpose === 'clip'
                  ? 'Короткий файл принят целиком и готов для clipyyy.'
                  : 'Полный ролик принят и доступен для разметки.'}{' '}
                {uploaded.media.link.filename} · Artifact{' '}
                {uploaded.media.artifact.id}.{' '}
                <a
                  href={api.artifactContentUrl(uploaded.media.artifact.id)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Проверить файл
                </a>
              </p>
            )}
          </div>
          <div>
            <h3>Импорт из S3</h3>
            <label htmlFor="s3-bucket">Bucket</label>
            <input
              id="s3-bucket"
              value={s3Bucket}
              onChange={(event) => setS3Bucket(event.target.value)}
              placeholder="media"
            />
            <label htmlFor="s3-key">Key</label>
            <input
              id="s3-key"
              value={s3Key}
              onChange={(event) => setS3Key(event.target.value)}
              placeholder="sources/interview.mp4"
            />
            <label htmlFor="s3-role">Роль</label>
            <select
              id="s3-role"
              value={s3Role}
              onChange={(event) => setS3Role(event.target.value as UploadRole)}
            >
              <option value="video">Видео</option>
              <option value="audio">Аудио</option>
              <option value="image">Изображение</option>
            </select>
            <label htmlFor="s3-version">Version ID (необязательно)</label>
            <input
              id="s3-version"
              value={s3VersionId}
              onChange={(event) => setS3VersionId(event.target.value)}
            />
            <label htmlFor="s3-etag">Ожидаемый ETag (необязательно)</label>
            <input
              id="s3-etag"
              value={s3Etag}
              onChange={(event) => setS3Etag(event.target.value)}
            />
            <label htmlFor="s3-filename">Имя файла (необязательно)</label>
            <input
              id="s3-filename"
              value={s3Filename}
              onChange={(event) => setS3Filename(event.target.value)}
            />
            <div className="actions">
              <button
                type="button"
                disabled={s3Busy || !work || !s3Bucket.trim() || !s3Key.trim()}
                onClick={() => void importS3()}
              >
                {s3Busy ? 'Импорт…' : 'Импортировать объект'}
              </button>
            </div>
            {s3Error && <p className="error">{s3Error}</p>}
            {s3Result && (
              <p className="status">
                Принято из S3: {s3Result.link.filename} · версия{' '}
                {s3Result.source.versionId ?? 'без версии'} · Artifact{' '}
                {s3Result.artifact.id}.{' '}
                <a
                  href={api.artifactContentUrl(s3Result.artifact.id)}
                  target="_blank"
                  rel="noreferrer"
                >
                  Открыть
                </a>
              </p>
            )}
          </div>
        </div>
      </section>
      {work && session && (
        <RemoteSourcePanel
          key={work.id}
          workId={work.id}
          csrfToken={session.csrfToken}
          onLocalFileRequest={() => uploadFileInputRef.current?.click()}
          onAccepted={() => {
            void refreshArtifacts(work.id).catch((error: unknown) =>
              setMessage(errorText(error)),
            );
          }}
        />
      )}
      {work && session && (
        <ClipLibraryPanel
          key={work.id}
          api={api}
          workId={work.id}
          csrfToken={session.csrfToken}
        />
      )}
      <section className="panel artifacts-panel">
        <h2>Артефакты и автоматический клип</h2>
        <p>
          <strong>Принятые файлы:</strong> {artifacts.length}
        </p>
        {artifacts.length === 0 ? (
          <p className="meta">
            В карточке пока нет принятых файлов. Загрузите короткий файл или
            импортируйте объект S3.
          </p>
        ) : (
          <div className="artifact-list">
            {artifacts.map(({ artifact, link }) => {
              const details = clipMetadataText(link.metadata);
              return (
                <article className="artifact" key={link.id}>
                  <div>
                    <strong>{link.filename}</strong>{' '}
                    <span className="badge">
                      {link.role} · {link.origin}
                    </span>
                  </div>
                  <p className="meta">
                    {formatBytes(artifact.sizeBytes)} ·{' '}
                    {artifact.mediaType ?? 'application/octet-stream'} · sha256{' '}
                    {artifact.sha256.slice(0, 12)}…
                  </p>
                  {details && <p className="meta">{details}</p>}
                  <div className="actions">
                    <a
                      className="button-link"
                      href={api.artifactContentUrl(artifact.id)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Просмотр
                    </a>
                    <a
                      className="button-link"
                      href={api.artifactContentUrl(artifact.id, true)}
                    >
                      Скачать
                    </a>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {work && session && (
          <>
            <hr />
            <RenderForm
              key={work.id}
              workId={work.id}
              csrfToken={session.csrfToken}
              videos={videoArtifacts}
              artifacts={artifacts}
              transcriptRefreshToken={transcriptRefreshToken}
              sceneSelection={
                sceneRenderSelection?.workId === work.id
                  ? sceneRenderSelection.scene
                  : undefined
              }
              onAccepted={(result) =>
                setArtifacts((current) =>
                  current.some(({ link }) => link.id === result.link.id)
                    ? current
                    : [
                        ...current,
                        { artifact: result.artifact, link: result.link },
                      ],
                )
              }
            />
          </>
        )}
        <hr />
        <h3>Запуск clipyyy</h3>
        <label htmlFor="clip-source">Исходное видео</label>
        <select
          id="clip-source"
          value={clipSource}
          disabled={clipBusy || videoArtifacts.length === 0}
          onChange={(event) => setClipSource(event.target.value)}
        >
          {videoArtifacts.length === 0 ? (
            <option value="">Сначала загрузите видео</option>
          ) : (
            videoArtifacts.map((item) => (
              <option key={item.artifact.id} value={item.artifact.id}>
                {item.link.filename} · {item.artifact.id.slice(0, 12)}
              </option>
            ))
          )}
        </select>
        <div className="split">
          <div>
            <label htmlFor="clip-model">Модель</label>
            <select
              id="clip-model"
              value={clipModel}
              disabled={clipBusy}
              onChange={(event) => setClipModel(event.target.value)}
            >
              <option value={PRIMARY_MODEL}>{PRIMARY_MODEL}</option>
              <option value={ECONOMY_MODEL}>{ECONOMY_MODEL}</option>
            </select>
          </div>
          <div>
            <label htmlFor="clip-fallback">Fallback</label>
            <select
              id="clip-fallback"
              value={clipFallback}
              disabled={clipBusy}
              onChange={(event) => setClipFallback(event.target.value)}
            >
              <option value="">Без fallback</option>
              <option value={FALLBACK_MODEL}>{FALLBACK_MODEL}</option>
              <option value={ECONOMY_MODEL}>{ECONOMY_MODEL}</option>
            </select>
          </div>
        </div>
        <label htmlFor="clip-key">Ключ идемпотентности</label>
        <input
          id="clip-key"
          value={clipIdempotencyKey}
          onChange={(event) => setClipIdempotencyKey(event.target.value)}
        />
        <div className="actions">
          <button
            type="button"
            disabled={clipBusy || !work || !clipSource}
            onClick={() => void runClip()}
          >
            {clipBusy ? 'clipyyy работает…' : 'Запустить clipyyy'}
          </button>
          <button
            type="button"
            disabled={clipBusy}
            onClick={() => setClipIdempotencyKey(crypto.randomUUID())}
          >
            Новый ключ
          </button>
        </div>
        {clipError && <p className="error">{clipError}</p>}
        {clipResult && (
          <div className="status">
            <p>
              <strong>Результат:</strong> {clipResult.link.filename} · Artifact{' '}
              {clipResult.artifact.id} ·{' '}
              {clipResult.reused ? 'повтор' : 'новый'}
            </p>
            <p>
              <strong>Движок:</strong> {clipResult.engine.name}{' '}
              {clipResult.engine.version} · ревизия{' '}
              {clipResult.engine.revision.slice(0, 12)} · run{' '}
              {clipResult.runId ?? 'из кэша'}
            </p>
            <p>
              <strong>Модель:</strong> запрошена {clipResult.requestedModel},
              использована {clipResult.model} · провайдер {clipResult.provider}{' '}
              · расход{' '}
              {clipResult.cost.status === 'reported'
                ? `$${clipResult.cost.usd}`
                : 'unknown'}
            </p>
            <p>
              <strong>Просмотр:</strong>{' '}
              <a
                href={api.artifactContentUrl(clipResult.artifact.id)}
                target="_blank"
                rel="noreferrer"
              >
                открыть MP4
              </a>{' '}
              ·{' '}
              <a href={api.artifactContentUrl(clipResult.artifact.id, true)}>
                скачать
              </a>
            </p>
          </div>
        )}
      </section>
      {work && session && (
        <CandidatePanel
          key={`candidates-${work.id}`}
          api={api}
          workId={work.id}
          csrfToken={session.csrfToken}
          videos={videoArtifacts}
          onAccepted={(result) =>
            setArtifacts((current) =>
              current.some(({ link }) => link.id === result.link.id)
                ? current
                : [
                    ...current,
                    { artifact: result.artifact, link: result.link },
                  ],
            )
          }
        />
      )}
      {work && session && (
        <section className="panel captions-panel">
          <h2>Реплики и титры</h2>
          <p className="meta">
            Импорт SRT, VTT и JSON без ASR. Правка создаёт новую редакцию,
            прежняя остаётся в истории.
          </p>
          <TranscriptEditor
            key={work.id}
            workId={work.id}
            csrfToken={session.csrfToken}
            artifacts={artifacts}
            onChanged={() =>
              setTranscriptRefreshToken((current) => current + 1)
            }
            onSeek={openCaptionMatch}
          />
        </section>
      )}
      {work && session && (
        <section id="scene-editor" className="panel highlights-panel">
          <h2>Разметка сцен</h2>
          <p className="meta">
            S/M/E в абсолютном времени источника. I/M/O работают вне полей
            ввода; точные кадры приходят с сервера.
          </p>
          <HighlightEditor
            key={work.id}
            workId={work.id}
            csrfToken={session.csrfToken}
            videos={markupArtifacts}
            seekRequest={sceneSeekRequest}
            onRenderSelection={(scene) => {
              setSceneRenderSelection({ workId: work.id, scene });
              document
                .getElementById('render-editor')
                ?.scrollIntoView({ block: 'start' });
            }}
          />
        </section>
      )}
    </main>
  );
}

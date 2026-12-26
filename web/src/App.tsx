import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  CompositionLayoutError,
  createDefaultLayout,
  resolveLayoutWindow,
  validateCompositionLayout,
} from '../../src/modules/clips/composition/layout.js';
import { RENDER_PROFILES } from '../../src/modules/clips/render/clip-renderer.js';
import {
  ClipFlowApi,
  type ClipResultView,
  formatBytes,
  type Mp4QualityReport,
  manualStep,
  type RenderCaptionReference,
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
import { CompositionEditor } from './CompositionEditor.js';
import { type CaptionMatch, captionSceneSeek } from './captions.js';
import type { CompositionVariant } from './composition.js';
import { HighlightEditor } from './HighlightEditor.js';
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

function captionChoice(reference: RenderCaptionReference): string {
  return JSON.stringify([reference.transcriptId, reference.revision]);
}

function RenderForm({
  workId,
  csrfToken,
  videos,
  transcriptRefreshToken,
  onAccepted,
}: {
  workId: string;
  csrfToken: string;
  videos: WorkArtifactView[];
  transcriptRefreshToken: number;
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
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [outputs, setOutputs] = useState<
    { variantId: string; name: string; render: RenderResultView }[]
  >([]);
  const request = useRef<AbortController | null>(null);
  const attempts = useRef(
    new Map<string, { parameters: string; key: string }>(),
  );
  const pending = progress !== '';
  const sourceArtifactId = videos.some(({ artifact }) => artifact.id === source)
    ? source
    : (videos[0]?.artifact.id ?? '');
  const active = variants.find(({ id }) => id === activeVariantId);
  const selected = variants.filter((variant) => variant.selected);
  const { width, height } = RENDER_PROFILES[profile];
  const captionOptions = transcripts.map((transcript) => ({
    transcriptId: transcript.id,
    revision: transcript.revision,
  }));
  const currentCaptions = active?.captions;
  const hasPinnedEdition =
    currentCaptions &&
    !captionOptions.some(
      (reference) =>
        captionChoice(reference) === captionChoice(currentCaptions),
    );
  if (hasPinnedEdition) captionOptions.push(currentCaptions);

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

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (request.current || !sourceArtifactId || !selected.length) return;
    setError('');
    const startMs = Math.round(Number(start) * 1000);
    const endMs = Math.round(Number(end) * 1000);
    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < 0 ||
      endMs <= startMs
    ) {
      setError('Укажите границы фрагмента. Конец должен быть позже начала.');
      return;
    }

    const abort = new AbortController();
    let currentName = '';
    try {
      const exports = selected.map(({ id, name, layout, captions }) => {
        currentName = name;
        const checkedLayout = validateCompositionLayout(layout);
        resolveLayoutWindow(checkedLayout, width, height);
        return {
          id,
          name,
          input: {
            sourceArtifactId,
            startMs,
            endMs,
            profile,
            layout: checkedLayout,
            ...(captions ? { captions } : {}),
          },
        };
      });
      request.current = abort;
      for (const [index, { id, name, input }] of exports.entries()) {
        currentName = name;
        setProgress(`Экспорт ${index + 1} из ${exports.length} · ${name}`);
        const parameters = JSON.stringify(input);
        const previous = attempts.current.get(id);
        const key =
          previous?.parameters === parameters
            ? previous.key
            : crypto.randomUUID();
        attempts.current.set(id, { parameters, key });
        const { run } = await api.renderClipBackground(
          workId,
          { ...input, idempotencyKey: key },
          csrfToken,
          { signal: abort.signal },
        );
        if (abort.signal.aborted) return;
        if (run.status !== 'succeeded') {
          const failureCode =
            run.steps[0]?.latestAttempt?.failureCode ?? run.status;
          attempts.current.delete(id);
          if (failureCode === 'RENDER_QUALITY_CHECK_FAILED')
            throw new Error('Экспорт не прошёл техническую проверку.');
          throw new Error(
            `Фоновый экспорт завершился с ошибкой ${failureCode}.`,
          );
        }
        const resultRef = run.steps[0]?.acceptedResultRef;
        if (!resultRef)
          throw new Error('Фоновый экспорт завершён без принятого файла.');
        const artifacts = await api.listArtifacts(workId);
        if (abort.signal.aborted) return;
        const accepted = artifacts.find(
          ({ artifact, link }) =>
            artifact.id === resultRef.id &&
            link.origin === 'render' &&
            link.originRef === `render:key:${key}`,
        );
        if (!accepted) throw new Error('Принятый MP4 не найден в работе.');
        const quality = accepted.link.metadata.quality as
          | Mp4QualityReport
          | undefined;
        if (!quality || accepted.link.metadata.profile !== input.profile)
          throw new Error(
            'У принятого MP4 отсутствуют данные профиля или проверки.',
          );
        if (
          JSON.stringify(
            validateCompositionLayout(accepted.link.metadata.layout),
          ) !== JSON.stringify(input.layout)
        )
          throw new Error('Компоновка принятого MP4 отличается от выбранной.');
        const render: RenderResultView = {
          ...accepted,
          reused: false,
          metadata: accepted.link.metadata,
          profile: input.profile,
          quality,
        };
        setOutputs((previousOutputs) => [
          ...previousOutputs.filter((output) => output.variantId !== id),
          { variantId: id, name, render },
        ]);
        onAccepted(render);
      }
    } catch (failure) {
      if (!abort.signal.aborted) {
        const description =
          failure instanceof CompositionLayoutError
            ? 'Проверьте размер и положение окна компоновки.'
            : errorText(failure);
        setError([currentName, description].filter(Boolean).join(' · '));
      }
    } finally {
      request.current = null;
      if (!abort.signal.aborted) setProgress('');
    }
  }

  return (
    <>
      <h3>Экспорт MP4 по границам</h3>
      <form onSubmit={(event) => void submit(event)}>
        <label htmlFor="render-source">Видео для экспорта</label>
        <select
          id="render-source"
          value={sourceArtifactId}
          disabled={pending || videos.length === 0}
          onChange={(event) => setSource(event.target.value)}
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
              disabled={pending}
              onChange={(event) => setStart(event.target.value)}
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
              disabled={pending}
              onChange={(event) => setEnd(event.target.value)}
            />
          </div>
        </div>
        <label htmlFor="render-profile">Профиль экспорта</label>
        <select
          id="render-profile"
          value={profile}
          disabled={pending}
          onChange={(event) =>
            setProfile(event.target.value as RenderProfileName)
          }
        >
          <option value="vertical-1080-v1">Вертикальный 1080 × 1920</option>
          <option value="vertical-360-preview">Вертикальный 360 × 640</option>
        </select>
        <CompositionEditor
          variants={variants}
          onChange={setVariants}
          disabled={pending}
          canvasWidth={width}
          canvasHeight={height}
          activeVariantId={activeVariantId}
          onActivate={setActiveVariantId}
        />
        {active && (
          <>
            <label htmlFor="render-transcript">
              Титры для вшивания в вариант
            </label>
            <select
              id="render-transcript"
              value={currentCaptions ? captionChoice(currentCaptions) : ''}
              disabled={pending}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const captions =
                  captionOptions.find(
                    (reference) => captionChoice(reference) === value,
                  ) ?? null;
                setVariants((current) =>
                  current.map((variant) =>
                    variant.id === active.id
                      ? { ...variant, captions }
                      : variant,
                  ),
                );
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
        {captionLoadError && <p className="error">{captionLoadError}</p>}
        <button
          type="submit"
          disabled={pending || !sourceArtifactId || !selected.length}
        >
          Экспортировать выбранные варианты
        </button>
        {pending && <p role="status">{progress}</p>}
      </form>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {outputs.length > 0 && (
        <ul className="artifact-list" aria-live="polite">
          {outputs.map(({ name, render }) => (
            <li className="artifact" key={render.link.id}>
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
  const [token, setToken] = useState('');
  const [session, setSession] = useState<SessionView | null>(null);
  const [title, setTitle] = useState('Новая работа');
  const [workId, setWorkId] = useState('');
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
  const [sceneSeekRequest, setSceneSeekRequest] = useState<ReturnType<
    typeof captionSceneSeek
  > | null>(null);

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

  return (
    <main className="shell">
      <header className="topbar">
        <strong>ClipFlow</strong>
        <span className="badge">Карточка работы · Stage A</span>
      </header>
      <section className="heading">
        <h1>Приём источника и автоматический клип</h1>
        <p>
          Откройте сеанс и работу, чтобы загрузить файл с компьютера или из S3,
          сохранить ручной черновик и запустить clipyyy.
        </p>
      </section>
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
              transcriptRefreshToken={transcriptRefreshToken}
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
          />
        </section>
      )}
    </main>
  );
}

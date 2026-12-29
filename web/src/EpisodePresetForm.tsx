import { type FormEvent, useRef, useState } from 'react';
import {
  ApiError,
  type ClipFlowApi,
  type EpisodeSelectionInput,
  type HighlightSceneView,
  type TranscriptView,
  type WorkArtifactView,
  type WorkView,
} from './api.js';
import { candidateRenderInput } from './candidates.js';
import { formatTimecodeMs } from './highlights.js';
import {
  buildCircleLayout,
  buildEpisodeMidroll,
  EPISODE_MONTAGE_PRESET,
  episodeMidrollPoint,
} from './montage-presets.js';
import { MontageRun } from './montage-run.js';

interface Props {
  api: ClipFlowApi;
  csrfToken: string;
  openWork: WorkView | null;
  artifacts: WorkArtifactView[];
  showWork: (work: WorkView) => void;
  formatError: (failure: unknown) => string;
}

const ANALYSIS_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const preset = EPISODE_MONTAGE_PRESET;

interface SceneOutput {
  sceneId: string;
  artifact?: WorkArtifactView;
  error?: string;
}

export function EpisodePresetForm({
  api,
  csrfToken,
  openWork,
  artifacts,
  showWork,
  formatError,
}: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [acceptedId, setAcceptedId] = useState('');
  const [srt, setSrt] = useState<File | null>(null);
  const [genre, setGenre] = useState<EpisodeSelectionInput['genre']>('series');
  const [count, setCount] = useState(String(preset.defaults.series.count));
  const [minimum, setMinimum] = useState(
    String(preset.defaults.series.minSeconds),
  );
  const [maximum, setMaximum] = useState(
    String(preset.defaults.series.maxSeconds),
  );
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [work, setWork] = useState<WorkView>();
  const [scenes, setScenes] = useState<HighlightSceneView[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [captions, setCaptions] = useState<TranscriptView>();
  const [layoutMode, setLayoutMode] = useState<'cover' | 'circle'>('cover');
  const [backgroundKind, setBackgroundKind] = useState<'image' | 'video'>(
    'image',
  );
  const [backgroundFile, setBackgroundFile] = useState<File | null>(null);
  const [midrollEnabled, setMidrollEnabled] = useState(false);
  const [midrollFile, setMidrollFile] = useState<File | null>(null);
  const [midrollTimes, setMidrollTimes] = useState<Record<string, string>>({});
  const [outputs, setOutputs] = useState<SceneOutput[]>([]);
  const [preview, setPreview] = useState<WorkArtifactView>();
  const sourceInput = useRef<HTMLInputElement>(null);
  const attempt = useRef<MontageRun | null>(null);
  const selection = useRef<{ fingerprint: string; key: string } | null>(null);
  const videos = openWork
    ? artifacts.filter(
        ({ link }) => link.workId === openWork.id && link.role === 'video',
      )
    : [];
  const accepted = videos.find(({ artifact }) => artifact.id === acceptedId);

  function resetSource(): void {
    attempt.current = null;
    selection.current = null;
    setWork(undefined);
    setCaptions(undefined);
    setScenes([]);
    setSelected(new Set());
    setMidrollTimes({});
    setOutputs([]);
    setPreview(undefined);
    setError('');
    setProgress('');
  }

  async function upload(
    target: WorkView,
    slot: string,
    media: File,
    role: 'image' | 'video' = 'video',
  ): Promise<WorkArtifactView> {
    if (!attempt.current) throw new Error('Сначала выберите исходник.');
    setProgress(`Загрузка «${media.name}»…`);
    return attempt.current.upload(
      api,
      target.id,
      csrfToken,
      slot,
      media,
      role,
      (percent) => setProgress(`Загрузка «${media.name}» · ${percent}%`),
    );
  }

  async function analyse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ((!file && !accepted) || busy) return;
    if (Number(maximum) < Number(minimum) + 5) {
      setError('Максимум должен быть больше минимума хотя бы на 5 секунд.');
      return;
    }
    setBusy(true);
    setError('');
    setProgress('Подготовка работы…');
    try {
      const current = attempt.current ?? new MontageRun();
      attempt.current = current;
      const target =
        current.work ??
        (accepted && openWork
          ? openWork
          : await api.createWork(file?.name ?? preset.title, csrfToken));
      current.work = target;
      setWork(target);
      const source =
        accepted ?? (file ? await upload(target, 'source', file) : undefined);
      if (!source) throw new Error('Исходное видео не найдено.');
      setProgress(
        srt ? 'Импорт расшифровки…' : 'Распознавание исходника целиком…',
      );
      const reference = await current.captions(
        api,
        target.id,
        csrfToken,
        source,
        srt,
        ANALYSIS_TIMEOUT_MS,
      );
      if (!reference)
        throw new Error('В исходнике не обнаружена речь для отбора сцен.');
      const transcriptVersion = await api.getTranscript(
        target.id,
        reference.transcriptId,
        reference.revision,
      );
      setCaptions(transcriptVersion);
      const input: EpisodeSelectionInput = {
        ...reference,
        sourceArtifactId: source.artifact.id,
        genre,
        framing: preset.framing,
        count: Number(count),
        minSeconds: Number(minimum),
        maxSeconds: Number(maximum),
      };
      const fingerprint = JSON.stringify(input);
      const key =
        selection.current?.fingerprint === fingerprint
          ? selection.current.key
          : crypto.randomUUID();
      selection.current = { fingerprint, key };
      setProgress('Clipyyy ищет сцены и рассчитывает кадрирование…');
      const queued = await api.queueEpisodeSelection(
        target.id,
        input,
        csrfToken,
        key,
      );
      const run = await api.waitForRun(queued.runId, {
        pollIntervalMs: 2000,
        timeoutMs: ANALYSIS_TIMEOUT_MS,
      });
      const failureCode = run.steps[0]?.latestAttempt?.failureCode;
      if (
        run.status !== 'succeeded' &&
        failureCode !== 'EPISODE_SCENES_ALREADY_SAVED'
      ) {
        selection.current = null;
        if (failureCode === 'EPISODE_MODEL_UNAVAILABLE')
          throw new Error(
            'Модель clipyyy недоступна. Проверьте настройку OpenRouter.',
          );
        throw new Error(
          `Отбор завершился с ошибкой ${failureCode ?? run.status}.`,
        );
      }
      const found = (await api.listHighlights(target.id)).filter(
        (scene) =>
          scene.sourceArtifactId === source.artifact.id &&
          scene.origin === 'clipyyy' &&
          (scene.selectionRunId === queued.runId ||
            failureCode === 'EPISODE_SCENES_ALREADY_SAVED'),
      );
      showScenes(found, transcriptVersion);
      setProgress('');
    } catch (failure) {
      setError(formatError(failure));
      setProgress('');
    } finally {
      setBusy(false);
    }
  }

  function showScenes(found: HighlightSceneView[], transcript: TranscriptView) {
    found.sort((a, b) => a.startMs - b.startMs);
    if (!found.length)
      throw new Error('Для этого видео пока нет сохранённых сцен.');
    setCaptions(transcript);
    setScenes(found);
    setSelected(new Set(found.map(({ id }) => id)));
    setMidrollTimes({});
    setOutputs([]);
    setPreview(undefined);
  }

  async function reopenScenes(): Promise<void> {
    if (!openWork || !accepted || busy) return;
    setBusy(true);
    setError('');
    try {
      const [allScenes, transcripts] = await Promise.all([
        api.listHighlights(openWork.id),
        api.listTranscripts(openWork.id),
      ]);
      const transcript = transcripts.find(
        ({ audioArtifactId, segments }) =>
          audioArtifactId === accepted.artifact.id && segments.length > 0,
      );
      if (!transcript) throw new Error('Для этого видео пока нет расшифровки.');
      const found = allScenes.filter(
        (scene) =>
          scene.origin === 'clipyyy' &&
          scene.sourceArtifactId === accepted.artifact.id,
      );
      showScenes(found, transcript);
      const current = attempt.current ?? new MontageRun();
      current.work = openWork;
      attempt.current = current;
      setWork(openWork);
    } catch (failure) {
      setError(formatError(failure));
    } finally {
      setBusy(false);
    }
  }

  const targets = scenes.filter(({ id }) => selected.has(id));

  const missingMedia =
    (layoutMode === 'circle' && !backgroundFile) ||
    (midrollEnabled && !midrollFile);

  async function render(asPreview: boolean) {
    const current = attempt.current;
    if (
      !current ||
      !work ||
      !captions ||
      busy ||
      targets.length === 0 ||
      missingMedia
    )
      return;
    setBusy(true);
    setError('');
    try {
      const layout =
        layoutMode === 'circle' && backgroundFile
          ? buildCircleLayout(
              await upload(work, 'background', backgroundFile, backgroundKind),
            )
          : preset.layout;
      const midroll =
        midrollEnabled && midrollFile
          ? await upload(work, 'midroll', midrollFile)
          : undefined;
      const batch = asPreview ? targets.slice(0, 1) : targets;
      if (asPreview) setPreview(undefined);
      else setOutputs([]);
      for (const [index, scene] of batch.entries()) {
        setProgress(
          asPreview
            ? 'Готовим превью…'
            : `Экспорт сцены ${index + 1} из ${batch.length}…`,
        );
        try {
          const input = candidateRenderInput(scene, {
            profile: asPreview ? 'vertical-360-preview' : 'vertical-1080-v1',
            layout,
            useSceneFraming: false,
            captions: {
              transcriptId: captions.id,
              revision: captions.revision,
            },
            captionStyle: preset.captionStyle,
          });
          if (midroll) {
            const entered = midrollTimes[scene.id]?.trim();
            const point = entered
              ? scene.startMs + Math.round(Number(entered) * 1000)
              : episodeMidrollPoint(scene, captions.segments);
            input.insertion = buildEpisodeMidroll(midroll, scene, point);
          }
          const artifact = await current.render(api, work.id, csrfToken, input);
          if (asPreview) setPreview(artifact);
          else
            setOutputs((previous) => [
              ...previous,
              { sceneId: scene.id, artifact },
            ]);
        } catch (failure) {
          const message =
            failure instanceof ApiError &&
            failure.code === 'CAPTION_INSERT_BOUNDARY'
              ? 'Мидролл разрывает реплику. Введите время паузы в этой сцене.'
              : formatError(failure);
          if (asPreview) setError(message);
          else
            setOutputs((previous) => [
              ...previous,
              { sceneId: scene.id, error: message },
            ]);
        }
      }
    } catch (failure) {
      setError(formatError(failure));
    } finally {
      setBusy(false);
      setProgress('');
    }
  }

  return (
    <section className="panel montage-panel">
      <h2>{preset.title}</h2>
      <form onSubmit={(event) => void analyse(event)}>
        <fieldset disabled={busy}>
          <label htmlFor="episode-source">Файл выпуска</label>
          <input
            id="episode-source"
            ref={sourceInput}
            type="file"
            accept="video/*"
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null);
              setAcceptedId('');
              resetSource();
            }}
          />
          {videos.length > 0 && (
            <>
              <label htmlFor="episode-accepted">
                Или видео из открытой работы
              </label>
              <select
                id="episode-accepted"
                value={acceptedId}
                onChange={(event) => {
                  setAcceptedId(event.target.value);
                  setFile(null);
                  if (sourceInput.current) sourceInput.current.value = '';
                  resetSource();
                }}
              >
                <option value="">Выберите видео</option>
                {videos.map(({ artifact, link }) => (
                  <option key={artifact.id} value={artifact.id}>
                    {link.filename}
                  </option>
                ))}
              </select>
            </>
          )}
          <label htmlFor="episode-genre">Тип выпуска</label>
          <select
            id="episode-genre"
            value={genre}
            onChange={(event) => {
              const next =
                event.target.value === 'standup' ? 'standup' : 'series';
              setGenre(next);
              setCount(String(preset.defaults[next].count));
              setMinimum(String(preset.defaults[next].minSeconds));
              setMaximum(String(preset.defaults[next].maxSeconds));
            }}
          >
            <option value="series">Сериал</option>
            <option value="standup">Стендап</option>
          </select>
          <div className="candidate-selection-settings">
            <label>
              Число сцен
              <input
                type="number"
                min="1"
                max="10"
                required
                value={count}
                onChange={(event) => setCount(event.target.value)}
              />
            </label>
            <label>
              Минимум, с
              <input
                type="number"
                min="5"
                max="175"
                required
                value={minimum}
                onChange={(event) => setMinimum(event.target.value)}
              />
            </label>
            <label>
              Максимум, с
              <input
                type="number"
                min="10"
                max="180"
                required
                value={maximum}
                onChange={(event) => setMaximum(event.target.value)}
              />
            </label>
          </div>
          <label htmlFor="episode-srt">Расшифровка SRT (необязательно)</label>
          <input
            id="episode-srt"
            type="file"
            accept=".srt"
            onChange={(event) => setSrt(event.target.files?.[0] ?? null)}
          />
          <div className="actions">
            <button type="submit" disabled={!file && !accepted}>
              Найти сцены
            </button>
            {accepted && (
              <button type="button" onClick={() => void reopenScenes()}>
                Открыть сохранённые сцены
              </button>
            )}
          </div>
        </fieldset>
      </form>
      {scenes.length > 0 && captions && (
        <fieldset disabled={busy}>
          <h3>Сцены для экспорта</h3>
          <label htmlFor="episode-layout">Кадр</label>
          <select
            id="episode-layout"
            value={layoutMode}
            onChange={(event) =>
              setLayoutMode(
                event.target.value === 'circle' ? 'circle' : 'cover',
              )
            }
          >
            <option value="cover">Полноэкранный 9:16</option>
            <option value="circle">Видео в круге</option>
          </select>
          <div hidden={layoutMode !== 'circle'}>
            <label htmlFor="episode-background-kind">Тип фона</label>
            <select
              id="episode-background-kind"
              value={backgroundKind}
              onChange={(event) => {
                setBackgroundKind(
                  event.target.value === 'video' ? 'video' : 'image',
                );
                setBackgroundFile(null);
              }}
            >
              <option value="image">Картинка</option>
              <option value="video">Зацикленное видео</option>
            </select>
            <label htmlFor="episode-background">Файл фона</label>
            <input
              key={backgroundKind}
              id="episode-background"
              type="file"
              accept={backgroundKind === 'video' ? 'video/*' : 'image/*'}
              onChange={(event) =>
                setBackgroundFile(event.target.files?.[0] ?? null)
              }
            />
          </div>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={midrollEnabled}
              onChange={(event) => setMidrollEnabled(event.target.checked)}
            />
            Добавить мидролл
          </label>
          {midrollEnabled && (
            <>
              <label htmlFor="episode-midroll">Видео мидролла</label>
              <input
                id="episode-midroll"
                type="file"
                accept="video/*"
                onChange={(event) =>
                  setMidrollFile(event.target.files?.[0] ?? null)
                }
              />
            </>
          )}
          <div className="candidate-list">
            {scenes.map((scene) => {
              const point = episodeMidrollPoint(scene, captions.segments);
              const output = outputs.find(
                ({ sceneId }) => sceneId === scene.id,
              );
              return (
                <article key={scene.id} className="candidate-card">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={selected.has(scene.id)}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelected((current) => {
                          const next = new Set(current);
                          if (checked) next.add(scene.id);
                          else next.delete(scene.id);
                          return next;
                        });
                      }}
                    />
                    {formatTimecodeMs(scene.startMs)} –{' '}
                    {formatTimecodeMs(scene.endMs)} ·{' '}
                    {((scene.endMs - scene.startMs) / 1000).toFixed(1)} с
                  </label>
                  <p>{scene.sentences[0]?.text.slice(0, 150)}</p>
                  <p className="meta">Фиксированный кадр по центру</p>
                  {midrollEnabled && (
                    <label>
                      Мидролл после начала сцены, с
                      <input
                        type="number"
                        min="0.001"
                        max={(scene.endMs - scene.startMs - 1) / 1000}
                        step="0.001"
                        placeholder={String((point - scene.startMs) / 1000)}
                        value={midrollTimes[scene.id] ?? ''}
                        onChange={(event) =>
                          setMidrollTimes((current) => ({
                            ...current,
                            [scene.id]: event.target.value,
                          }))
                        }
                      />
                    </label>
                  )}
                  {output?.artifact && (
                    <a
                      href={api.artifactContentUrl(
                        output.artifact.artifact.id,
                        true,
                      )}
                    >
                      Скачать MP4
                    </a>
                  )}
                  {output?.error && <p className="error">{output.error}</p>}
                </article>
              );
            })}
          </div>
          <div className="actions">
            <button
              type="button"
              disabled={!targets.length || missingMedia}
              onClick={() => void render(true)}
            >
              Превью первой выбранной
            </button>
            <button
              type="button"
              disabled={!targets.length || missingMedia}
              onClick={() => void render(false)}
            >
              Собрать выбранные ({targets.length})
            </button>
          </div>
          {preview && (
            // biome-ignore lint/a11y/useMediaCaption: The portrait preview has burned-in subtitles.
            <video
              className="episode-preview"
              controls
              src={api.artifactContentUrl(preview.artifact.id)}
            />
          )}
        </fieldset>
      )}
      {progress && <p role="status">{progress}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {work && (
        <button type="button" disabled={busy} onClick={() => showWork(work)}>
          Открыть работу в редакторе
        </button>
      )}
    </section>
  );
}

import { useEffect, useState } from 'react';
import { createDefaultLayout } from '../../src/modules/clips/composition/layout.js';
import {
  type CaptionFontView,
  ClipFlowApi,
  type ClipCandidateSelectionResultView,
  type CompositionLayout,
  type HighlightSceneView,
  type HighlightUpdateInput,
  type RenderProfileName,
  type TranscriptView,
  type WorkArtifactView,
} from './api.js';
import {
  candidateEditDraft,
  candidateRenderInput,
  candidateSelectionSummary,
  type CandidateEditDraft,
  parseCandidateEditDraft,
} from './candidates.js';

const DEFAULT_MODEL = 'moonshotai/kimi-k3.1-pro';
const ECONOMY_MODEL = 'deepseek/deepseek-v4.1-flash-1214';

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'Не удалось выполнить операцию с кандидатами.';
}

function candidateTitle(scene: HighlightSceneView, index: number): string {
  const first = scene.sentences[0]?.text.trim();
  return first
    ? `Кандидат ${index + 1} · ${first.slice(0, 72)}`
    : `Кандидат ${index + 1}`;
}

function CandidateEditor({
  api,
  workId,
  csrfToken,
  scene,
  index,
  selected,
  boundaryMatchId,
  disabled,
  onToggle,
  onSaved,
}: {
  api: ClipFlowApi;
  workId: string;
  csrfToken: string;
  scene: HighlightSceneView;
  index: number;
  selected: boolean;
  boundaryMatchId: string | null;
  disabled: boolean;
  onToggle: (checked: boolean) => void;
  onSaved: (scene: HighlightSceneView) => void;
}) {
  const [draft, setDraft] = useState<CandidateEditDraft>(() =>
    candidateEditDraft(scene),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    setDraft(candidateEditDraft(scene));
    setError('');
  }, [scene.id, scene.revision]);

  function updateBox(
    index: number,
    field: keyof CandidateEditDraft['framing']['boxes'][number],
    value: string,
  ): void {
    setDraft((current) => ({
      ...current,
      framing: {
        ...current.framing,
        boxes: current.framing.boxes.map((box, boxIndex) =>
          boxIndex === index ? { ...box, [field]: value } : box,
        ),
      },
    }));
  }

  async function save(): Promise<void> {
    const parsed = parseCandidateEditDraft(draft);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const saved = await api.updateHighlight(
        workId,
        scene.id,
        scene.revision,
        parsed.input as HighlightUpdateInput,
        csrfToken,
      );
      onSaved(saved);
      setMessage('Сохранено новой редакцией.');
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSaving(false);
    }
  }

  return (
    <article className={`candidate-card${selected ? ' selected' : ''}`}>
      <div className="candidate-heading">
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={selected}
            disabled={disabled}
            onChange={(event) => onToggle(event.target.checked)}
          />
          <strong>{candidateTitle(scene, index)}</strong>
        </label>
        <span className="badge">
          {scene.candidateId ?? scene.id} · rev {scene.revision}
        </span>
      </div>
      {boundaryMatchId && (
        <p className="notice">
          Пограничное совпадение со сценой {boundaryMatchId}. Проверьте завязку
          и панчлайн перед экспортом.
        </p>
      )}
      <div className="candidate-times">
        {(
          [
            ['startMs', 'Начало S, мс'],
            ['hookStartMs', 'Завязка, мс'],
            ['punchlineMs', 'Панчлайн M, мс'],
            ['lastSentenceEndMs', 'Конец реплики, мс'],
            ['endMs', 'Конец E, мс'],
          ] as const
        ).map(([field, label]) => (
          <label key={field}>
            {label}
            <input
              type="number"
              min="0"
              step="1"
              value={draft[field]}
              disabled={disabled || saving}
              onChange={(event) =>
                setDraft((current) => ({
                  ...current,
                  [field]: event.target.value,
                }))
              }
            />
          </label>
        ))}
      </div>
      <label>
        Режим кадрирования
        <select
          value={draft.framing.mode}
          disabled={disabled || saving}
          onChange={(event) =>
            setDraft((current) => ({
              ...current,
              framing: {
                ...current.framing,
                mode: event.target
                  .value as CandidateEditDraft['framing']['mode'],
              },
            }))
          }
        >
          <option value="face">face</option>
          <option value="center">center</option>
          <option value="manual">manual</option>
        </select>
      </label>
      <p className="meta">
        Исходник {draft.framing.sourceWidth}×{draft.framing.sourceHeight} ·
        точки в миллисекундах исходника
      </p>
      <div className="framing-list">
        {draft.framing.boxes.map((box, index) => (
          <div className="framing-row" key={`${scene.id}-box-${index}`}>
            {(
              [
                ['startMs', 't, мс'],
                ['x', 'x'],
                ['y', 'y'],
                ['width', 'ширина'],
                ['height', 'высота'],
              ] as const
            ).map(([field, label]) => (
              <label key={field}>
                {label}
                <input
                  type="number"
                  min="0"
                  step="1"
                  value={box[field]}
                  disabled={disabled || saving}
                  onChange={(event) =>
                    updateBox(index, field, event.target.value)
                  }
                />
              </label>
            ))}
            <button
              type="button"
              disabled={disabled || saving || draft.framing.boxes.length === 1}
              onClick={() =>
                setDraft((current) => ({
                  ...current,
                  framing: {
                    ...current.framing,
                    boxes: current.framing.boxes.filter(
                      (_, boxIndex) => boxIndex !== index,
                    ),
                  },
                }))
              }
            >
              Удалить точку
            </button>
          </div>
        ))}
      </div>
      <button
        type="button"
        disabled={disabled || saving}
        onClick={() =>
          setDraft((current) => {
            const last = current.framing.boxes.at(-1);
            return {
              ...current,
              framing: {
                ...current.framing,
                boxes: [
                  ...current.framing.boxes,
                  {
                    startMs: String(
                      Math.max(
                        Number(current.startMs) || 0,
                        (Number(last?.startMs) || 0) + 1_000,
                      ),
                    ),
                    x: last?.x ?? '0',
                    y: last?.y ?? '0',
                    width: last?.width ?? '608',
                    height: last?.height ?? '1080',
                  },
                ],
              },
            };
          })
        }
      >
        Добавить точку кадрирования
      </button>
      {scene.sentences.length > 0 && (
        <details>
          <summary>Исходные реплики кандидата</summary>
          <ol>
            {scene.sentences.map((sentence, index) => (
              <li key={`${sentence.startMs}-${index}`}>
                {sentence.startMs}–{sentence.endMs} мс · {sentence.text}
              </li>
            ))}
          </ol>
        </details>
      )}
      <div className="actions">
        <button
          type="button"
          disabled={disabled || saving}
          onClick={() => void save()}
        >
          {saving ? 'Сохраняем…' : 'Сохранить правку кандидата'}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p className="status">{message}</p>}
    </article>
  );
}

export function CandidatePanel({
  api,
  workId,
  csrfToken,
  videos,
  onAccepted,
}: {
  api: ClipFlowApi;
  workId: string;
  csrfToken: string;
  videos: WorkArtifactView[];
  onAccepted: (artifact: WorkArtifactView) => void;
}) {
  const [sourceArtifactId, setSourceArtifactId] = useState(
    videos[0]?.artifact.id ?? '',
  );
  const [count, setCount] = useState('3');
  const [minSeconds, setMinSeconds] = useState('15');
  const [maxSeconds, setMaxSeconds] = useState('45');
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [scenes, setScenes] = useState<HighlightSceneView[]>([]);
  const [transcripts, setTranscripts] = useState<TranscriptView[]>([]);
  const [fonts, setFonts] = useState<CaptionFontView[]>([]);
  const [fontId, setFontId] = useState('dejavu-sans');
  const [fontSize, setFontSize] = useState('64');
  const [wordHighlight, setWordHighlight] = useState(false);
  const [transcriptChoice, setTranscriptChoice] = useState('');
  const [layoutKind, setLayoutKind] = useState<
    'cover' | 'contain' | 'square' | 'circle'
  >('cover');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selection, setSelection] =
    useState<ClipCandidateSelectionResultView | null>(null);
  const [loading, setLoading] = useState(true);
  const [selecting, setSelecting] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<WorkArtifactView | null>(null);
  const [outputs, setOutputs] = useState<
    Array<{
      candidateId: string;
      status: 'succeeded' | 'failed';
      artifact?: WorkArtifactView;
      error?: string;
    }>
  >([]);

  useEffect(() => {
    if (!sourceArtifactId && videos[0])
      setSourceArtifactId(videos[0].artifact.id);
  }, [sourceArtifactId, videos]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    Promise.all([
      api.listHighlights(workId),
      api.listTranscripts(workId),
      api.listCaptionFonts(),
    ])
      .then(([nextScenes, nextTranscripts, nextFonts]) => {
        if (cancelled) return;
        setScenes(nextScenes);
        setTranscripts(nextTranscripts);
        setFonts(nextFonts);
        setFontId((current) =>
          nextFonts.some((font) => font.id === current)
            ? current
            : (nextFonts[0]?.id ?? 'dejavu-sans'),
        );
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(errorText(failure));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, workId]);

  const candidates = scenes.filter(
    (scene) =>
      scene.origin === 'clipyyy' && scene.sourceArtifactId === sourceArtifactId,
  );
  const summary = selection
    ? candidateSelectionSummary(selection)
    : {
        requested: 0,
        returned: 0,
        accepted: 0,
        duplicates: 0,
        boundaryMatches: 0,
        rejected: 0,
      };
  const boundaryByAccepted = new Map(
    (selection?.boundaryMatches ?? []).map((match) => [
      match.acceptedHighlightId ?? '',
      match.matchedHighlightId,
    ]),
  );
  const captionSelection = transcripts
    .map((transcript) => ({
      transcriptId: transcript.id,
      revision: transcript.revision,
    }))
    .find(
      (reference) =>
        `${reference.transcriptId}:${reference.revision}` === transcriptChoice,
    );

  async function reloadScenes(): Promise<HighlightSceneView[]> {
    const current = await api.listHighlights(workId);
    setScenes(current);
    return current;
  }

  async function runSelection(): Promise<void> {
    if (!sourceArtifactId || selecting) return;
    setSelecting(true);
    setError('');
    setSelection(null);
    setPreview(null);
    setOutputs([]);
    try {
      const result = await api.selectClipCandidates(
        workId,
        {
          sourceArtifactId,
          model,
          options: {
            count: Number(count),
            minSeconds: Number(minSeconds),
            maxSeconds: Number(maxSeconds),
            aspect: '9:16',
            language: 'ru',
            whisperModel: 'small',
          },
        },
        csrfToken,
      );
      setSelection(result);
      await reloadScenes();
      setSelectedIds(new Set(result.accepted.map((scene) => scene.id)));
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSelecting(false);
    }
  }

  function selectedCandidates(): HighlightSceneView[] {
    return candidates.filter((scene) => selectedIds.has(scene.id));
  }

  function renderOptions(
    profile: RenderProfileName,
    key: string,
  ): {
    profile: RenderProfileName;
    layout: CompositionLayout;
    captions: { transcriptId: string; revision: number } | null;
    captionStyle: {
      fontId: string;
      fontSize: number;
      wordHighlight: boolean;
    } | null;
    idempotencyKey: string;
  } {
    const size = Number(fontSize);
    return {
      profile,
      layout: createDefaultLayout(layoutKind),
      captions: captionSelection ?? null,
      captionStyle: captionSelection
        ? {
            fontId,
            fontSize: size,
            wordHighlight,
          }
        : null,
      idempotencyKey: key,
    };
  }

  async function renderCandidate(
    scene: HighlightSceneView,
    profile: RenderProfileName,
    key: string,
  ): Promise<WorkArtifactView> {
    const input = candidateRenderInput(scene, renderOptions(profile, key));
    const { run } = await api.renderClipBackground(workId, input, csrfToken);
    if (run.status !== 'succeeded') {
      const failureCode =
        run.steps[0]?.latestAttempt?.failureCode ?? run.status;
      throw new Error(`Рендер завершился с ошибкой ${failureCode}.`);
    }
    const resultRef = run.steps[0]?.acceptedResultRef;
    if (!resultRef)
      throw new Error('Фоновый рендер завершён без принятого MP4.');
    const artifacts = await api.listArtifacts(workId);
    const accepted = artifacts.find(
      ({ artifact, link }) =>
        artifact.id === resultRef.id &&
        link.origin === 'render' &&
        link.originRef === `render:key:${key}`,
    );
    if (!accepted) throw new Error('Принятый MP4 не найден в работе.');
    onAccepted(accepted);
    return accepted;
  }

  async function previewCandidate(): Promise<void> {
    const first = selectedCandidates()[0] ?? candidates[0];
    if (!first || rendering) return;
    setRendering(true);
    setError('');
    setProgress('Превью выбранного кандидата…');
    try {
      const artifact = await renderCandidate(
        first,
        'vertical-360-preview',
        crypto.randomUUID(),
      );
      setPreview(artifact);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setRendering(false);
      setProgress('');
    }
  }

  async function renderBatch(): Promise<void> {
    const targets = selectedCandidates();
    if (targets.length === 0 || rendering) return;
    setRendering(true);
    setError('');
    setPreview(null);
    setOutputs([]);
    for (const [index, scene] of targets.entries()) {
      setProgress(`Экспорт ${index + 1} из ${targets.length}…`);
      try {
        const artifact = await renderCandidate(
          scene,
          'vertical-1080-v1',
          crypto.randomUUID(),
        );
        setOutputs((current) => [
          ...current,
          { candidateId: scene.id, status: 'succeeded', artifact },
        ]);
      } catch (failure) {
        setOutputs((current) => [
          ...current,
          {
            candidateId: scene.id,
            status: 'failed',
            error: errorText(failure),
          },
        ]);
      }
    }
    setRendering(false);
    setProgress('');
  }

  return (
    <section className="panel candidate-panel">
      <h2>Отбор шуток и пакетный экспорт</h2>
      <div className="split">
        <div>
          <label htmlFor="candidate-source">Исходное видео</label>
          <select
            id="candidate-source"
            value={sourceArtifactId}
            disabled={loading || selecting || rendering}
            onChange={(event) => {
              setSourceArtifactId(event.target.value);
              setSelection(null);
              setSelectedIds(new Set());
            }}
          >
            {videos.length === 0 ? (
              <option value="">Сначала загрузите видео</option>
            ) : (
              videos.map(({ artifact, link }) => (
                <option key={artifact.id} value={artifact.id}>
                  {link.filename} · {artifact.id.slice(0, 12)}
                </option>
              ))
            )}
          </select>
        </div>
        <div>
          <label htmlFor="candidate-model">Модель отбора</label>
          <select
            id="candidate-model"
            value={model}
            disabled={selecting || rendering}
            onChange={(event) => setModel(event.target.value)}
          >
            <option value={DEFAULT_MODEL}>{DEFAULT_MODEL}</option>
            <option value={ECONOMY_MODEL}>{ECONOMY_MODEL}</option>
          </select>
        </div>
      </div>
      <div className="candidate-selection-settings">
        <label>
          Количество
          <input
            type="number"
            min="1"
            max="10"
            value={count}
            disabled={selecting || rendering}
            onChange={(event) => setCount(event.target.value)}
          />
        </label>
        <label>
          Минимум, с
          <input
            type="number"
            min="5"
            max="170"
            value={minSeconds}
            disabled={selecting || rendering}
            onChange={(event) => setMinSeconds(event.target.value)}
          />
        </label>
        <label>
          Максимум, с
          <input
            type="number"
            min="10"
            max="180"
            value={maxSeconds}
            disabled={selecting || rendering}
            onChange={(event) => setMaxSeconds(event.target.value)}
          />
        </label>
      </div>
      <div className="actions">
        <button
          type="button"
          disabled={!sourceArtifactId || loading || selecting || rendering}
          onClick={() => void runSelection()}
        >
          {selecting ? 'Отбираем кандидатов…' : 'Отобрать кандидатов'}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {selection && (
        <div className="notice candidate-summary">
          <p>
            Запрошено: {summary.requested} · движок вернул: {summary.returned} ·{' '}
            уникальных: {summary.accepted} · дублей: {summary.duplicates} ·
            пограничных: {summary.boundaryMatches} · отклонено:{' '}
            {summary.rejected}
          </p>
          <p className="meta">
            Модель: {selection.model} · провайдер: {selection.provider} ·
            расход:{' '}
            {selection.cost.status === 'reported'
              ? `$${selection.cost.usd}`
              : 'unknown'}
          </p>
          {selection.metadataSource === 'clipflow-fallback' && (
            <p className="notice">
              Границы выбраны clipyyy; реплики, панчлайн и центральное
              кадрирование выведены из принятой транскрипции ClipFlow и исходной
              геометрии. Проверьте точки перед экспортом.
            </p>
          )}
          {selection.duplicates.length > 0 && (
            <ul>
              {selection.duplicates.map((duplicate) => (
                <li
                  key={`${duplicate.candidateId}-${duplicate.matchedHighlightId}`}
                >
                  Дубль {duplicate.candidateId} совпадает со сценой{' '}
                  {duplicate.matchedHighlightId}.
                </li>
              ))}
            </ul>
          )}
          {selection.rejected.length > 0 && (
            <ul>
              {selection.rejected.map((rejected, index) => (
                <li key={`${rejected.candidateId ?? 'unknown'}-${index}`}>
                  {rejected.candidateId ?? 'Кандидат'} отклонён:{' '}
                  {rejected.field}.
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="candidate-list">
        {candidates.map((scene, index) => (
          <CandidateEditor
            key={scene.id}
            api={api}
            workId={workId}
            csrfToken={csrfToken}
            scene={scene}
            index={index}
            selected={selectedIds.has(scene.id)}
            boundaryMatchId={boundaryByAccepted.get(scene.id) ?? null}
            disabled={selecting || rendering}
            onToggle={(checked) =>
              setSelectedIds((current) => {
                const next = new Set(current);
                if (checked) next.add(scene.id);
                else next.delete(scene.id);
                return next;
              })
            }
            onSaved={(saved) => {
              setScenes((current) =>
                current.map((item) => (item.id === saved.id ? saved : item)),
              );
              setSelection(null);
            }}
          />
        ))}
        {!loading && candidates.length === 0 && (
          <p className="meta">Для выбранного исходника кандидатов пока нет.</p>
        )}
      </div>
      <div className="candidate-render-settings">
        <label>
          Титры
          <select
            value={transcriptChoice}
            disabled={rendering || transcripts.length === 0}
            onChange={(event) => setTranscriptChoice(event.target.value)}
          >
            <option value="">Без титров</option>
            {transcripts.map((transcript) => (
              <option
                key={`${transcript.id}:${transcript.revision}`}
                value={`${transcript.id}:${transcript.revision}`}
              >
                {transcript.id} · редакция {transcript.revision}
              </option>
            ))}
          </select>
        </label>
        <label>
          Шрифт
          <select
            value={fontId}
            disabled={rendering || !captionSelection || fonts.length === 0}
            onChange={(event) => setFontId(event.target.value)}
          >
            {fonts.map((font) => (
              <option key={font.id} value={font.id}>
                {font.family} {font.version}
              </option>
            ))}
          </select>
        </label>
        <label>
          Размер
          <input
            type="number"
            min="32"
            max="112"
            value={fontSize}
            disabled={rendering || !captionSelection}
            onChange={(event) => setFontSize(event.target.value)}
          />
        </label>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={wordHighlight}
            disabled={rendering || !captionSelection}
            onChange={(event) => setWordHighlight(event.target.checked)}
          />
          Подсвечивать текущее слово
        </label>
        <label>
          Компоновка
          <select
            value={layoutKind}
            disabled={rendering}
            onChange={(event) =>
              setLayoutKind(event.target.value as typeof layoutKind)
            }
          >
            <option value="cover">cover</option>
            <option value="contain">contain</option>
            <option value="square">square</option>
            <option value="circle">circle</option>
          </select>
        </label>
      </div>
      <div className="actions">
        <button
          type="button"
          disabled={
            rendering || selectedCandidates().length === 0 || !sourceArtifactId
          }
          onClick={() => void previewCandidate()}
        >
          Превью первого выбранного
        </button>
        <button
          type="button"
          disabled={
            rendering || selectedCandidates().length === 0 || !sourceArtifactId
          }
          onClick={() => void renderBatch()}
        >
          {rendering
            ? 'Экспортируем выбранных…'
            : `Экспортировать выбранных (${selectedCandidates().length})`}
        </button>
      </div>
      {progress && <p role="status">{progress}</p>}
      {preview && (
        <div className="candidate-preview">
          <h3>Превью 360 × 640</h3>
          {/* biome-ignore lint/a11y/useMediaCaption: The selected caption revision is burned into the preview. */}
          <video controls src={api.artifactContentUrl(preview.artifact.id)} />
        </div>
      )}
      {outputs.length > 0 && (
        <div className="candidate-outputs">
          <h3>Результаты пакетного экспорта</h3>
          {outputs.map((output) => (
            <article
              key={`${output.candidateId}-${output.status}`}
              className={`artifact ${output.status}`}
            >
              <strong>{output.candidateId}</strong>
              {output.artifact ? (
                <>
                  <p className="meta">
                    {output.artifact.link.filename} ·{' '}
                    {output.artifact.artifact.id}
                  </p>
                  <a
                    href={api.artifactContentUrl(output.artifact.artifact.id)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Открыть MP4
                  </a>
                </>
              ) : (
                <p className="error">{output.error}</p>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

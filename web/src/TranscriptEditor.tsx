import {
  type ChangeEvent,
  type FormEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  ApiError,
  ClipFlowApi,
  type RecognitionExecutionView,
  type RecognitionOperationView,
  type RecognitionScopeMode,
  type RecognitionScopePlanView,
  type RecognitionScopeSelectionInput,
  type RecognitionTrackView,
  TranscriptConflictError,
  type TranscriptSegmentView,
  type TranscriptView,
  type WorkArtifactView,
} from './api.js';
import {
  type CaptionMatch,
  type EditableTranscriptSegment,
  editableTranscript,
  findCaptionMatches,
  mergeTranscriptSegments,
  parseEditableTranscript,
  splitTranscriptSegment,
} from './captions.js';
import { formatTimecodeMs, parseTimecodeMs } from './highlights.js';
import {
  recognitionAutomaticStartAvailable,
  recognitionCanCancel,
  recognitionDurationLabel,
  recognitionOperationStateLabel,
  recognitionProviderExplanation,
  recognitionResultStateLabel,
  recognitionScopeLabel,
} from './recognition.js';

const client = new ClipFlowApi();

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Не удалось выполнить действие с титрами.';
}

function recognitionErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code) {
    const messages: Record<string, string> = {
      WORK_NOT_FOUND: 'Работа не найдена или недоступна.',
      SOURCE_NOT_FOUND: 'Выбранный источник не найден.',
      INVALID_RECOGNITION_SCOPE: 'Проверьте параметры выбора объёма.',
      INVALID_TRACK_SELECTION: 'Выберите одну корректную аудиодорожку.',
      AUDIO_TRACK_NOT_FOUND: 'Выбранная аудиодорожка отсутствует в источнике.',
      INVALID_RANGE:
        'Границы выделения должны быть целыми миллисекундами внутри длительности источника.',
      SOURCE_DURATION_UNAVAILABLE:
        'Длительность источника неизвестна, поэтому выделение проверить нельзя.',
      RECOGNITION_PROVIDER_NOT_CONFIGURED:
        'Провайдер распознавания не настроен; используйте ручной импорт.',
      RECOGNITION_OPERATION_NOT_FOUND: 'Операция распознавания не найдена.',
      RECOGNITION_IDEMPOTENCY_CONFLICT:
        'Этот ключ уже относится к другому запросу распознавания.',
      RECOGNITION_OPERATION_NOT_CANCELLABLE: 'Операцию уже нельзя отменить.',
      INVALID_RECOGNITION_REQUEST:
        'Проверьте обязательные параметры запроса распознавания.',
    };
    return messages[error.code] ?? error.message;
  }
  return errorText(error);
}

function scopeInteger(value: string): number | null {
  const text = value.trim();
  if (!/^[0-9]+$/.test(text)) return null;
  const parsed = Number(text);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function buildRecognitionSelection(input: {
  readonly sourceArtifactId: string;
  readonly mode: RecognitionScopeMode;
  readonly track: string;
  readonly start: string;
  readonly end: string;
}): RecognitionScopeSelectionInput {
  if (!input.sourceArtifactId)
    throw new Error('Сначала загрузите видео или аудио.');
  const selection: RecognitionScopeSelectionInput = {
    sourceArtifactId: input.sourceArtifactId,
    mode: input.mode,
  };
  if (input.track.trim()) {
    const trackIndex = scopeInteger(input.track);
    if (trackIndex === null)
      throw new Error('Выберите корректную аудиодорожку.');
    selection.trackIndex = trackIndex;
  }
  if (input.mode !== 'selection') return selection;
  if (!input.start.trim() || !input.end.trim())
    throw new Error('Укажите начало и конец выделения в целых миллисекундах.');
  const startMs = scopeInteger(input.start);
  const endMs = scopeInteger(input.end);
  if (startMs === null || endMs === null)
    throw new Error('Границы выделения должны быть целыми миллисекундами.');
  selection.startMs = startMs;
  selection.endMs = endMs;
  return selection;
}

function newExecutionKey(): string {
  return crypto.randomUUID();
}

function toEditable(segment: TranscriptSegmentView): EditableTranscriptSegment {
  return {
    start: String(segment.startMs),
    end: String(segment.endMs),
    text: segment.text,
  };
}

function downloadText(filename: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export function TranscriptEditor({
  workId,
  csrfToken,
  artifacts,
  onChanged,
  onSeek,
}: {
  workId: string;
  csrfToken: string;
  artifacts: WorkArtifactView[];
  onChanged?: () => void;
  onSeek?: (match: CaptionMatch) => void;
}) {
  const [transcripts, setTranscripts] = useState<TranscriptView[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<TranscriptView | null>(null);
  const [draft, setDraft] = useState<EditableTranscriptSegment[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [importFormat, setImportFormat] = useState<'srt' | 'vtt' | 'json'>(
    'srt',
  );
  const [timeBase, setTimeBase] = useState<'source' | 'fragment'>('source');
  const [fragmentStart, setFragmentStart] = useState('');
  const [sourceArtifactId, setSourceArtifactId] = useState('');
  const [exportStart, setExportStart] = useState('');
  const [exportEnd, setExportEnd] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeMode, setScopeMode] = useState<RecognitionScopeMode>('full');
  const [scopeTrack, setScopeTrack] = useState('');
  const [scopeStart, setScopeStart] = useState('');
  const [scopeEnd, setScopeEnd] = useState('');
  const [recognitionPlan, setRecognitionPlan] =
    useState<RecognitionScopePlanView | null>(null);
  const [recognitionTracks, setRecognitionTracks] = useState<
    RecognitionTrackView[]
  >([]);
  const [planLoading, setPlanLoading] = useState(false);
  const [planError, setPlanError] = useState('');
  const [recognitionError, setRecognitionError] = useState('');
  const [recognitionBusy, setRecognitionBusy] = useState(false);
  const [operation, setOperation] = useState<RecognitionOperationView | null>(
    null,
  );
  const [recognitionMessage, setRecognitionMessage] = useState('');
  const [executionKey, setExecutionKey] = useState(newExecutionKey);
  const openedResultOperation = useRef('');
  const fileInput = useRef<HTMLInputElement | null>(null);

  const sources = artifacts.filter(({ link }) =>
    ['video', 'audio'].includes(link.role),
  );
  const effectiveSource = sources.some(
    ({ artifact }) => artifact.id === sourceArtifactId,
  )
    ? sourceArtifactId
    : (sources[0]?.artifact.id ?? '');
  const matches = findCaptionMatches(transcripts, searchQuery);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    client
      .listTranscripts(workId)
      .then((list) => {
        if (cancelled) return;
        setTranscripts(list);
        setSelectedId((current) =>
          list.some((item) => item.id === current)
            ? current
            : (list[0]?.id ?? ''),
        );
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(errorText(loadError));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workId]);

  useEffect(() => {
    const chosen =
      transcripts.find((item) => item.id === selectedId) ?? transcripts[0];
    if (!chosen) {
      setSelected(null);
      setDraft([]);
      return;
    }
    if (chosen.id !== selectedId) setSelectedId(chosen.id);
    if (selected?.id !== chosen.id || selected?.revision !== chosen.revision) {
      setSelected(chosen);
      setDraft(editableTranscript(chosen));
    }
  }, [transcripts, selectedId, selected?.id, selected?.revision]);

  useEffect(() => {
    setScopeTrack('');
    setRecognitionTracks([]);
  }, [effectiveSource]);

  useEffect(() => {
    setOperation(null);
    setRecognitionMessage('');
    setRecognitionError('');
    setExecutionKey(newExecutionKey());
  }, [workId, effectiveSource, scopeMode, scopeTrack, scopeStart, scopeEnd]);

  const completedRecognitionId =
    operation?.status === 'succeeded' ? operation.id : null;
  useEffect(() => {
    setRecognitionPlan(null);
    setPlanError('');
    if (!effectiveSource) {
      setPlanLoading(false);
      return;
    }

    let selection: RecognitionScopeSelectionInput;
    try {
      selection = buildRecognitionSelection({
        sourceArtifactId: effectiveSource,
        mode: scopeMode,
        track: scopeTrack,
        start: scopeStart,
        end: scopeEnd,
      });
    } catch (selectionError) {
      setPlanError(errorText(selectionError));
      setPlanLoading(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setPlanLoading(true);
    client
      .getRecognitionPlan(workId, selection, controller.signal)
      .then((plan) => {
        if (!active) return;
        setRecognitionPlan(plan);
        setRecognitionTracks([...plan.tracks]);
        if (!scopeTrack.trim())
          setScopeTrack(String(plan.selectedTrack.trackIndex));
      })
      .catch((planLoadError: unknown) => {
        if (
          active &&
          !(
            planLoadError instanceof Error &&
            planLoadError.name === 'AbortError'
          )
        )
          setPlanError(recognitionErrorText(planLoadError));
      })
      .finally(() => {
        if (active) setPlanLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    workId,
    effectiveSource,
    scopeMode,
    scopeTrack,
    scopeStart,
    scopeEnd,
    completedRecognitionId,
  ]);

  useEffect(() => {
    if (
      !operation ||
      !['pending', 'queued', 'running'].includes(operation.status)
    )
      return;
    let active = true;
    const timer = window.setInterval(() => {
      void client
        .getRecognitionOperation(workId, operation.id)
        .then((updated) => {
          if (active) setOperation(updated);
        })
        .catch((pollError: unknown) => {
          if (active) setRecognitionError(recognitionErrorText(pollError));
        });
    }, 1200);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [workId, operation?.id, operation?.status]);

  useEffect(() => {
    if (
      operation?.status !== 'succeeded' ||
      !operation.resultRef ||
      openedResultOperation.current === operation.id
    )
      return;
    const { transcriptId } = operation.resultRef;
    openedResultOperation.current = operation.id;
    let active = true;
    void client
      .listTranscripts(workId)
      .then((list) => {
        if (!active) return;
        setTranscripts(list);
        setSelectedId(transcriptId);
        onChanged?.();
      })
      .catch(() => {
        if (active)
          setRecognitionMessage(
            'Распознавание завершено, но список редакций не обновился. Повторите загрузку.',
          );
      });
    return () => {
      active = false;
    };
  }, [
    workId,
    operation?.id,
    operation?.status,
    operation?.resultRef,
    onChanged,
  ]);

  async function executeRecognition(): Promise<void> {
    if (recognitionBusy) return;
    setRecognitionError('');
    setRecognitionMessage('');
    if (!recognitionPlan || planLoading || planError) {
      setRecognitionError(
        'Дождитесь расчёта объёма распознавания или исправьте параметры.',
      );
      return;
    }
    if (!recognitionAutomaticStartAvailable(recognitionPlan)) {
      setRecognitionError(
        'Распознавание недоступно для выбранного диапазона. Используйте ручной импорт.',
      );
      return;
    }
    let selection: RecognitionScopeSelectionInput;
    try {
      selection = buildRecognitionSelection({
        sourceArtifactId: effectiveSource,
        mode: scopeMode,
        track: scopeTrack,
        start: scopeStart,
        end: scopeEnd,
      });
    } catch (selectionError) {
      setRecognitionError(errorText(selectionError));
      return;
    }

    const retry =
      operation?.status === 'failed' || operation?.status === 'cancelled';
    const requestKey = retry ? newExecutionKey() : executionKey;
    if (retry) {
      setExecutionKey(requestKey);
      setOperation(null);
    }
    setRecognitionBusy(true);
    try {
      const result: RecognitionExecutionView = await client.executeRecognition(
        workId,
        selection,
        csrfToken,
        requestKey,
      );
      setOperation(result.operation);
      setRecognitionMessage(
        result.created
          ? `Создана операция распознавания ${result.operation.id}.`
          : `Повторно использована операция ${result.operation.id}.`,
      );
    } catch (executeError) {
      setRecognitionError(recognitionErrorText(executeError));
    } finally {
      setRecognitionBusy(false);
    }
  }

  async function cancelRecognition(): Promise<void> {
    if (recognitionBusy || !operation) return;
    setRecognitionError('');
    setRecognitionMessage('');
    setRecognitionBusy(true);
    try {
      const cancelled = await client.cancelRecognition(
        workId,
        operation.id,
        csrfToken,
      );
      setOperation(cancelled);
      setRecognitionMessage(`Операция ${cancelled.id} отменена.`);
    } catch (cancelError) {
      setRecognitionError(recognitionErrorText(cancelError));
    } finally {
      setRecognitionBusy(false);
    }
  }

  function selectFile(event: ChangeEvent<HTMLInputElement>): void {
    const next = event.target.files?.[0] ?? null;
    setFile(next);
    const extension = next?.name.split('.').at(-1)?.toLowerCase();
    if (extension === 'srt' || extension === 'vtt' || extension === 'json')
      setImportFormat(extension);
  }

  async function importFile(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !file || !effectiveSource) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      let fragmentStartMs: number | undefined;
      if (timeBase === 'fragment') {
        const parsed = parseTimecodeMs(fragmentStart);
        if (parsed === null)
          throw new Error('Укажите смещение шкалы фрагмента в миллисекундах.');
        fragmentStartMs = parsed;
      }
      const imported = await client.importTranscript(
        workId,
        {
          format: importFormat,
          content: await file.text(),
          timeBase,
          ...(fragmentStartMs === undefined ? {} : { fragmentStartMs }),
          audioArtifactId: effectiveSource,
        },
        csrfToken,
      );
      setTranscripts((current) => [
        ...current.filter((item) => item.id !== imported.id),
        imported,
      ]);
      setSelectedId(imported.id);
      setFile(null);
      if (fileInput.current) fileInput.current.value = '';
      setMessage(`Импортирована редакция ${imported.revision}.`);
      onChanged?.();
    } catch (importError) {
      setError(errorText(importError));
    } finally {
      setBusy(false);
    }
  }

  function updateSegment(
    index: number,
    patch: Partial<EditableTranscriptSegment>,
  ): void {
    setDraft((current) =>
      current.map((segment, currentIndex) =>
        currentIndex === index ? { ...segment, ...patch } : segment,
      ),
    );
  }

  function splitSegment(index: number): void {
    setError('');
    try {
      const segment = parseEditableTranscript([
        draft[index] as EditableTranscriptSegment,
      ])[0];
      if (!segment) throw new Error('Реплика не найдена.');
      const parts = splitTranscriptSegment(segment).map(toEditable);
      setDraft((current) => [
        ...current.slice(0, index),
        ...parts,
        ...current.slice(index + 1),
      ]);
    } catch (splitError) {
      setError(errorText(splitError));
    }
  }

  function mergeWithNext(index: number): void {
    setError('');
    try {
      const pair = draft.slice(index, index + 2);
      if (pair.length < 2) throw new Error('Следующей реплики нет.');
      const [first, second] = parseEditableTranscript(pair);
      if (!first || !second) throw new Error('Реплики не найдены.');
      const merged = mergeTranscriptSegments(first, second);
      setDraft((current) => [
        ...current.slice(0, index),
        toEditable(merged),
        ...current.slice(index + 2),
      ]);
    } catch (mergeError) {
      setError(errorText(mergeError));
    }
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy || !selected) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const segments = parseEditableTranscript(draft);
      const updated = await client.updateTranscript(
        workId,
        selected.id,
        { expectedRevision: selected.revision, segments },
        csrfToken,
      );
      setTranscripts((current) =>
        current.map((item) => (item.id === updated.id ? updated : item)),
      );
      setSelected(updated);
      setDraft(editableTranscript(updated));
      setMessage(
        `Сохранена редакция ${updated.revision}. Исходная редакция ${selected.revision} осталась в истории.`,
      );
      onChanged?.();
    } catch (saveError) {
      if (saveError instanceof TranscriptConflictError) {
        setTranscripts((current) =>
          current.map((item) =>
            item.id === saveError.current.id ? saveError.current : item,
          ),
        );
        setSelected(saveError.current);
        setDraft(editableTranscript(saveError.current));
        setMessage(
          `Конфликт: загружена серверная редакция ${saveError.currentRevision}.`,
        );
      } else {
        setError(errorText(saveError));
      }
    } finally {
      setBusy(false);
    }
  }

  function exportRange(): { startMs?: number; endMs?: number } {
    const startText = exportStart.trim();
    const endText = exportEnd.trim();
    if (!startText && !endText) return {};
    if (!startText || !endText)
      throw new Error('Для экспорта фрагмента укажите обе границы.');
    const startMs = parseTimecodeMs(startText);
    const endMs = parseTimecodeMs(endText);
    if (startMs === null || endMs === null || endMs <= startMs)
      throw new Error('Границы экспорта должны быть корректным интервалом.');
    return { startMs, endMs };
  }

  async function exportTranscript(format: 'srt' | 'ass'): Promise<void> {
    if (busy || !selected) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const bounds = exportRange();
      const exported = await client.exportTranscript(
        workId,
        selected.id,
        format,
        { revision: selected.revision, ...bounds },
      );
      downloadText(
        exported.filename,
        exported.content,
        format === 'ass'
          ? 'text/x-ssa;charset=utf-8'
          : 'application/x-subrip;charset=utf-8',
      );
      setMessage(`Выгружен ${format.toUpperCase()} без видео.`);
    } catch (exportError) {
      setError(errorText(exportError));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h3>Ручной импорт титров</h3>
      <p className="meta">
        Маршрут работает без настроенного ASR: загрузите SRT, VTT или JSON,
        проверьте реплики и сохраните новую редакцию.
      </p>
      <form onSubmit={(event) => void importFile(event)}>
        <div className="split">
          <div>
            <label htmlFor="transcript-file">Файл субтитров</label>
            <input
              ref={fileInput}
              id="transcript-file"
              type="file"
              accept=".srt,.vtt,.json,text/plain,application/json"
              disabled={busy}
              onChange={selectFile}
            />
          </div>
          <div>
            <label htmlFor="transcript-source">Шкала исходника</label>
            <select
              id="transcript-source"
              value={effectiveSource}
              disabled={busy || sources.length === 0}
              onChange={(event) => setSourceArtifactId(event.target.value)}
            >
              {sources.length === 0 && (
                <option value="">Сначала загрузите видео или аудио</option>
              )}
              {sources.map(({ artifact, link }) => (
                <option key={link.id} value={artifact.id}>
                  {link.filename}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="split">
          <div>
            <label htmlFor="transcript-format">Формат</label>
            <select
              id="transcript-format"
              value={importFormat}
              disabled={busy}
              onChange={(event) =>
                setImportFormat(event.target.value as 'srt' | 'vtt' | 'json')
              }
            >
              <option value="srt">SRT</option>
              <option value="vtt">VTT</option>
              <option value="json">JSON</option>
            </select>
          </div>
          <div>
            <label htmlFor="transcript-timebase">Шкала файла</label>
            <select
              id="transcript-timebase"
              value={timeBase}
              disabled={busy}
              onChange={(event) =>
                setTimeBase(event.target.value as 'source' | 'fragment')
              }
            >
              <option value="source">Исходник</option>
              <option value="fragment">Вырезанный фрагмент</option>
            </select>
          </div>
        </div>
        {timeBase === 'fragment' && (
          <label htmlFor="transcript-fragment-start">
            Начало фрагмента в исходнике
            <input
              id="transcript-fragment-start"
              value={fragmentStart}
              placeholder="120000 или 02:00.000"
              disabled={busy}
              onChange={(event) => setFragmentStart(event.target.value)}
            />
          </label>
        )}
        <button type="submit" disabled={busy || !file || !effectiveSource}>
          Импортировать титры
        </button>
      </form>

      <section className="notice" aria-labelledby="recognition-scope-title">
        <h3 id="recognition-scope-title">Объём распознавания</h3>
        <p>
          <strong>Выбранный источник:</strong>{' '}
          {recognitionPlan
            ? `${recognitionPlan.source.filename} · ${
                recognitionPlan.source.role === 'audio' ? 'аудио' : 'видео'
              } · ${recognitionPlan.source.artifactId}`
            : effectiveSource
              ? (sources.find(({ artifact }) => artifact.id === effectiveSource)
                  ?.link.filename ?? effectiveSource)
              : 'источник не выбран'}
        </p>
        <div className="split">
          <div>
            <label htmlFor="recognition-mode">Режим объёма</label>
            <select
              id="recognition-mode"
              value={scopeMode}
              disabled={busy || recognitionBusy}
              onChange={(event) =>
                setScopeMode(event.target.value as RecognitionScopeMode)
              }
            >
              <option value="full">Весь выпуск</option>
              <option value="selection">Выделение</option>
            </select>
          </div>
          <div>
            <label htmlFor="recognition-track">Аудиодорожка</label>
            <select
              id="recognition-track"
              value={scopeTrack}
              disabled={
                busy || recognitionBusy || recognitionTracks.length === 0
              }
              onChange={(event) => setScopeTrack(event.target.value)}
            >
              {recognitionTracks.length === 0 && (
                <option value="">Дорожки ещё не рассчитаны</option>
              )}
              {recognitionTracks.map((track) => (
                <option key={track.trackIndex} value={track.trackIndex}>
                  {track.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        {scopeMode === 'selection' && (
          <div className="split">
            <div>
              <label htmlFor="recognition-start">Начало выделения, мс</label>
              <input
                id="recognition-start"
                value={scopeStart}
                inputMode="numeric"
                placeholder="0"
                disabled={busy || recognitionBusy}
                onChange={(event) => setScopeStart(event.target.value)}
              />
            </div>
            <div>
              <label htmlFor="recognition-end">Конец выделения, мс</label>
              <input
                id="recognition-end"
                value={scopeEnd}
                inputMode="numeric"
                placeholder="5000"
                disabled={busy || recognitionBusy}
                onChange={(event) => setScopeEnd(event.target.value)}
              />
            </div>
          </div>
        )}
        {planLoading && (
          <p className="status" role="status">
            Пересчитываем объём и оценку…
          </p>
        )}
        {planError && (
          <p className="error" role="alert">
            {planError}
          </p>
        )}
        {recognitionPlan && (
          <>
            <p>
              <strong>Режим и длительность:</strong>{' '}
              {recognitionPlan.scope
                ? `${recognitionScopeLabel(recognitionPlan.scope.mode)} · ${recognitionDurationLabel(recognitionPlan.scope.durationMs)}${recognitionPlan.scope.startMs !== null && recognitionPlan.scope.endMs !== null ? ` · [${recognitionPlan.scope.startMs}; ${recognitionPlan.scope.endMs}) мс` : ''}`
                : 'объём не рассчитан'}
            </p>
            <p>
              <strong>Выбранная дорожка:</strong>{' '}
              {recognitionPlan.selectedTrack.label}
            </p>
            <p>
              <strong>Движок:</strong>{' '}
              {recognitionProviderExplanation(recognitionPlan)}
            </p>
            <p>
              <strong>Прямая стоимость:</strong> USD 0.000000 ·
              амортизированная: неизвестна.
            </p>
            <p>
              <strong>Покрытие:</strong>{' '}
              {recognitionPlan.coverage
                ? `${recognitionPlan.coverage.coveredIntervals.length} покрытых интервалов, ${recognitionPlan.coverage.missingIntervals.length} отсутствующих${recognitionPlan.coverage.cacheHit ? ' · результат будет переиспользован через очередь' : ''}.`
                : 'данные о покрытии отсутствуют.'}
            </p>
          </>
        )}
        {!recognitionPlan && !planLoading && !planError && effectiveSource && (
          <p className="meta">
            Выберите режим и корректные границы, чтобы рассчитать объём.
          </p>
        )}
        <p>
          <strong>Ручной маршрут:</strong>{' '}
          {recognitionPlan?.manualImportAvailable !== false
            ? 'импорт SRT, VTT или JSON доступен без настройки провайдера.'
            : 'ручной импорт недоступен.'}
        </p>
        <div className="actions">
          <button
            type="button"
            disabled={
              busy ||
              recognitionBusy ||
              planLoading ||
              Boolean(planError) ||
              !recognitionAutomaticStartAvailable(recognitionPlan)
            }
            onClick={() => void executeRecognition()}
          >
            {recognitionBusy ? 'Выполняем…' : 'Запустить распознавание'}
          </button>
        </div>
        {recognitionError && (
          <p className="error" role="alert">
            {recognitionError}
          </p>
        )}
        {recognitionMessage && (
          <p className="status" role="status">
            {recognitionMessage}
          </p>
        )}
        {operation && (
          <div>
            <h3>Операция распознавания</h3>
            <dl>
              <dt>ID</dt>
              <dd>{operation.id}</dd>
              <dt>Статус</dt>
              <dd>{recognitionOperationStateLabel(operation.status)}</dd>
              <dt>Движок</dt>
              <dd>clipyyy · Whisper small · русский язык</dd>
              <dt>Содержимое</dt>
              <dd>{recognitionResultStateLabel(operation.resultState)}</dd>
              <dt>Конфликты покрытия</dt>
              <dd>{operation.conflictCount}</dd>
              <dt>Результат</dt>
              <dd>
                {operation.resultRef
                  ? `${operation.resultRef.transcriptId} · редакция ${operation.resultRef.revision}`
                  : 'пока отсутствует'}
              </dd>
              <dt>Ошибка</dt>
              <dd>
                {operation.status === 'failed'
                  ? (operation.error?.code ?? 'ошибка без кода')
                  : (operation.error?.code ?? 'нет')}
              </dd>
              <dt>Прямая / амортизированная стоимость</dt>
              <dd>USD 0.000000 / неизвестна</dd>
              <dt>Ресурсы</dt>
              <dd>
                {operation.resources
                  ? `${operation.resources.wallMs} мс · CPU ${operation.resources.cpuMs} мс · пик памяти ${operation.resources.peakRssBytes} Б · диск ${operation.resources.diskBytes} Б · ошибок ${operation.resources.errorCount}`
                  : 'пока не зафиксированы'}
              </dd>
              <dt>Ручной импорт</dt>
              <dd>
                {operation.manualImportAvailable
                  ? 'доступен: SRT, VTT или JSON'
                  : 'недоступен'}
              </dd>
            </dl>
            {recognitionCanCancel(operation.status) && (
              <div className="actions">
                <button
                  type="button"
                  disabled={busy || recognitionBusy}
                  onClick={() => void cancelRecognition()}
                >
                  Отменить операцию
                </button>
              </div>
            )}
            {operation.status === 'succeeded' &&
              operation.resultState === 'empty' && (
                <p className="status">
                  Речь не обнаружена. Пустой результат не добавлен как обычная
                  расшифровка.
                </p>
              )}
          </div>
        )}
      </section>

      <hr />
      {loading ? (
        <p>Загружаем транскрипции…</p>
      ) : transcripts.length === 0 ? (
        <p className="meta">Титров пока нет. Импортируйте SRT, VTT или JSON.</p>
      ) : (
        <>
          <label htmlFor="transcript-select">Транскрипция</label>
          <select
            id="transcript-select"
            value={selectedId}
            disabled={busy}
            onChange={(event) => setSelectedId(event.target.value)}
          >
            {transcripts.map((transcript) => (
              <option key={transcript.id} value={transcript.id}>
                {transcript.id} · редакция {transcript.revision} · реплик{' '}
                {transcript.segments.length}
              </option>
            ))}
          </select>
          <div className="caption-search">
            <label htmlFor="caption-search">Поиск по репликам</label>
            <input
              id="caption-search"
              value={searchQuery}
              placeholder="Слово или фраза"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery.trim() && (
              <p className="meta">
                Найдено: {matches.length}. Переход открывает интервал всей
                реплики; положение отдельного слова не определяется.
              </p>
            )}
            {searchQuery.trim() && matches.length === 0 && (
              <p className="meta">Совпадений нет.</p>
            )}
            {matches.length > 0 && (
              <div className="caption-match-list">
                {matches.map((match) => (
                  <button
                    type="button"
                    className="caption-match"
                    key={`${match.transcriptId}:${match.revision}:${match.segmentIndex}`}
                    disabled={!onSeek}
                    onClick={() => onSeek?.(match)}
                  >
                    <strong>
                      {formatTimecodeMs(match.startMs)}–
                      {formatTimecodeMs(match.endMs)}
                    </strong>
                    <span>{match.text}</span>
                    <span className="meta">
                      {match.transcriptId} · редакция {match.revision} ·{' '}
                      {match.startMs}–{match.endMs} мс
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {selected && (
            <>
              <p className="meta">
                Редакция {selected.revision}. Предыдущие версии сохранены на
                сервере.
              </p>
              <form onSubmit={(event) => void save(event)}>
                <div className="caption-segments">
                  {draft.map((segment, index) => (
                    <div className="caption-segment" key={index}>
                      <div className="split">
                        <label>
                          Начало, мс
                          <input
                            value={segment.start}
                            disabled={busy}
                            onChange={(event) =>
                              updateSegment(index, {
                                start: event.target.value,
                              })
                            }
                          />
                        </label>
                        <label>
                          Конец, мс
                          <input
                            value={segment.end}
                            disabled={busy}
                            onChange={(event) =>
                              updateSegment(index, { end: event.target.value })
                            }
                          />
                        </label>
                      </div>
                      <label>
                        Текст реплики
                        <textarea
                          value={segment.text}
                          disabled={busy}
                          onChange={(event) =>
                            updateSegment(index, { text: event.target.value })
                          }
                        />
                      </label>
                      <div className="actions">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => splitSegment(index)}
                        >
                          Разделить
                        </button>
                        <button
                          type="button"
                          disabled={busy || index === draft.length - 1}
                          onClick={() => mergeWithNext(index)}
                        >
                          Объединить со следующей
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
                <button type="submit" disabled={busy}>
                  {busy ? 'Сохраняем…' : 'Сохранить новую редакцию'}
                </button>
              </form>
              <hr />
              <h3>Выгрузка без видео</h3>
              <div className="split">
                <label>
                  Начало фрагмента
                  <input
                    value={exportStart}
                    placeholder="необязательно"
                    disabled={busy}
                    onChange={(event) => setExportStart(event.target.value)}
                  />
                </label>
                <label>
                  Конец фрагмента
                  <input
                    value={exportEnd}
                    placeholder="необязательно"
                    disabled={busy}
                    onChange={(event) => setExportEnd(event.target.value)}
                  />
                </label>
              </div>
              <div className="actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void exportTranscript('srt')}
                >
                  Скачать SRT
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void exportTranscript('ass')}
                >
                  Скачать ASS
                </button>
              </div>
            </>
          )}
        </>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="status" role="status">
          {message}
        </p>
      )}
    </>
  );
}

import {
  type ChangeEvent,
  type FormEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  ClipFlowApi,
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

const client = new ClipFlowApi();

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Не удалось выполнить действие с титрами.';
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

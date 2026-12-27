import { useEffect, useRef, useState } from 'react';
import {
  ClipFlowApi,
  formatBytes,
  HighlightConflictError,
  type HighlightCreateInput,
  type HighlightFrameDirection,
  type HighlightSceneView,
  type SourceWindowPreviewView,
  type WorkArtifactView,
} from './api.js';
import type { CaptionSceneSeek } from './captions.js';
import {
  formatTimecodeMs,
  type HighlightDraft,
  isEditableTarget,
  markerKeyAction,
  parseHighlightDraft,
  parseTimecodeMs,
  previewHighlightTiming,
  type SceneWindowKind,
  sceneCoordinates,
  sceneWindow,
} from './highlights.js';
import {
  absoluteSourceMs,
  createSourceWindowController,
  localWindowMs,
  previewErrorMessage,
  SOURCE_WINDOW_PROFILE,
  type SourceWindowController,
  sourceWindowContextKey,
  sourceWindowHasAudio,
  sourceWindowQualityText,
} from './source-preview.js';

const client = new ClipFlowApi();
const CONTEXT_MS = 5_000;

type StoredHighlightDraft = {
  selectedId: string;
  draft: HighlightDraft;
};

type DisplayedFrame = {
  url: string;
  timestampMs: number;
  frameIndex: number;
  totalFrames: number;
  cached: boolean;
};

type DisplayedThumbnail = {
  url: string;
  positionMs: number;
  actualTimestampMs: number;
  sizeBytes: number;
  width: number;
  height: number;
  cached: boolean;
};

type BuiltHighlight = { input: HighlightCreateInput } | { error: string };

function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message
    : 'Не удалось выполнить действие с разметкой.';
}

function artifactDurationMs(item: WorkArtifactView | undefined): number | null {
  if (!item) return null;
  const probe = item.link.metadata.probe;
  if (probe === null || typeof probe !== 'object' || Array.isArray(probe))
    return null;
  const durationMs = (probe as Record<string, unknown>).durationMs;
  return Number.isSafeInteger(durationMs) && (durationMs as number) > 0
    ? (durationMs as number)
    : null;
}

function draftFromScene(scene: HighlightSceneView): HighlightDraft {
  return {
    sourceArtifactId: scene.sourceArtifactId ?? '',
    sourceDurationMs: String(scene.sourceDurationMs),
    startMs: String(scene.startMs),
    punchlineMs: scene.punchlineMs === null ? '' : String(scene.punchlineMs),
    endMs: String(scene.endMs),
    leadMs: String(scene.leadMs),
  };
}

function emptyDraft(videos: WorkArtifactView[]): HighlightDraft {
  const first = videos[0];
  const durationMs = artifactDurationMs(first);
  return {
    sourceArtifactId: first?.artifact.id ?? '',
    sourceDurationMs: durationMs === null ? '' : String(durationMs),
    startMs: '0',
    punchlineMs: '',
    endMs: durationMs === null ? '' : String(durationMs),
    leadMs: '0',
  };
}

function storageKey(workId: string): string {
  return `clipflow:highlight-draft:${workId}`;
}

function readStoredDraft(workId: string): StoredHighlightDraft | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(storageKey(workId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !('selectedId' in parsed) ||
      typeof parsed.selectedId !== 'string' ||
      !('draft' in parsed)
    )
      return null;
    const draft = parseHighlightDraft(JSON.stringify(parsed.draft));
    return draft ? { selectedId: parsed.selectedId, draft } : null;
  } catch {
    return null;
  }
}

function buildHighlightInput(
  draft: HighlightDraft,
  videos: WorkArtifactView[],
): BuiltHighlight {
  const sourceArtifactId = draft.sourceArtifactId.trim() || null;
  const video = videos.find((item) => item.artifact.id === sourceArtifactId);
  const durationMs =
    artifactDurationMs(video) ?? parseTimecodeMs(draft.sourceDurationMs);
  const startMs = parseTimecodeMs(draft.startMs);
  const endMs = parseTimecodeMs(draft.endMs);
  const punchlineMs = draft.punchlineMs.trim()
    ? parseTimecodeMs(draft.punchlineMs)
    : null;
  const leadMs = draft.leadMs.trim() ? parseTimecodeMs(draft.leadMs) : 0;
  if (startMs === null || endMs === null)
    return {
      error: 'Введите начало и конец сцены с точностью до миллисекунд.',
    };
  if (leadMs === null)
    return { error: 'Опережение G должно быть целым числом мс.' };
  if (draft.punchlineMs.trim() && punchlineMs === null)
    return { error: 'Введите M с точностью до миллисекунд.' };
  if (sourceArtifactId === null && (durationMs === null || durationMs <= 0))
    return { error: 'Для черновика без записи укажите длительность.' };
  if (startMs < 0 || endMs <= startMs)
    return { error: 'Конец сцены должен быть позже начала.' };
  if (durationMs !== null && endMs > durationMs)
    return {
      error: `Границы сцены превышают длительность записи (${durationMs} мс).`,
    };
  if (punchlineMs !== null && (punchlineMs <= startMs || punchlineMs >= endMs))
    return { error: 'M должна находиться строго внутри S–E.' };
  return {
    input: {
      ...(sourceArtifactId === null
        ? { sourceArtifactId: null, sourceDurationMs: durationMs as number }
        : {
            sourceArtifactId,
            ...(durationMs === null ? {} : { sourceDurationMs: durationMs }),
          }),
      startMs,
      punchlineMs,
      endMs,
      leadMs,
    },
  };
}

function sameAsScene(
  draft: HighlightDraft,
  scene: HighlightSceneView,
): boolean {
  const expected = draftFromScene(scene);
  return (
    draft.sourceArtifactId === expected.sourceArtifactId &&
    parseTimecodeMs(draft.sourceDurationMs) === scene.sourceDurationMs &&
    parseTimecodeMs(draft.startMs) === scene.startMs &&
    (draft.punchlineMs.trim() ? parseTimecodeMs(draft.punchlineMs) : null) ===
      scene.punchlineMs &&
    parseTimecodeMs(draft.endMs) === scene.endMs &&
    (draft.leadMs.trim() ? parseTimecodeMs(draft.leadMs) : 0) === scene.leadMs
  );
}

export interface SceneRenderSelection {
  sourceArtifactId: string;
  startMs: number;
  endMs: number;
  punchlineMs: number;
  leadMs: number;
}

export function HighlightEditor({
  workId,
  csrfToken,
  videos,
  seekRequest,
  onRenderSelection,
}: {
  workId: string;
  csrfToken: string;
  videos: WorkArtifactView[];
  seekRequest?: CaptionSceneSeek | null;
  onRenderSelection?: (scene: SceneRenderSelection) => void;
}) {
  const [initialVideos] = useState(() => videos);
  const [stored] = useState(() => readStoredDraft(workId));
  const [scenes, setScenes] = useState<HighlightSceneView[]>([]);
  const [selectedId, setSelectedId] = useState(stored?.selectedId ?? '');
  const [draft, setDraft] = useState<HighlightDraft>(
    () => stored?.draft ?? emptyDraft(initialVideos),
  );
  const [hydrated, setHydrated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [lostPunchlineMs, setLostPunchlineMs] = useState<number | null>(null);
  const [windowKind, setWindowKind] = useState<SceneWindowKind>('scene');
  const [cursorMs, setCursorMs] = useState(0);
  const [sourceWindow, setSourceWindow] =
    useState<SourceWindowPreviewView | null>(null);
  const [sourceWindowKey, setSourceWindowKey] = useState('');
  const [sourceWindowBusy, setSourceWindowBusy] = useState(false);
  const [sourceWindowContentBusy, setSourceWindowContentBusy] = useState(false);
  const [sourceWindowContentUrl, setSourceWindowContentUrl] = useState<
    string | null
  >(null);
  const [sourceWindowError, setSourceWindowError] = useState('');
  const [sourceWindowNotice, setSourceWindowNotice] = useState('');
  const [captionPreviewSourceId, setCaptionPreviewSourceId] = useState('');
  const [frame, setFrame] = useState<DisplayedFrame | null>(null);
  const [frameBusy, setFrameBusy] = useState(false);
  const [thumbnail, setThumbnail] = useState<DisplayedThumbnail | null>(null);
  const [thumbnailBusy, setThumbnailBusy] = useState(false);
  const [thumbnailError, setThumbnailError] = useState('');
  const [jsonText, setJsonText] = useState('');
  const [jsonBusy, setJsonBusy] = useState(false);
  const playerRef = useRef<HTMLVideoElement | null>(null);
  const frameRequestRef = useRef<AbortController | null>(null);
  const frameUrlRef = useRef<string | null>(null);
  const frameGenerationRef = useRef(0);
  const thumbnailRequestRef = useRef<AbortController | null>(null);
  const thumbnailUrlRef = useRef<string | null>(null);
  const thumbnailGenerationRef = useRef(0);
  const previewControllerRef = useRef<SourceWindowController | null>(null);
  const previewOperationRef = useRef(0);
  const programmaticSeekRef = useRef(false);
  const handledSeekRequestRef = useRef(0);

  const selectedScene = scenes.find((scene) => scene.id === selectedId);
  const sourceVideo = videos.find(
    (item) => item.artifact.id === draft.sourceArtifactId,
  );
  const captionPreviewVideo = videos.find(
    (item) => item.artifact.id === captionPreviewSourceId,
  );
  const parsedStart = parseTimecodeMs(draft.startMs);
  const parsedEnd = parseTimecodeMs(draft.endMs);
  const parsedPunchline = draft.punchlineMs.trim()
    ? parseTimecodeMs(draft.punchlineMs)
    : null;
  const parsedLead = draft.leadMs.trim() ? parseTimecodeMs(draft.leadMs) : 0;
  const parsedDuration = parseTimecodeMs(draft.sourceDurationMs);
  const previewDuration =
    parsedDuration ??
    artifactDurationMs(sourceVideo) ??
    selectedScene?.sourceDurationMs ??
    null;
  const effectiveScene =
    parsedStart !== null && parsedEnd !== null && parsedEnd > parsedStart
      ? {
          sourceDurationMs: Math.max(previewDuration ?? parsedEnd, parsedEnd),
          startMs: parsedStart,
          punchlineMs:
            parsedPunchline !== null &&
            parsedPunchline > parsedStart &&
            parsedPunchline < parsedEnd
              ? parsedPunchline
              : null,
          endMs: parsedEnd,
        }
      : selectedScene;
  const renderSelection: SceneRenderSelection | null =
    sourceVideo?.link.role === 'video' &&
    parsedStart !== null &&
    parsedEnd !== null &&
    parsedPunchline !== null &&
    parsedLead !== null &&
    parsedStart < parsedPunchline &&
    parsedPunchline < parsedEnd &&
    parsedLead < parsedPunchline - parsedStart
      ? {
          sourceArtifactId: sourceVideo.artifact.id,
          startMs: parsedStart,
          endMs: parsedEnd,
          punchlineMs: parsedPunchline,
          leadMs: parsedLead,
        }
      : null;
  const currentWindow =
    effectiveScene == null
      ? null
      : sceneWindow(effectiveScene, windowKind, CONTEXT_MS);
  const coordinates =
    effectiveScene && currentWindow
      ? sceneCoordinates(effectiveScene, currentWindow, cursorMs)
      : null;
  const timing =
    parsedStart !== null &&
    parsedEnd !== null &&
    parsedLead !== null &&
    (parsedPunchline === null ||
      (parsedPunchline > parsedStart && parsedPunchline < parsedEnd))
      ? previewHighlightTiming({
          startMs: parsedStart,
          punchlineMs: parsedPunchline,
          endMs: parsedEnd,
          leadMs: parsedLead,
        })
      : null;
  const dirty = selectedScene ? !sameAsScene(draft, selectedScene) : true;
  const windowContext = sourceWindowContextKey({
    sourceArtifactId: draft.sourceArtifactId,
    sourceDurationMs: previewDuration,
    startMs: parsedStart,
    punchlineMs: parsedPunchline,
    endMs: parsedEnd,
  });

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    client
      .listHighlights(workId)
      .then((list) => {
        if (cancelled) return;
        setScenes(list);
        if (!stored) {
          const first = list[0];
          if (first) {
            setSelectedId(first.id);
            setDraft(draftFromScene(first));
          } else {
            setSelectedId('');
            setDraft(emptyDraft(initialVideos));
          }
        } else if (
          stored.selectedId &&
          !list.some((scene) => scene.id === stored.selectedId)
        ) {
          setSelectedId('');
        }
        setHydrated(true);
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;
        setError(errorText(loadError));
        setHydrated(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [workId, stored, initialVideos]);

  useEffect(() => {
    if (!hydrated || stored || scenes.length > 0) return;
    if (draft.sourceArtifactId || draft.sourceDurationMs) return;
    setDraft(emptyDraft(videos));
  }, [
    hydrated,
    stored,
    scenes.length,
    draft.sourceArtifactId,
    draft.sourceDurationMs,
    videos,
  ]);

  useEffect(() => {
    if (!hydrated) return;
    try {
      window.localStorage.setItem(
        storageKey(workId),
        JSON.stringify({ selectedId, draft }),
      );
    } catch {
      // Draft persistence is best effort; the in-memory form stays intact.
    }
  }, [hydrated, workId, selectedId, draft]);

  useEffect(() => {
    const controller = previewControllerRef.current;
    if (!controller?.setContext(windowContext)) return;
    previewOperationRef.current += 1;
    resetWindowView();
  }, [windowContext]);

  useEffect(
    () => () => {
      frameGenerationRef.current += 1;
      frameRequestRef.current?.abort();
      if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
      thumbnailGenerationRef.current += 1;
      thumbnailRequestRef.current?.abort();
      if (thumbnailUrlRef.current) URL.revokeObjectURL(thumbnailUrlRef.current);
      previewControllerRef.current?.dispose();
    },
    [],
  );

  useEffect(() => {
    if (!seekRequest || handledSeekRequestRef.current >= seekRequest.requestId)
      return;
    const target = videos.find(
      (item) => item.artifact.id === seekRequest.sourceArtifactId,
    );
    if (!target) {
      setError(
        'Видеоисточник реплики не найден среди записей для разметки сцены.',
      );
      return;
    }
    handledSeekRequestRef.current = seekRequest.requestId;
    void openCaptionSeek(target, seekRequest.startMs);
  }, [seekRequest, videos]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isEditableTarget(event.target)) return;
      const action = markerKeyAction(event.key);
      if (!action) return;
      const player = playerRef.current;
      if (!player || !sourceWindow) return;
      if (
        captionPreviewSourceId &&
        captionPreviewSourceId !== draft.sourceArtifactId
      )
        return;
      event.preventDefault();
      const positionMs = Math.round(
        absoluteSourceMs(sourceWindow.offsetMs, player.currentTime * 1000),
      );
      const field =
        action === 'start'
          ? 'startMs'
          : action === 'punchline'
            ? 'punchlineMs'
            : 'endMs';
      if (field === 'punchlineMs') {
        setDraft((current) => ({
          ...current,
          punchlineMs: String(positionMs),
        }));
        setLostPunchlineMs(null);
      } else {
        applyBoundary(field, String(positionMs));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [captionPreviewSourceId, draft, sourceWindow]);

  function applyBoundary(field: 'startMs' | 'endMs', value: string): void {
    const next = { ...draft, [field]: value };
    const nextStart = parseTimecodeMs(next.startMs);
    const nextEnd = parseTimecodeMs(next.endMs);
    const currentPunchline = next.punchlineMs.trim()
      ? parseTimecodeMs(next.punchlineMs)
      : null;
    if (
      nextStart !== null &&
      nextEnd !== null &&
      currentPunchline !== null &&
      (currentPunchline <= nextStart || currentPunchline >= nextEnd)
    ) {
      next.punchlineMs = '';
      setLostPunchlineMs(currentPunchline);
    } else if (currentPunchline !== null) {
      setLostPunchlineMs(null);
    }
    setDraft(next);
    setMessage('');
  }

  function cancelWindowPreview(disposeController = false): void {
    previewOperationRef.current += 1;
    if (disposeController) {
      previewControllerRef.current?.dispose();
      previewControllerRef.current = null;
    } else {
      previewControllerRef.current?.cancel();
    }
    resetWindowView();
  }

  function resetWindowView(): void {
    setSourceWindow(null);
    setSourceWindowKey('');
    setSourceWindowBusy(false);
    setSourceWindowContentBusy(false);
    setSourceWindowContentUrl(null);
    setSourceWindowError('');
    setSourceWindowNotice('');
    setCaptionPreviewSourceId('');
  }

  function clearFrames(): void {
    frameGenerationRef.current += 1;
    frameRequestRef.current?.abort();
    frameRequestRef.current = null;
    if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
    frameUrlRef.current = null;
    setFrame(null);
    setFrameBusy(false);
  }

  function clearThumbnails(): void {
    thumbnailGenerationRef.current += 1;
    thumbnailRequestRef.current?.abort();
    thumbnailRequestRef.current = null;
    if (thumbnailUrlRef.current) URL.revokeObjectURL(thumbnailUrlRef.current);
    thumbnailUrlRef.current = null;
    setThumbnail(null);
    setThumbnailBusy(false);
    setThumbnailError('');
  }

  function selectScene(scene: HighlightSceneView | null): void {
    clearFrames();
    cancelWindowPreview();
    setLostPunchlineMs(null);
    setError('');
    setMessage('');
    setWindowKind('scene');
    if (scene) {
      setSelectedId(scene.id);
      setDraft(draftFromScene(scene));
    } else {
      setSelectedId('');
      setDraft({
        ...emptyDraft(videos),
        sourceArtifactId: draft.sourceArtifactId,
        sourceDurationMs:
          draft.sourceDurationMs || String(previewDuration ?? ''),
      });
    }
  }

  function replaceScene(scene: HighlightSceneView): void {
    setScenes((current) =>
      current.some((item) => item.id === scene.id)
        ? current.map((item) => (item.id === scene.id ? scene : item))
        : [...current, scene],
    );
  }

  async function save(): Promise<void> {
    if (saving) return;
    const built = buildHighlightInput(draft, videos);
    if ('error' in built) {
      setError(built.error);
      return;
    }
    setSaving(true);
    setError('');
    setMessage('');
    try {
      if (selectedScene) {
        try {
          const updated = await client.updateHighlight(
            workId,
            selectedScene.id,
            selectedScene.revision,
            built.input,
            csrfToken,
          );
          replaceScene(updated);
          setSelectedId(updated.id);
          setDraft(draftFromScene(updated));
          setMessage(`Сцена сохранена: редакция ${updated.revision}.`);
        } catch (saveError) {
          if (!(saveError instanceof HighlightConflictError)) throw saveError;
          const copy = await client.createHighlight(
            workId,
            built.input,
            csrfToken,
          );
          setScenes((current) => [
            ...current.map((item) =>
              item.id === saveError.current.id ? saveError.current : item,
            ),
            copy,
          ]);
          setSelectedId(copy.id);
          setDraft(draftFromScene(copy));
          setMessage(
            `Конфликт: локальная правка сохранена копией ${copy.id}. Серверная редакция ${saveError.currentRevision} не перезаписана.`,
          );
        }
      } else {
        const created = await client.createHighlight(
          workId,
          built.input,
          csrfToken,
        );
        replaceScene(created);
        setSelectedId(created.id);
        setDraft(draftFromScene(created));
        setMessage(`Сцена ${created.id} создана.`);
      }
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setSaving(false);
    }
  }

  function seekTo(sourceMs: number): void {
    const player = playerRef.current;
    setCursorMs(sourceMs);
    if (!player || !sourceWindow) return;
    if (
      sourceMs < sourceWindow.actual.startMs ||
      sourceMs > sourceWindow.actual.endMs
    )
      return;
    const target = localWindowMs(
      sourceMs,
      sourceWindow.offsetMs,
      sourceWindow.durationMs,
    );
    programmaticSeekRef.current = true;
    player.currentTime = target / 1000;
  }

  async function prepareSourceWindow(kind: SceneWindowKind): Promise<void> {
    if (!effectiveScene || !sourceVideo) return;
    const range = sceneWindow(effectiveScene, kind, CONTEXT_MS);
    setWindowKind(kind);
    clearFrames();
    clearThumbnails();
    cancelWindowPreview();
    if (range.endMs <= range.startMs) {
      setSourceWindowError(
        'Для этого контекста нет допустимого диапазона внутри источника.',
      );
      return;
    }
    const operation = previewOperationRef.current;
    setSourceWindowBusy(true);
    try {
      let controller = previewControllerRef.current;
      if (!controller) {
        controller = createSourceWindowController(client, workId, csrfToken);
        previewControllerRef.current = controller;
      }
      controller.setContext(windowContext);
      const result = await controller.prepare(
        {
          sourceArtifactId: sourceVideo.artifact.id,
          startMs: range.startMs,
          endMs: range.endMs,
          profile: SOURCE_WINDOW_PROFILE,
        },
        windowContext,
      );
      if (operation !== previewOperationRef.current || !result.applied) return;
      setSourceWindowKey(result.key);
      setSourceWindow(result.preview);
      setCursorMs(result.preview.actual.startMs);
      setSourceWindowNotice(
        result.reused
          ? 'Метаданные окна взяты из кеша. Байты ещё не запрашивались.'
          : 'Окно подготовлено сервером. Байты ещё не передавались в браузер.',
      );
    } catch (windowError) {
      if (operation !== previewOperationRef.current) return;
      setSourceWindowError(previewErrorMessage(windowError));
    } finally {
      if (operation === previewOperationRef.current) setSourceWindowBusy(false);
    }
  }

  async function loadSourceWindowContent(): Promise<void> {
    if (
      !sourceWindow ||
      !sourceWindowKey ||
      sourceWindowContentBusy ||
      sourceWindowContentUrl
    )
      return;
    const controller = previewControllerRef.current;
    if (!controller) {
      setSourceWindowError('Сначала подготовьте окно просмотра.');
      return;
    }
    const operation = previewOperationRef.current;
    setSourceWindowContentBusy(true);
    setSourceWindowError('');
    setSourceWindowNotice('');
    try {
      const result = await controller.loadContent(
        sourceWindowKey,
        sourceWindow,
        windowContext,
      );
      if (operation !== previewOperationRef.current || !result.applied) return;
      setSourceWindowContentUrl(result.url);
      setSourceWindowNotice(
        result.reused
          ? `Окно взято из локального кеша: ${formatBytes(sourceWindow.sizeBytes)}.`
          : `Ограниченное окно загружено: ${formatBytes(sourceWindow.sizeBytes)}.`,
      );
    } catch (contentError) {
      if (operation !== previewOperationRef.current) return;
      setSourceWindowContentUrl(null);
      setSourceWindowError(previewErrorMessage(contentError));
    } finally {
      if (operation === previewOperationRef.current)
        setSourceWindowContentBusy(false);
    }
  }

  async function openCaptionSeek(
    target: WorkArtifactView,
    sourceMs: number,
  ): Promise<void> {
    const durationMs = artifactDurationMs(target);
    if (durationMs === null) {
      setError('У видеоисточника реплики неизвестна длительность.');
      return;
    }
    if (
      !Number.isSafeInteger(sourceMs) ||
      sourceMs < 0 ||
      sourceMs >= durationMs
    ) {
      setError('Время реплики выходит за границы видеоисточника.');
      return;
    }

    const range = {
      startMs: sourceMs,
      endMs: Math.min(durationMs, sourceMs + CONTEXT_MS),
    };
    const context = sourceWindowContextKey({
      sourceArtifactId: target.artifact.id,
      sourceDurationMs: durationMs,
      startMs: range.startMs,
      punchlineMs: null,
      endMs: range.endMs,
    });

    clearFrames();
    clearThumbnails();
    cancelWindowPreview();
    setCaptionPreviewSourceId(target.artifact.id);
    setCursorMs(sourceMs);
    setMessage(
      `Переход к реплике: ${formatTimecodeMs(sourceMs)}. Поля сцены не изменены.`,
    );

    const operation = previewOperationRef.current;
    setSourceWindowBusy(true);
    try {
      let controller = previewControllerRef.current;
      if (!controller) {
        controller = createSourceWindowController(client, workId, csrfToken);
        previewControllerRef.current = controller;
      }
      controller.setContext(context);
      const prepared = await controller.prepare(
        {
          sourceArtifactId: target.artifact.id,
          startMs: range.startMs,
          endMs: range.endMs,
          profile: SOURCE_WINDOW_PROFILE,
        },
        context,
      );
      if (operation !== previewOperationRef.current || !prepared.applied)
        return;
      setSourceWindowKey(prepared.key);
      setSourceWindow(prepared.preview);
      setSourceWindowBusy(false);
      setSourceWindowContentBusy(true);

      const loaded = await controller.loadContent(
        prepared.key,
        prepared.preview,
        context,
      );
      if (operation !== previewOperationRef.current || !loaded.applied) return;
      setSourceWindowContentUrl(loaded.url);
      setSourceWindowNotice(
        loaded.reused
          ? `Окно реплики взято из локального кеша: ${formatBytes(prepared.preview.sizeBytes)}.`
          : `Окно реплики загружено: ${formatBytes(prepared.preview.sizeBytes)}.`,
      );
    } catch (seekError) {
      if (operation !== previewOperationRef.current) return;
      setSourceWindowContentUrl(null);
      setSourceWindowError(previewErrorMessage(seekError));
    } finally {
      if (operation === previewOperationRef.current) {
        setSourceWindowBusy(false);
        setSourceWindowContentBusy(false);
      }
    }
  }

  async function stepFrame(direction: HighlightFrameDirection): Promise<void> {
    if (!sourceVideo || frameBusy) return;
    const baseMs = frame?.timestampMs ?? cursorMs;
    frameGenerationRef.current += 1;
    const generation = frameGenerationRef.current;
    frameRequestRef.current?.abort();
    const abort = new AbortController();
    frameRequestRef.current = abort;
    setFrameBusy(true);
    setError('');
    try {
      const result = await client.getPreviewFrame(
        workId,
        sourceVideo.artifact.id,
        baseMs,
        direction,
        abort.signal,
      );
      if (abort.signal.aborted || generation !== frameGenerationRef.current)
        return;
      if (frameUrlRef.current) URL.revokeObjectURL(frameUrlRef.current);
      const url = URL.createObjectURL(result.blob);
      frameUrlRef.current = url;
      setFrame({
        url,
        timestampMs: result.timestampMs,
        frameIndex: result.frameIndex,
        totalFrames: result.totalFrames,
        cached: result.cached,
      });
      seekTo(result.timestampMs);
    } catch (frameError) {
      if (abort.signal.aborted || generation !== frameGenerationRef.current)
        return;
      setError(previewErrorMessage(frameError, errorText(frameError)));
    } finally {
      if (!abort.signal.aborted && generation === frameGenerationRef.current)
        setFrameBusy(false);
    }
  }

  async function loadThumbnail(): Promise<void> {
    if (!sourceVideo || thumbnailBusy) return;
    const positionMs =
      frame?.timestampMs ?? parsedPunchline ?? parsedStart ?? cursorMs;
    if (!Number.isSafeInteger(positionMs) || positionMs < 0) {
      setThumbnailError('Для миниатюры нужна допустимая позиция источника.');
      return;
    }
    thumbnailGenerationRef.current += 1;
    const generation = thumbnailGenerationRef.current;
    thumbnailRequestRef.current?.abort();
    const abort = new AbortController();
    thumbnailRequestRef.current = abort;
    setThumbnailBusy(true);
    setThumbnailError('');
    try {
      const thumbnails = await client.createPreviewThumbnails(
        workId,
        {
          sourceArtifactId: sourceVideo.artifact.id,
          positionsMs: [positionMs],
          profile: 'source-thumbnail-320',
        },
        csrfToken,
        abort.signal,
      );
      const item = thumbnails[0];
      if (!item) throw new Error('Сервер не вернул миниатюру.');
      const blob = await client.getPreviewContent(
        workId,
        item.contentUrl,
        abort.signal,
      );
      if (abort.signal.aborted || generation !== thumbnailGenerationRef.current)
        return;
      if (thumbnailUrlRef.current) URL.revokeObjectURL(thumbnailUrlRef.current);
      const url = URL.createObjectURL(blob);
      thumbnailUrlRef.current = url;
      setThumbnail({
        url,
        positionMs: item.positionMs,
        actualTimestampMs: item.actualTimestampMs,
        sizeBytes: item.sizeBytes,
        width: item.width,
        height: item.height,
        cached: item.cached,
      });
    } catch (thumbnailFailure) {
      if (abort.signal.aborted || generation !== thumbnailGenerationRef.current)
        return;
      setThumbnailError(previewErrorMessage(thumbnailFailure));
    } finally {
      if (generation === thumbnailGenerationRef.current)
        setThumbnailBusy(false);
    }
  }

  async function exportJson(): Promise<void> {
    if (jsonBusy) return;
    setJsonBusy(true);
    setError('');
    try {
      const manifest = await client.exportHighlights(workId);
      const text = JSON.stringify(manifest, null, 2);
      setJsonText(text);
      const url = URL.createObjectURL(
        new Blob([text], { type: 'application/json' }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `clipflow-${workId}-highlights.json`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage(`Экспортировано сцен: ${manifest.selections.length}.`);
    } catch (exportError) {
      setError(errorText(exportError));
    } finally {
      setJsonBusy(false);
    }
  }

  async function importJson(): Promise<void> {
    if (jsonBusy) return;
    let manifest: unknown;
    try {
      manifest = JSON.parse(jsonText);
    } catch {
      setError('JSON разметки не разбирается.');
      return;
    }
    setJsonBusy(true);
    setError('');
    try {
      const imported = await client.importHighlights(
        workId,
        manifest,
        csrfToken,
      );
      const list = await client.listHighlights(workId);
      setScenes(list);
      const first = imported[0];
      if (first) {
        setSelectedId(first.id);
        setDraft(draftFromScene(first));
        setLostPunchlineMs(null);
      }
      setMessage(
        `Импортировано сцен: ${imported.length}. Без записи они остаются черновиками.`,
      );
    } catch (importError) {
      setError(errorText(importError));
    } finally {
      setJsonBusy(false);
    }
  }

  async function readJsonFile(file: File | undefined): Promise<void> {
    if (!file) return;
    setJsonText(await file.text());
    setError('');
  }

  function changeSource(sourceArtifactId: string): void {
    const video = videos.find((item) => item.artifact.id === sourceArtifactId);
    const durationMs = artifactDurationMs(video);
    setDraft((current) => ({
      ...current,
      sourceArtifactId,
      ...(durationMs === null ? {} : { sourceDurationMs: String(durationMs) }),
    }));
    clearFrames();
    clearThumbnails();
    cancelWindowPreview(true);
    setWindowKind('scene');
    setCursorMs(0);
    setMessage('');
  }

  const windowLabels: Record<SceneWindowKind, string> = {
    before: 'контекст до',
    scene: 'сцена S–E',
    punchline: 'окно M',
    after: 'контекст после',
  };

  return (
    <div className="highlight-editor">
      <div className="highlight-toolbar">
        <div>
          <strong>Сцены:</strong> {scenes.length}
          {dirty && <span className="draft-badge">не сохранено</span>}
        </div>
        <div className="actions">
          <button type="button" onClick={() => selectScene(null)}>
            Новая сцена
          </button>
          <button
            type="button"
            disabled={saving || loading}
            onClick={() => void save()}
          >
            {saving ? 'Сохранение…' : 'Сохранить сцену'}
          </button>
        </div>
      </div>

      {error && <p className="error">{error}</p>}
      {message && <p className="status">{message}</p>}

      {scenes.length > 0 && (
        <div className="scene-list">
          {scenes.map((scene) => (
            <button
              type="button"
              key={scene.id}
              className={
                scene.id === selectedId ? 'scene-item selected' : 'scene-item'
              }
              onClick={() => selectScene(scene)}
            >
              <strong>{scene.id}</strong>
              <span>
                S {formatTimecodeMs(scene.startMs)} · M{' '}
                {scene.punchlineMs === null
                  ? '—'
                  : formatTimecodeMs(scene.punchlineMs)}{' '}
                · E {formatTimecodeMs(scene.endMs)}
              </span>
              <span className="meta">
                ред. {scene.revision} · {scene.draft ? 'черновик' : 'запись'} ·{' '}
                {scene.origin}
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="highlight-grid">
        <div>
          <h3>Поля сцены</h3>
          <label htmlFor="highlight-source">Запись или черновик</label>
          <select
            id="highlight-source"
            value={draft.sourceArtifactId}
            onChange={(event) => changeSource(event.target.value)}
          >
            <option value="">Черновик без записи (только длительность)</option>
            {videos.map((item) => (
              <option key={item.artifact.id} value={item.artifact.id}>
                {item.link.filename} · {item.link.role}
              </option>
            ))}
          </select>

          <label htmlFor="highlight-duration">Длительность записи, мс</label>
          <input
            id="highlight-duration"
            value={draft.sourceDurationMs}
            disabled={
              sourceVideo !== undefined &&
              artifactDurationMs(sourceVideo) !== null
            }
            placeholder="180000"
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                sourceDurationMs: event.target.value,
              }))
            }
          />

          <div className="time-fields">
            <div>
              <label htmlFor="highlight-start">S — начало</label>
              <input
                id="highlight-start"
                value={draft.startMs}
                placeholder="120000 или 02:00.000"
                onChange={(event) =>
                  applyBoundary('startMs', event.target.value)
                }
              />
              <span className="meta">
                {parsedStart === null ? '—' : formatTimecodeMs(parsedStart)}
              </span>
            </div>
            <div>
              <label htmlFor="highlight-punchline">M — шутка</label>
              <input
                id="highlight-punchline"
                value={draft.punchlineMs}
                placeholder="необязательно"
                onChange={(event) => {
                  setDraft((current) => ({
                    ...current,
                    punchlineMs: event.target.value,
                  }));
                  setLostPunchlineMs(null);
                }}
              />
              <span className="meta">
                {parsedPunchline === null
                  ? '—'
                  : formatTimecodeMs(parsedPunchline)}
              </span>
            </div>
            <div>
              <label htmlFor="highlight-end">E — конец</label>
              <input
                id="highlight-end"
                value={draft.endMs}
                placeholder="165000 или 02:45.000"
                onChange={(event) => applyBoundary('endMs', event.target.value)}
              />
              <span className="meta">
                {parsedEnd === null ? '—' : formatTimecodeMs(parsedEnd)}
              </span>
            </div>
          </div>

          <label htmlFor="highlight-lead">G — опережение, мс</label>
          <input
            id="highlight-lead"
            value={draft.leadMs}
            placeholder="500"
            onChange={(event) =>
              setDraft((current) => ({
                ...current,
                leadMs: event.target.value,
              }))
            }
          />

          {lostPunchlineMs !== null && (
            <p className="warning">
              M {formatTimecodeMs(lostPunchlineMs)} оказалась вне новых границ и
              снята. Поставьте M заново клавишей M или полем.
            </p>
          )}
          {timing && (
            <p className="meta">
              Базовая длина {formatTimecodeMs(timing.baseDurationMs)} · P{' '}
              {timing.breakMs === null ? 'не задано' : `${timing.breakMs} мс`} ·{' '}
              {timing.insertionAllowed
                ? 'вставка разрешена'
                : timing.reason === 'PUNCHLINE_REQUIRED'
                  ? 'вставка недоступна без M'
                  : 'вставка заблокирована: P ≤ 0'}
            </p>
          )}
          {onRenderSelection && renderSelection && (
            <button
              type="button"
              onClick={() => onRenderSelection(renderSelection)}
            >
              Перенести границы и M во вставку
            </button>
          )}
          <p className="meta">
            Клавиши вне полей: I — начало, M — шутка, O — конец. Значения
            вводятся в миллисекундах или `мм:сс.ммм`.
          </p>
        </div>

        <div>
          <h3>Плеер и контекст</h3>
          {sourceVideo ? (
            <>
              <dl className="source-record-meta">
                <dt>Запись</dt>
                <dd>
                  {sourceVideo.link.filename} · {sourceVideo.link.role}
                </dd>
                <dt>Размер записи</dt>
                <dd>{formatBytes(sourceVideo.artifact.sizeBytes)}</dd>
                <dt>Длительность</dt>
                <dd>
                  {previewDuration === null
                    ? '—'
                    : `${formatTimecodeMs(previewDuration)} · ${previewDuration} мс`}
                </dd>
              </dl>
              <p className="meta">
                Оригинал не передаётся в браузер и не запрашивается при
                открытии. Сначала сервер готовит короткое окно и возвращает его
                фактические метаданные; байты загружаются только отдельным явным
                действием.
              </p>
              {captionPreviewVideo && (
                <p className="notice">
                  {captionPreviewVideo.artifact.id !==
                  draft.sourceArtifactId ? (
                    <>
                      Открыт источник реплики{' '}
                      <strong>{captionPreviewVideo.link.filename}</strong>. Поля
                      и выбранная сцена не изменены.{' '}
                    </>
                  ) : (
                    'Открыто время реплики. Поля сцены не изменены. '
                  )}
                  {captionPreviewVideo.artifact.id !==
                    draft.sourceArtifactId && (
                    <button
                      type="button"
                      onClick={() => {
                        if (effectiveScene)
                          void prepareSourceWindow(windowKind);
                        else resetWindowView();
                      }}
                    >
                      Вернуться к сцене
                    </button>
                  )}
                </p>
              )}
              <div className="actions">
                <button
                  type="button"
                  disabled={!effectiveScene || sourceWindowBusy}
                  onClick={() => void prepareSourceWindow('before')}
                >
                  Подготовить контекст до −5 с
                </button>
                <button
                  type="button"
                  disabled={!effectiveScene || sourceWindowBusy}
                  onClick={() => void prepareSourceWindow('scene')}
                >
                  Подготовить сцену S–E
                </button>
                <button
                  type="button"
                  disabled={!effectiveScene || sourceWindowBusy}
                  onClick={() => void prepareSourceWindow('punchline')}
                >
                  Подготовить окно M
                </button>
                <button
                  type="button"
                  disabled={!effectiveScene || sourceWindowBusy}
                  onClick={() => void prepareSourceWindow('after')}
                >
                  Подготовить контекст после +5 с
                </button>
              </div>
              {sourceWindowBusy && (
                <p className="status">Сервер готовит ограниченное окно…</p>
              )}
              {sourceWindowError && (
                <p role="alert" className="error">
                  {sourceWindowError}
                </p>
              )}
              {sourceWindowNotice && (
                <p className="status">{sourceWindowNotice}</p>
              )}
              {sourceWindow && (
                <div className="preview-metadata">
                  <p>
                    <strong>Фактический диапазон:</strong>{' '}
                    {formatTimecodeMs(sourceWindow.actual.startMs)}–
                    {formatTimecodeMs(sourceWindow.actual.endMs)} ·{' '}
                    {sourceWindow.durationMs} мс
                  </p>
                  <p>
                    <strong>offsetMs:</strong> {sourceWindow.offsetMs} мс ·
                    preview {sourceWindow.previewId}
                  </p>
                  <p>
                    <strong>Размер окна:</strong>{' '}
                    {formatBytes(sourceWindow.sizeBytes)} (
                    {sourceWindow.sizeBytes} Б)
                  </p>
                  <p>
                    <strong>Качество:</strong>{' '}
                    {sourceWindowQualityText(sourceWindow)}
                  </p>
                  <p>
                    <strong>Звук:</strong>{' '}
                    {sourceWindowHasAudio(sourceWindow)
                      ? 'есть'
                      : 'отсутствует'}{' '}
                    · {sourceWindow.cached ? 'серверный кэш' : 'новое окно'}
                  </p>
                </div>
              )}
              {sourceWindow && !sourceWindowContentUrl && (
                <div className="actions">
                  <button
                    type="button"
                    disabled={sourceWindowContentBusy}
                    onClick={() => void loadSourceWindowContent()}
                  >
                    {sourceWindowContentBusy
                      ? `Загружаем ${formatBytes(sourceWindow.sizeBytes)}…`
                      : `Загрузить окно (${formatBytes(sourceWindow.sizeBytes)})`}
                  </button>
                </div>
              )}
              {sourceWindow && sourceWindowContentUrl && (
                <video
                  key={`${sourceWindow.previewId}:${sourceWindowContentUrl}`}
                  ref={playerRef}
                  className="highlight-player"
                  controls
                  src={sourceWindowContentUrl}
                  onLoadedMetadata={(event) => {
                    const target = Math.min(
                      sourceWindow.actual.endMs,
                      Math.max(sourceWindow.actual.startMs, cursorMs),
                    );
                    programmaticSeekRef.current = true;
                    event.currentTarget.currentTime =
                      localWindowMs(
                        target,
                        sourceWindow.offsetMs,
                        sourceWindow.durationMs,
                      ) / 1000;
                    setCursorMs(target);
                  }}
                  onTimeUpdate={(event) => {
                    setCursorMs(
                      Math.round(
                        absoluteSourceMs(
                          sourceWindow.offsetMs,
                          event.currentTarget.currentTime * 1000,
                        ),
                      ),
                    );
                    if (!programmaticSeekRef.current) setFrame(null);
                  }}
                  onSeeking={() => {
                    if (!programmaticSeekRef.current) setFrame(null);
                  }}
                  onSeeked={() => {
                    programmaticSeekRef.current = false;
                  }}
                >
                  <track kind="captions" label="Субтитры окна" />
                </video>
              )}
            </>
          ) : (
            <p className="meta">
              Выберите локальную запись или работайте с черновиком только по
              длительности.
            </p>
          )}

          <div className="actions">
            <button
              type="button"
              disabled={parsedStart === null}
              onClick={() => parsedStart !== null && seekTo(parsedStart)}
            >
              Начало S
            </button>
            <button
              type="button"
              disabled={parsedPunchline === null}
              onClick={() =>
                parsedPunchline !== null && seekTo(parsedPunchline)
              }
            >
              К M
            </button>
            <button
              type="button"
              disabled={parsedEnd === null}
              onClick={() => parsedEnd !== null && seekTo(parsedEnd)}
            >
              Конец E
            </button>
          </div>
          {currentWindow && coordinates && (
            <div className="coordinate-box">
              <p>
                <strong>Окно:</strong> {windowLabels[currentWindow.kind]} ·{' '}
                {formatTimecodeMs(currentWindow.startMs)}–
                {formatTimecodeMs(currentWindow.endMs)}
              </p>
              <p>
                <strong>Исходник:</strong>{' '}
                {formatTimecodeMs(coordinates.sourceMs)} ·{' '}
                <strong>окно:</strong> {formatTimecodeMs(coordinates.windowMs)}
                {coordinates.resultMs !== null && (
                  <>
                    {' '}
                    · <strong>результат без вставки:</strong>{' '}
                    {formatTimecodeMs(coordinates.resultMs)}
                  </>
                )}
              </p>
              <p>
                <strong>Абсолютная M:</strong>{' '}
                {effectiveScene?.punchlineMs === null ||
                effectiveScene?.punchlineMs === undefined
                  ? 'не задана'
                  : formatTimecodeMs(effectiveScene.punchlineMs)}
              </p>
            </div>
          )}

          <div className="actions">
            <button
              type="button"
              disabled={!sourceVideo || thumbnailBusy}
              onClick={() => void loadThumbnail()}
            >
              {thumbnailBusy ? 'Получаем миниатюру…' : 'Показать миниатюру'}
            </button>
          </div>
          {thumbnailError && <p className="error">{thumbnailError}</p>}
          {thumbnail && (
            <div className="exact-frame">
              <img
                src={thumbnail.url}
                alt={`Миниатюра исходника ${thumbnail.positionMs} мс`}
              />
              <p className="meta">
                Миниатюра по запросу: {formatTimecodeMs(thumbnail.positionMs)} ·
                факт {thumbnail.actualTimestampMs} мс · {thumbnail.width}×
                {thumbnail.height} · {formatBytes(thumbnail.sizeBytes)}
                {thumbnail.cached ? ' · из кэша' : ''}
              </p>
            </div>
          )}

          <div className="actions">
            <button
              type="button"
              disabled={!sourceVideo || frameBusy}
              onClick={() => void stepFrame('previous')}
            >
              ← Предыдущий кадр
            </button>
            <button
              type="button"
              disabled={!sourceVideo || frameBusy}
              onClick={() => void stepFrame('next')}
            >
              Следующий кадр →
            </button>
          </div>
          {frame && (
            <div className="exact-frame">
              <img
                src={frame.url}
                alt={`Кадр исходника ${frame.timestampMs} мс`}
              />
              <p className="meta">
                Точный серверный кадр: {formatTimecodeMs(frame.timestampMs)} ·{' '}
                {frame.timestampMs} мс · кадр {frame.frameIndex + 1}/
                {frame.totalFrames}
                {frame.cached ? ' · из кэша' : ''}
              </p>
            </div>
          )}
        </div>
      </div>

      <hr />
      <h3>Переносимый JSON разметки</h3>
      <p className="meta">
        Импорт открывает сцены без рендера. Если запись отсутствует, сцены
        сохраняются черновиками.
      </p>
      <textarea
        rows={8}
        value={jsonText}
        placeholder='{"schemaVersion":1,"kind":"highlights","timeBase":"source","mediaRef":"main","durationMs":180000,"selections":[]}'
        onChange={(event) => setJsonText(event.target.value)}
      />
      <div className="actions">
        <button
          type="button"
          disabled={jsonBusy || jsonText.trim().length === 0}
          onClick={() => void importJson()}
        >
          Импортировать JSON
        </button>
        <button
          type="button"
          disabled={jsonBusy || scenes.length === 0}
          onClick={() => void exportJson()}
        >
          Экспортировать JSON
        </button>
        <label className="file-button">
          Открыть файл
          <input
            type="file"
            accept="application/json,.json"
            onChange={(event) => void readJsonFile(event.target.files?.[0])}
          />
        </label>
      </div>
    </div>
  );
}

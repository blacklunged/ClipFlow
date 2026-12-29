import type {
  CaptionStyleSettings,
  ClipCandidateSelectionResultView,
  CompositionLayout,
  FramingMap,
  HighlightSceneView,
  HighlightUpdateInput,
  RenderCaptionReference,
  RenderInput,
  RenderProfileName,
} from './api.js';

export interface CandidateSelectionSummary {
  requested: number;
  returned: number;
  accepted: number;
  duplicates: number;
  boundaryMatches: number;
  rejected: number;
}

export interface CandidateFramingBoxDraft {
  startMs: string;
  x: string;
  y: string;
  width: string;
  height: string;
}

export interface CandidateFramingDraft {
  mode: FramingMap['mode'];
  sourceWidth: number;
  sourceHeight: number;
  boxes: CandidateFramingBoxDraft[];
}

export interface CandidateEditDraft {
  startMs: string;
  hookStartMs: string;
  punchlineMs: string;
  lastSentenceEndMs: string;
  endMs: string;
  framing: CandidateFramingDraft;
}

export interface CandidateRenderOptions {
  profile: RenderProfileName;
  layout: CompositionLayout;
  captions: RenderCaptionReference | null;
  captionStyle: CaptionStyleSettings | null;
  idempotencyKey?: string;
  useSceneFraming?: boolean;
}

export function candidateSelectionSummary(
  result: Pick<
    ClipCandidateSelectionResultView,
    | 'requestedCount'
    | 'accepted'
    | 'duplicates'
    | 'boundaryMatches'
    | 'rejected'
  >,
): CandidateSelectionSummary {
  return {
    requested: result.requestedCount,
    returned:
      result.accepted.length +
      result.duplicates.length +
      result.rejected.length,
    accepted: result.accepted.length,
    duplicates: result.duplicates.length,
    boundaryMatches: result.boundaryMatches.length,
    rejected: result.rejected.length,
  };
}

export function candidateEditDraft(
  scene: HighlightSceneView,
): CandidateEditDraft {
  const framing = scene.framing ?? {
    mode: 'center' as const,
    sourceWidth: 1920,
    sourceHeight: 1080,
    boxes: [
      {
        startMs: scene.startMs,
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
      },
    ],
  };
  return {
    startMs: String(scene.startMs),
    hookStartMs: String(scene.hookStartMs ?? scene.startMs),
    punchlineMs: scene.punchlineMs === null ? '' : String(scene.punchlineMs),
    lastSentenceEndMs: String(scene.lastSentenceEndMs ?? scene.endMs),
    endMs: String(scene.endMs),
    framing: {
      mode: framing.mode,
      sourceWidth: framing.sourceWidth,
      sourceHeight: framing.sourceHeight,
      boxes: framing.boxes.map((box) => ({
        startMs: String(box.startMs),
        x: String(box.x),
        y: String(box.y),
        width: String(box.width),
        height: String(box.height),
      })),
    },
  };
}

function integerField(
  value: string,
  label: string,
): { ok: true; value: number } | { ok: false; error: string } {
  const normalized = value.trim();
  const parsed = /^\d+$/.test(normalized) ? Number(normalized) : NaN;
  return !Number.isSafeInteger(parsed)
    ? { ok: false, error: `${label}: нужно целое число миллисекунд.` }
    : { ok: true, value: parsed };
}

export function parseCandidateEditDraft(
  draft: CandidateEditDraft,
): { ok: true; input: HighlightUpdateInput } | { ok: false; error: string } {
  const start = integerField(draft.startMs, 'Начало клипа');
  if (!start.ok) return start;
  const hook = integerField(draft.hookStartMs, 'Начало завязки');
  if (!hook.ok) return hook;
  const punchline = integerField(draft.punchlineMs, 'Начало панчлайна');
  if (!punchline.ok) return punchline;
  const last = integerField(draft.lastSentenceEndMs, 'Конец реплики');
  if (!last.ok) return last;
  const end = integerField(draft.endMs, 'Конец клипа');
  if (!end.ok) return end;
  if (start.value >= end.value)
    return { ok: false, error: 'Конец клипа должен быть позже начала.' };
  if (hook.value < start.value || hook.value >= punchline.value)
    return {
      ok: false,
      error: 'Завязка должна начинаться не раньше S и заканчиваться до M.',
    };
  if (punchline.value >= last.value || last.value > end.value)
    return {
      ok: false,
      error: 'Панчлайн и конец последней реплики должны находиться внутри S–E.',
    };
  if (draft.framing.boxes.length === 0)
    return { ok: false, error: 'Нужна хотя бы одна область кадрирования.' };
  const boxes = [];
  let previousStart = -1;
  for (const [index, raw] of draft.framing.boxes.entries()) {
    const prefix = `Кадрирование ${index + 1}`;
    const at = integerField(raw.startMs, `${prefix}: время`);
    const x = integerField(raw.x, `${prefix}: x`);
    const y = integerField(raw.y, `${prefix}: y`);
    const width = integerField(raw.width, `${prefix}: ширина`);
    const height = integerField(raw.height, `${prefix}: высота`);
    for (const item of [at, x, y, width, height]) if (!item.ok) return item;
    if (
      !at.ok ||
      !x.ok ||
      !y.ok ||
      !width.ok ||
      !height.ok ||
      width.value < 1 ||
      height.value < 1 ||
      at.value <= previousStart ||
      x.value + width.value > draft.framing.sourceWidth ||
      y.value + height.value > draft.framing.sourceHeight
    )
      return {
        ok: false,
        error: `${prefix}: точки должны возрастать и оставаться в кадре.`,
      };
    boxes.push({
      startMs: at.value,
      x: x.value,
      y: y.value,
      width: width.value,
      height: height.value,
    });
    previousStart = at.value;
  }
  return {
    ok: true,
    input: {
      startMs: start.value,
      hookStartMs: hook.value,
      punchlineMs: punchline.value,
      lastSentenceEndMs: last.value,
      endMs: end.value,
      framing: {
        mode: draft.framing.mode,
        sourceWidth: draft.framing.sourceWidth,
        sourceHeight: draft.framing.sourceHeight,
        boxes,
      },
    },
  };
}

export function candidateRenderInput(
  scene: HighlightSceneView,
  options: CandidateRenderOptions,
): RenderInput {
  if (!scene.sourceArtifactId)
    throw new Error('У кандидата отсутствует исходное видео.');
  return {
    sourceArtifactId: scene.sourceArtifactId,
    startMs: scene.startMs,
    endMs: scene.endMs,
    profile: options.profile,
    layout: options.layout,
    ...(scene.framing && options.useSceneFraming !== false
      ? { framing: scene.framing }
      : {}),
    ...(options.captions
      ? {
          captions: options.captions,
          ...(options.captionStyle
            ? { captionStyle: options.captionStyle }
            : {}),
        }
      : {}),
    ...(options.idempotencyKey
      ? { idempotencyKey: options.idempotencyKey }
      : {}),
  };
}

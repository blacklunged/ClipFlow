export interface HighlightDraft {
  sourceArtifactId: string;
  sourceDurationMs: string;
  startMs: string;
  punchlineMs: string;
  endMs: string;
  leadMs: string;
}

export interface HighlightTimingPreview {
  baseDurationMs: number;
  breakMs: number | null;
  insertionAllowed: boolean;
  reason: 'PUNCHLINE_REQUIRED' | 'NON_POSITIVE_BREAK' | null;
}

export type SceneWindowKind = 'before' | 'scene' | 'punchline' | 'after';

export interface SceneWindow {
  kind: SceneWindowKind;
  startMs: number;
  endMs: number;
}

export interface SceneCoordinates {
  sourceMs: number;
  windowMs: number;
  resultMs: number | null;
}

export function formatTimecodeMs(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const absolute = Math.round(Math.abs(value));
  const hours = Math.floor(absolute / 3_600_000);
  const minutes = Math.floor((absolute % 3_600_000) / 60_000);
  const seconds = Math.floor((absolute % 60_000) / 1000);
  const milliseconds = absolute % 1000;
  const base = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(milliseconds).padStart(3, '0')}`;
  return `${sign}${hours > 0 ? `${hours}:` : ''}${base}`;
}

export function parseTimecodeMs(value: string): number | null {
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  const match = /^(?:(\d+):)?([0-5]?\d):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(text);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const milliseconds = Number((match[4] ?? '').padEnd(3, '0') || 0);
  const parsed = ((hours * 60 + minutes) * 60 + seconds) * 1000 + milliseconds;
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function markerKeyAction(
  key: string,
): 'start' | 'punchline' | 'end' | null {
  const normalized = key.toUpperCase();
  if (normalized === 'I') return 'start';
  if (normalized === 'M') return 'punchline';
  if (normalized === 'O') return 'end';
  return null;
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object') return false;
  const element = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
  };
  if (element.isContentEditable === true) return true;
  return (
    typeof element.tagName === 'string' &&
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName.toUpperCase())
  );
}

export function previewHighlightTiming(input: {
  startMs: number;
  punchlineMs: number | null;
  endMs: number;
  leadMs: number;
}): HighlightTimingPreview | null {
  if (
    !Number.isSafeInteger(input.startMs) ||
    !Number.isSafeInteger(input.endMs) ||
    !Number.isSafeInteger(input.leadMs) ||
    input.startMs < 0 ||
    input.endMs <= input.startMs ||
    input.leadMs < 0 ||
    (input.punchlineMs !== null &&
      (!Number.isSafeInteger(input.punchlineMs) ||
        input.punchlineMs <= input.startMs ||
        input.punchlineMs >= input.endMs))
  )
    return null;
  const baseDurationMs = input.endMs - input.startMs;
  if (input.punchlineMs === null)
    return {
      baseDurationMs,
      breakMs: null,
      insertionAllowed: false,
      reason: 'PUNCHLINE_REQUIRED',
    };
  const breakMs = input.punchlineMs - input.startMs - input.leadMs;
  return {
    baseDurationMs,
    breakMs,
    insertionAllowed: breakMs > 0,
    reason: breakMs > 0 ? null : 'NON_POSITIVE_BREAK',
  };
}

export function sceneWindow(
  scene: {
    sourceDurationMs: number;
    startMs: number;
    punchlineMs: number | null;
    endMs: number;
  },
  kind: SceneWindowKind,
  contextMs = 5_000,
): SceneWindow {
  if (kind === 'before')
    return {
      kind,
      startMs: Math.max(0, scene.startMs - contextMs),
      endMs: scene.startMs,
    };
  if (kind === 'after')
    return {
      kind,
      startMs: scene.endMs,
      endMs: Math.min(scene.sourceDurationMs, scene.endMs + contextMs),
    };
  if (kind === 'punchline' && scene.punchlineMs !== null)
    return {
      kind,
      startMs: Math.max(0, scene.punchlineMs - contextMs),
      endMs: Math.min(scene.sourceDurationMs, scene.punchlineMs + contextMs),
    };
  return { kind: 'scene', startMs: scene.startMs, endMs: scene.endMs };
}

export function sceneCoordinates(
  scene: { startMs: number; endMs: number },
  window: SceneWindow,
  sourceMs: number,
): SceneCoordinates {
  return {
    sourceMs,
    windowMs: sourceMs - window.startMs,
    resultMs:
      sourceMs >= scene.startMs && sourceMs <= scene.endMs
        ? sourceMs - scene.startMs
        : null,
  };
}

export function parseHighlightDraft(
  value: string | null,
): HighlightDraft | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      return null;
    const input = parsed as Record<string, unknown>;
    const keys: Array<keyof HighlightDraft> = [
      'sourceArtifactId',
      'sourceDurationMs',
      'startMs',
      'punchlineMs',
      'endMs',
      'leadMs',
    ];
    if (keys.some((key) => typeof input[key] !== 'string')) return null;
    return Object.fromEntries(
      keys.map((key) => [key, input[key] as string]),
    ) as unknown as HighlightDraft;
  } catch {
    return null;
  }
}

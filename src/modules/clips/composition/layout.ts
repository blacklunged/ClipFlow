export type LayoutBackground =
  { kind: 'blur' } | { kind: 'solid'; color: string };

export type CompositionLayout =
  | {
      kind: 'cover';
      focusX: number;
      focusY: number;
      zoom: number;
    }
  | {
      kind: 'contain';
      centerX: number;
      centerY: number;
      widthByWidth: number;
      heightByHeight: number;
      background: LayoutBackground;
    }
  | {
      kind: 'square' | 'circle';
      centerX: number;
      centerY: number;
      sizeByWidth: number;
      focusX: number;
      focusY: number;
      zoom: number;
      background: LayoutBackground;
    };

export type LayoutKind = CompositionLayout['kind'];

export class CompositionLayoutError extends Error {
  constructor(readonly field: string) {
    super(`INVALID_COMPOSITION_LAYOUT: ${field}`);
  }
}

function fail(field: string): never {
  throw new CompositionLayoutError(field);
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return fail(field);
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  field: string,
): void {
  const unexpected = Object.keys(value).find((key) => !keys.includes(key));
  if (unexpected) fail(`${field}.${unexpected}`);
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail(`${field}.${key}`);
  }
}

function unit(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > 1
  )
    return fail(field);
  return value;
}

function zoomValue(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 1 ||
    value > 4
  )
    return fail(field);
  return value;
}

function backgroundValue(value: unknown): LayoutBackground {
  const background = record(value, 'background');
  if (background.kind === 'blur') {
    exactKeys(background, ['kind'], 'background');
    return { kind: 'blur' };
  }
  if (background.kind === 'solid') {
    exactKeys(background, ['kind', 'color'], 'background');
    if (
      typeof background.color !== 'string' ||
      !/^#[0-9a-fA-F]{6}$/.test(background.color)
    )
      return fail('background.color');
    return { kind: 'solid', color: background.color.toUpperCase() };
  }
  return fail('background.kind');
}

function validateWindowBounds(
  centerX: number,
  centerY: number,
  widthByWidth: number,
  heightByHeight: number,
): void {
  const halfWidth = widthByWidth / 2;
  const halfHeight = heightByHeight / 2;
  if (
    centerX - halfWidth < 0 ||
    centerX + halfWidth > 1 ||
    centerY - halfHeight < 0 ||
    centerY + halfHeight > 1
  )
    fail('window');
}

export function createDefaultLayout(kind: LayoutKind): CompositionLayout {
  switch (kind) {
    case 'cover':
      return { kind, focusX: 0.5, focusY: 0.5, zoom: 1 };
    case 'contain':
      return {
        kind,
        centerX: 0.5,
        centerY: 0.5,
        widthByWidth: 1,
        heightByHeight: 1,
        background: { kind: 'blur' },
      };
    case 'square':
    case 'circle':
      return {
        kind,
        centerX: 0.5,
        centerY: 0.421875,
        sizeByWidth: 5 / 6,
        focusX: 0.5,
        focusY: 0.5,
        zoom: 1,
        background: { kind: 'blur' },
      };
    default:
      return fail('kind');
  }
}

export function validateCompositionLayout(input: unknown): CompositionLayout {
  const value = record(input, 'layout');
  if (value.kind === 'cover') {
    exactKeys(value, ['kind', 'focusX', 'focusY', 'zoom'], 'layout');
    return {
      kind: 'cover',
      focusX: unit(value.focusX, 'focusX'),
      focusY: unit(value.focusY, 'focusY'),
      zoom: zoomValue(value.zoom, 'zoom'),
    };
  }
  if (value.kind === 'contain') {
    exactKeys(
      value,
      [
        'kind',
        'centerX',
        'centerY',
        'widthByWidth',
        'heightByHeight',
        'background',
      ],
      'layout',
    );
    const centerX = unit(value.centerX, 'centerX');
    const centerY = unit(value.centerY, 'centerY');
    const widthByWidth = unit(value.widthByWidth, 'widthByWidth');
    const heightByHeight = unit(value.heightByHeight, 'heightByHeight');
    if (widthByWidth === 0) fail('widthByWidth');
    if (heightByHeight === 0) fail('heightByHeight');
    validateWindowBounds(centerX, centerY, widthByWidth, heightByHeight);
    return {
      kind: 'contain',
      centerX,
      centerY,
      widthByWidth,
      heightByHeight,
      background: backgroundValue(value.background),
    };
  }
  if (value.kind === 'square' || value.kind === 'circle') {
    exactKeys(
      value,
      [
        'kind',
        'centerX',
        'centerY',
        'sizeByWidth',
        'focusX',
        'focusY',
        'zoom',
        'background',
      ],
      'layout',
    );
    const centerX = unit(value.centerX, 'centerX');
    const centerY = unit(value.centerY, 'centerY');
    const sizeByWidth = unit(value.sizeByWidth, 'sizeByWidth');
    if (sizeByWidth === 0) fail('sizeByWidth');
    validateWindowBounds(centerX, centerY, sizeByWidth, sizeByWidth * (9 / 16));
    return {
      kind: value.kind,
      centerX,
      centerY,
      sizeByWidth,
      focusX: unit(value.focusX, 'focusX'),
      focusY: unit(value.focusY, 'focusY'),
      zoom: zoomValue(value.zoom, 'zoom'),
      background: backgroundValue(value.background),
    };
  }
  return fail('kind');
}

export type LayoutWindow = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function outputDimension(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value % 2 !== 0)
    return fail(field);
  return value;
}

function evenPixel(value: number): number {
  return Math.round(value / 2) * 2;
}

export function resolveLayoutWindow(
  layout: CompositionLayout,
  width: number,
  height: number,
): LayoutWindow {
  const outputWidth = outputDimension(width, 'width');
  const outputHeight = outputDimension(height, 'height');
  const validated = validateCompositionLayout(layout);
  if (validated.kind === 'cover')
    return { x: 0, y: 0, width: outputWidth, height: outputHeight };

  const windowWidth =
    validated.kind === 'contain'
      ? validated.widthByWidth * outputWidth
      : validated.sizeByWidth * outputWidth;
  const windowHeight =
    validated.kind === 'contain'
      ? validated.heightByHeight * outputHeight
      : validated.sizeByWidth * outputWidth;
  const rawX = validated.centerX * outputWidth - windowWidth / 2;
  const rawY = validated.centerY * outputHeight - windowHeight / 2;
  if (
    rawX < 0 ||
    rawY < 0 ||
    rawX + windowWidth > outputWidth ||
    rawY + windowHeight > outputHeight
  )
    fail('window');
  const alignedWidth = evenPixel(windowWidth);
  const alignedHeight = evenPixel(windowHeight);
  const result = {
    x: Math.min(outputWidth - alignedWidth, Math.max(0, evenPixel(rawX))),
    y: Math.min(outputHeight - alignedHeight, Math.max(0, evenPixel(rawY))),
    width: alignedWidth,
    height: alignedHeight,
  };
  if (
    result.x < 0 ||
    result.y < 0 ||
    result.width <= 0 ||
    result.height <= 0 ||
    result.x + result.width > outputWidth ||
    result.y + result.height > outputHeight
  )
    fail('window');
  return result;
}

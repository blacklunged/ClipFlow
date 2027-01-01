import type { FramingMap } from '../../modules/clips/composition/framing.js';

function seconds(value: number): string {
  return (value / 1000).toFixed(3);
}

function piecewise(
  values: readonly number[],
  starts: readonly number[],
): string {
  let expression = values.at(-1)?.toFixed(6) ?? '0';
  for (let index = values.length - 2; index >= 0; index -= 1) {
    expression = `if(lt(t,${seconds(starts[index + 1] as number)}),${values[index]?.toFixed(6)},${expression})`;
  }
  return expression;
}

/** Applies source-time framing boxes to an already normalized video stream. */
export function buildFramingFilter(
  inputLabel: string,
  outputLabel: string,
  framing: FramingMap,
  sourceStartMs: number,
  speed = 1,
): string {
  const reference = framing.boxes[0];
  if (!reference) throw new Error('INVALID_FRAMING: boxes');
  const cropWidth = reference.width;
  const cropHeight = reference.height;
  const centersX = framing.boxes.map(
    (box) => (box.x + box.width / 2) / framing.sourceWidth,
  );
  const centersY = framing.boxes.map(
    (box) => (box.y + box.height / 2) / framing.sourceHeight,
  );
  const relativeStarts = framing.boxes.map(
    (box) => Math.max(0, box.startMs - sourceStartMs) / speed,
  );
  const x = `max(0,min(iw-${cropWidth},${piecewise(centersX, relativeStarts)}*iw-${cropWidth}/2))`;
  const y = `max(0,min(ih-${cropHeight},${piecewise(centersY, relativeStarts)}*ih-${cropHeight}/2))`;
  return `[${inputLabel}]crop=w=${cropWidth}:h=${cropHeight}:x='${x}':y='${y}',setsar=1[${outputLabel}]`;
}

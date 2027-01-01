import assert from 'node:assert/strict';
import test from 'node:test';
import { chromaKeyColor } from './media-chroma-key.js';

const size = 72;
type Pixel = [number, number, number, number];

function frame(pixel: (x: number, y: number) => Pixel): Uint8Array {
  const result = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) result.set(pixel(x, y), (y * size + x) * 4);
  return result;
}

test('estimates the actual screen color from stable edges despite the foreground', () => {
  const frames = [0, 3, 6].map((variation) =>
    frame((x, y) =>
      x > 20 && x < 52 && y > 12
        ? [220, 212, 188, 255]
        : [15 + variation, 185 + variation, 61 + variation, 255],
    ),
  );
  assert.equal(
    chromaKeyColor([...frames, frame(() => [10, 10, 10, 255])]),
    '#12bc40',
  );
});

test('accepts a solid magenta screen in an opaque graphic', () => {
  assert.equal(chromaKeyColor([frame(() => [218, 0, 221, 255])]), '#da00dd');
});

test('leaves transparent, neutral, mixed and changing edges without a key', () => {
  const green = frame(() => [15, 190, 60, 255]);
  const blue = frame(() => [15, 60, 190, 255]);
  assert.equal(chromaKeyColor([frame(() => [15, 190, 60, 20])]), null);
  assert.equal(chromaKeyColor([frame(() => [175, 175, 175, 255])]), null);
  assert.equal(
    chromaKeyColor([
      frame((x) => (x < 36 ? [15, 190, 60, 255] : [190, 15, 60, 255])),
    ]),
    null,
  );
  assert.equal(chromaKeyColor([green, green, blue, blue]), null);
});

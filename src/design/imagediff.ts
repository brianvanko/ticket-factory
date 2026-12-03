import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

export interface DiffResult {
  /** The canvas compared: the larger of the two in each direction. */
  width: number;
  height: number;
  mismatched: number;
  /** mismatched / (width * height), 0 to 1. */
  ratio: number;
  /** Set when the two images are not the same size; the missing area counts as a mismatch. */
  sizeMismatch?: { reference: { width: number; height: number }; actual: { width: number; height: number } };
  /** A PNG: the reference faded, differing pixels in red. */
  diffPng: Buffer;
}

/** Copies an image onto a magenta canvas of the given size, so an area one image lacks differs from ordinary content. */
function onCanvas(src: PNG, width: number, height: number): PNG {
  const out = new PNG({ width, height });
  for (let i = 0; i < out.data.length; i += 4) out.data.set([255, 0, 255, 255], i);
  PNG.bitblt(src, out, 0, 0, src.width, src.height, 0, 0);
  return out;
}

/**
 * Compares two PNGs pixel by pixel with anti-aliasing tolerance. Not a proof of a match: fonts and rendering differ a little
 * on every machine, so the caller sets a tolerance and a person still looks at the result.
 */
export function diffPng(reference: Buffer, actual: Buffer, threshold = 0.1): DiffResult {
  const a = PNG.sync.read(reference);
  const b = PNG.sync.read(actual);
  const width = Math.max(a.width, b.width);
  const height = Math.max(a.height, b.height);
  const diff = new PNG({ width, height });
  const mismatched = pixelmatch(onCanvas(a, width, height).data, onCanvas(b, width, height).data, diff.data, width, height, { threshold, includeAA: false, alpha: 0.3 });
  const sameSize = a.width === b.width && a.height === b.height;
  return {
    width,
    height,
    mismatched,
    ratio: mismatched / (width * height),
    ...(sameSize ? {} : { sizeMismatch: { reference: { width: a.width, height: a.height }, actual: { width: b.width, height: b.height } } }),
    diffPng: PNG.sync.write(diff),
  };
}

/** True when every pixel of the image is the same colour: a blank render, whatever colour the blank is. */
export function isUniform(png: Buffer): boolean {
  const p = PNG.sync.read(png);
  for (let i = 4; i < p.data.length; i += 4) {
    if (p.data[i] !== p.data[0] || p.data[i + 1] !== p.data[1] || p.data[i + 2] !== p.data[2] || p.data[i + 3] !== p.data[3]) return false;
  }
  return true;
}

/** A solid-colour PNG with optional filled rectangles, for tests and for the demo reference. */
export function makePng(width: number, height: number, bg: [number, number, number], rects: { x: number; y: number; w: number; h: number; c: [number, number, number] }[] = []): Buffer {
  const p = new PNG({ width, height });
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(p, x, y, bg);
  for (const r of rects) for (let y = r.y; y < Math.min(height, r.y + r.h); y++) for (let x = r.x; x < Math.min(width, r.x + r.w); x++) put(p, x, y, r.c);
  return PNG.sync.write(p);
}

function put(p: PNG, x: number, y: number, c: [number, number, number]): void {
  const i = (p.width * y + x) << 2;
  p.data[i] = c[0];
  p.data[i + 1] = c[1];
  p.data[i + 2] = c[2];
  p.data[i + 3] = 255;
}

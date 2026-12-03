import { describe, expect, it } from 'vitest';
import { diffPng, makePng } from '../src/design/imagediff.js';

const white: [number, number, number] = [255, 255, 255];
const blue: [number, number, number] = [30, 64, 175];

describe('diffPng', () => {
  it('reports no difference for identical images', () => {
    const img = makePng(100, 60, white, [{ x: 10, y: 10, w: 40, h: 20, c: blue }]);
    const d = diffPng(img, img);
    expect(d.mismatched).toBe(0);
    expect(d.ratio).toBe(0);
    expect(d.sizeMismatch).toBeUndefined();
  });

  it('measures how much of the image differs', () => {
    const ref = makePng(100, 100, white, [{ x: 0, y: 0, w: 100, h: 20, c: blue }]);
    const got = makePng(100, 100, white, [{ x: 0, y: 0, w: 100, h: 10, c: blue }]);
    const d = diffPng(ref, got);
    expect(d.mismatched).toBe(1000);
    expect(d.ratio).toBeCloseTo(0.1, 5);
  });

  it('counts a size difference as mismatch and says so', () => {
    const d = diffPng(makePng(100, 100, white), makePng(100, 80, white));
    expect(d.sizeMismatch).toEqual({ reference: { width: 100, height: 100 }, actual: { width: 100, height: 80 } });
    expect(d.ratio).toBe(0.2);
  });

  it('writes a diff image that is itself a PNG of the compared size', () => {
    const d = diffPng(makePng(40, 40, white), makePng(40, 40, blue));
    expect(d.diffPng.subarray(1, 4).toString()).toBe('PNG');
    expect(d.ratio).toBe(1);
  });

  it('throws on something that is not a PNG', () => {
    expect(() => diffPng(Buffer.from('nope'), makePng(10, 10, white))).toThrow();
  });
});

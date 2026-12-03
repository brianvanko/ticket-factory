import { describe, expect, it } from 'vitest';
import { must, run } from '../src/util/exec.js';

const big = (megabytes: number) => ['-e', `process.stdout.write('x'.repeat(${megabytes} * 1024 * 1024))`];

describe('output longer than the capture limit', () => {
  it('is reported as truncated by run, which still returns what it kept', async () => {
    const r = await run('node', big(9));
    expect(r.code).toBe(0);
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThan(9 * 1024 * 1024);
  });

  it('is not reported as truncated when it fits', async () => {
    const r = await run('node', big(1));
    expect(r.truncated).toBeFalsy();
    expect(r.stdout.length).toBe(1024 * 1024);
  });

  it('makes must refuse a partial result, unless the caller says a partial result is fine', async () => {
    await expect(must('node', big(9))).rejects.toThrow(/cut|truncated/);
    const kept = await must('node', big(9), { allowTruncated: true });
    expect(kept.length).toBeGreaterThan(1024 * 1024);
  });

  it('lets must return normal output', async () => {
    expect(await must('node', ['-e', "process.stdout.write('ok')"])).toBe('ok');
  });
});

describe('a command that runs too long', () => {
  it('is stopped, and must says it timed out', async () => {
    await expect(must('node', ['-e', 'setTimeout(() => {}, 20000)'], { timeoutMs: 300 })).rejects.toThrow(/timed out/);
  }, 10_000);
});

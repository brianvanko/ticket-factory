import { describe, expect, it } from 'vitest';
import { decideGate, feedbackFor, type EvidenceManifest, type VisualCase, type VisualResult } from '../src/verify/evidence.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffPng, makePng } from '../src/design/imagediff.js';
import { judgeRatio, judgeRender, reviewPage, summarise } from '../src/verify/visual.js';

const c = (status: VisualCase['status'], extra: Partial<VisualCase> = {}): VisualCase => ({ image: 'card.png', story: 'components-card--default', status, detail: `${status} detail`, ...extra });
const result = (cases: VisualCase[]): VisualResult => summarise(cases, 0.02, 0.1);

const base = {
  plan: { kind: 'feature' as const, targetLevel: 'L1' as const, doneMeans: 'x', repro: undefined },
  levels: [{ level: 'L0' as const, status: 'passed' as const, checks: [] }, { level: 'L1' as const, status: 'passed' as const, checks: [{ id: 'L1:web:unit', repo: 'web', command: 't', passed: true, exitCode: 0, durationMs: 1 }] }],
  repro: { grade: 'R0' as const, detail: '', failedOnBase: null, passedOnCandidate: null },
  sealed: { status: 'did_not_run' as const, total: 0, passed: 0, failedCases: [], notApplicable: true },
  flags: [],
};

describe('judgeRatio', () => {
  it('passes under the first limit, fails over the second, flags between', () => {
    expect(judgeRatio(0.001, 0.02, 0.1)).toBe('pass');
    expect(judgeRatio(0.05, 0.02, 0.1)).toBe('flag');
    expect(judgeRatio(0.4, 0.02, 0.1)).toBe('fail');
  });
});

describe('summarise', () => {
  it('is the worst case', () => {
    expect(result([c('pass'), c('pass')]).status).toBe('passed');
    expect(result([c('pass'), c('flag')]).status).toBe('flagged');
    expect(result([c('flag'), c('fail')]).status).toBe('failed');
    expect(result([c('pass'), c('error')]).status).toBe('failed');
  });
});

describe('the gate and a design comparison', () => {
  const gate = (visual?: VisualResult, acceptanceRequired = true) => decideGate({ ...base, visual, acceptanceRequired });

  it('fails when the render does not match, and names the image', () => {
    const g = gate(result([c('fail', { detail: '40.0% of pixels differ' })]));
    expect(g.gate).toBe('fail');
    expect(g.reasons.join(' ')).toMatch(/does not match the design: card\.png \(40\.0% of pixels differ\)/);
  });

  it('flags a near match for a person, and a comparison that did not run', () => {
    expect(gate(result([c('flag')])).gate).toBe('flagged');
    const none = gate({ status: 'did_not_run', cases: [], passBelow: 0, failAbove: 0, reason: 'no build command' });
    expect(none.gate).toBe('flagged');
    expect(none.reasons.join(' ')).toMatch(/did NOT run \(no build command\)/);
  });

  it('counts a passing comparison as the proof a UI feature needs instead of acceptance cases', () => {
    expect(gate(result([c('pass')])).reasons).toEqual([]);
    expect(gate(result([c('pass')])).gate).toBe('pass');
    expect(gate(undefined).gate).toBe('flagged');
  });
});

describe('feedback to the coder', () => {
  it('names the image, the story and where the diff is', () => {
    const evidence = { reached: 'L1', target: 'L1', levels: [], repro: { grade: 'R0' }, sealed: { status: 'passed', failedCases: [] }, flags: [], visual: result([c('fail', { detail: '12.0% of pixels differ', files: { reference: 'a', actual: 'b', diff: 'c' } })]) } as unknown as EvidenceManifest;
    const text = feedbackFor(evidence);
    expect(text).toContain('card.png vs story components-card--default: 12.0% of pixels differ');
    expect(text).toContain('/workspace/design/');
  });
});

describe('reviewPage', () => {
  it('puts the three images in one self-contained page and escapes text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-'));
    for (const f of ['r.png', 'a.png', 'd.png']) writeFileSync(join(dir, f), makePng(8, 8, [255, 255, 255]));
    const html = reviewPage(dir, [{ image: '<b>card.png', story: 's', files: { reference: 'r.png', actual: 'a.png', diff: 'd.png' }, detail: '1% differ', status: 'pass' }]);
    expect(html.match(/data:image\/png;base64,/g)).toHaveLength(3);
    expect(html).toContain('&#60;b&#62;card.png');
    expect(html).not.toContain('<b>card.png');
  });
});

describe('judgeRender', () => {
  const ref = makePng(100, 100, [255, 255, 255], [{ x: 10, y: 10, w: 5, h: 5, c: [0, 0, 0] }]);
  const judge = (actual: Buffer, errors: string[] = []) => judgeRender(diffPng(ref, actual), actual, ref, errors, 0.02, 0.1);

  it('passes a render that matches', () => {
    expect(judge(ref).status).toBe('pass');
  });

  it('fails a render of another size even when few pixels differ', () => {
    // 100x101 against 100x100: about 1% of the canvas differs, under the pass limit by ratio alone.
    const taller = makePng(100, 101, [255, 255, 255], [{ x: 10, y: 10, w: 5, h: 5, c: [0, 0, 0] }]);
    expect(diffPng(ref, taller).ratio).toBeLessThan(0.02);
    const j = judge(taller);
    expect(j.status).toBe('fail');
    expect(j.problem).toMatch(/100x101.*100x100/);
  });

  it('fails a blank render of a sparse design, though the ratio is tiny', () => {
    const blank = makePng(100, 100, [255, 255, 255]);
    expect(diffPng(ref, blank).ratio).toBeLessThan(0.02);
    expect(judge(blank)).toMatchObject({ status: 'fail', problem: expect.stringMatching(/blank/) });
  });

  it('fails when the story threw while rendering, even if the picture matches', () => {
    expect(judge(ref, ['Uncaught TypeError: x is undefined'])).toMatchObject({ status: 'fail', problem: expect.stringMatching(/threw/) });
  });
});

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makePng } from '../src/design/imagediff.js';

/** What the fake Workbench does, set per test. Nothing here starts a container. */
const script = {
  install: { code: 0, timedOut: false },
  build: { code: 0, timedOut: false },
  run: { code: 0, timedOut: false, stdout: '', stderr: '' },
  netCut: true,
  copyOk: true,
  copyProblem: undefined as string | undefined,
  siteFiles: true,
};
const execResult = (r: { code: number; timedOut: boolean; stdout?: string; stderr?: string }) => ({ code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '', durationMs: 1, timedOut: r.timedOut });

vi.mock('../src/verify/docker.js', () => ({
  Workbench: class {
    copyProblem: string | undefined;
    async exec(command: string) {
      if (/install/.test(command)) return execResult(script.install);
      if (/build/.test(command)) return execResult(script.build);
      return execResult(script.run);
    }
    async cutNetwork() {
      return script.netCut;
    }
    async copyIn() {}
    async copyOut(_from: string, to: string) {
      this.copyProblem = script.copyProblem;
      if (script.copyOk && script.siteFiles) {
        mkdirSync(to, { recursive: true });
        writeFileSync(join(to, 'iframe.html'), '<html></html>');
      }
      return script.copyOk;
    }
    async stop() {}
  },
}));
vi.mock('../src/verify/toolchain.js', () => ({ toolchainImage: async () => 'img' }));
const dockerRun = { stdout: '', stderr: '', code: 0, durationMs: 1, timedOut: false };
vi.mock('../src/util/exec.js', async (orig) => ({ ...(await orig<typeof import('../src/util/exec.js')>()), run: async () => dockerRun }));

const { runOverlay, mergeAcceptance } = await import('../src/verify/overlay.js');
const { runVisual } = await import('../src/verify/visual.js');
const { decideGate } = await import('../src/verify/evidence.js');

const ctx = { config: { agent: { memory: '1g' }, verification: { commandTimeoutMinutes: 1 } }, paths: { root: '/x', workspace: '/x' } } as never;
const cfg = (over: Record<string, string> = {}) =>
  ({ commands: { install: 'npm install', l1: 'npm test', testFiles: 'npx vitest run', l0: 'x', ...over }, ui: { visual: { build: 'npm run build-storybook', outDir: 'storybook-static', passBelow: 0.02, failAbove: 0.1 } } }) as never;

function overlayDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ov-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'hidden.test.ts'), 'x');
  return dir;
}
const cand = mkdtempSync(join(tmpdir(), 'cand-'));
writeFileSync(join(cand, 'package.json'), '{}');

beforeEach(() => {
  Object.assign(script, { install: { code: 0, timedOut: false }, build: { code: 0, timedOut: false }, run: { code: 0, timedOut: false, stdout: '', stderr: '' }, netCut: true, copyOk: true, copyProblem: undefined, siteFiles: true });
  dockerRun.stdout = '';
});

describe('the owner acceptance tests: a fault that says nothing about the change is not a failure', () => {
  it('did not run when the install command fails', async () => {
    script.install = { code: 1, timedOut: false };
    expect((await runOverlay(ctx, cfg(), cand, overlayDir())).passed).toBeNull();
  });
  it('did not run when the container could not be taken off the network', async () => {
    script.netCut = false;
    expect((await runOverlay(ctx, cfg(), cand, overlayDir())).passed).toBeNull();
  });
  it('did not run when the test run timed out', async () => {
    script.run = { code: 137, timedOut: true, stdout: '', stderr: '' };
    expect((await runOverlay(ctx, cfg(), cand, overlayDir())).passed).toBeNull();
  });
  it('did not run when the repo has no test command', async () => {
    expect((await runOverlay(ctx, cfg({ l1: 'factory:not-configured', testFiles: 'factory:not-configured' }), cand, overlayDir())).passed).toBeNull();
  });
  it('still fails on a real test failure and on a runner that did not run the file', async () => {
    script.run = { code: 1, timedOut: false, stdout: '', stderr: '' };
    expect((await runOverlay(ctx, cfg(), cand, overlayDir())).passed).toBe(false);
    script.run = { code: 0, timedOut: false, stdout: ' ✓ src/hidden.test.ts (2 tests) 3ms', stderr: '' };
    expect((await runOverlay(ctx, cfg(), cand, overlayDir())).passed).toBe(true);
    script.run = { code: 0, timedOut: false, stdout: 'No test files found', stderr: '' };
    expect((await runOverlay(ctx, cfg(), cand, overlayDir())).passed).toBe(false);
  });
  it('flags the gate and never fails it when the acceptance run did not happen', () => {
    const acceptance = mergeAcceptance(undefined, [{ repo: 'web', passed: null, detail: 'the install command failed, so the acceptance tests could not run' }])!;
    expect(acceptance.status).toBe('did_not_run');
    const gate = decideGate({
      plan: { kind: 'feature', targetLevel: 'L1', doneMeans: 'x', repro: undefined },
      levels: [
        { level: 'L0', status: 'passed', checks: [] },
        { level: 'L1', status: 'passed', checks: [{ id: 'L1:web:unit', repo: 'web', command: 'x', exitCode: 0, passed: true, durationMs: 1 }] },
      ],
      repro: { grade: 'R0', detail: '', failedOnBase: null, passedOnCandidate: null },
      sealed: { status: 'did_not_run', total: 0, passed: 0, failedCases: [], notApplicable: true },
      acceptance,
      acceptanceRequired: true,
      flags: [],
    });
    expect(gate.gate).toBe('flagged');
    expect(gate.reasons.join(' ')).toContain('acceptance cases did NOT run');
  });
});

describe('the design comparison: a fault in the plane is not a failure of the change', () => {
  const bundle = (): never => {
    const dir = mkdtempSync(join(tmpdir(), 'ref-'));
    const file = join(dir, 'card.png');
    writeFileSync(file, makePng(4, 4, [255, 255, 255]));
    return { images: [{ name: 'card.png', type: 'png', file }], meta: { viewport: { width: 4, height: 4 }, scale: 1 } } as never;
  };
  const maps = [{ image: 'card.png', story: 'card--default' }];
  const visual = () => runVisual(ctx, cfg(), cand, bundle(), maps, mkdtempSync(join(tmpdir(), 'vis-')));

  it('did not run when the Storybook build timed out', async () => {
    script.build = { code: 137, timedOut: true };
    const r = await visual();
    expect(r.status).toBe('did_not_run');
    expect(r.reason).toMatch(/timed out/);
  });
  it('did not run when the build output could not be copied out', async () => {
    script.copyOk = false;
    script.copyProblem = 'refused the build output: it has too many entries';
    expect((await visual()).status).toBe('did_not_run');
  });
  it('did not run when the render step produced no result', async () => {
    dockerRun.stdout = '';
    const r = await visual();
    expect(r.status).toBe('did_not_run');
    expect(r.reason).toMatch(/render step/);
  });
  it('still fails when Storybook fails to build with the change', async () => {
    script.build = { code: 1, timedOut: false };
    const r = await visual();
    expect(r.status).toBe('failed');
    expect(r.cases[0]!.detail).toContain('failed to build');
  });
});

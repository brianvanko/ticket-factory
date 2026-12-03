import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Check } from '../src/verify/evidence.js';
import { InfraState } from '../src/verify/infra-state.js';
import { PlaneRun } from '../src/verify/levels/context.js';

/**
 * The one rule the levels share, now in `PlaneRun.level`: a level that failed for a reason of its own stops the levels above it, a level
 * that only met a Docker fault was not checked at all, and a level red only because the base commits are red does not hide the rest.
 */
function run(): PlaneRun {
  const dir = mkdtempSync(join(tmpdir(), 'plane-run-'));
  const ctx = { paths: { workspace: dir } } as never;
  const input = { ticket: 'T-1', ticketKind: 'bug' } as never;
  return new PlaneRun(ctx, input, {}, {} as never, new InfraState(), () => {}, {} as never, dir, dir);
}

const check = (id: string, over: Partial<Check> = {}): Check => ({ id, repo: 'app', command: 'x', exitCode: 0, passed: true, durationMs: 1, ...over });

describe('the level rule the plane shares', () => {
  it('records a passing level and lets the next one run', async () => {
    const r = run();
    expect(await r.level('L0', async () => [check('a')], 'none')).toBe(true);
    expect(await r.level('L1', async () => [check('b')], 'none')).toBe(true);
    expect(r.levels.map((l) => [l.level, l.status])).toEqual([['L0', 'passed'], ['L1', 'passed']]);
    expect(r.blocked).toBe(false);
  });

  it('stops every level above one that failed for a reason of its own, without running them', async () => {
    const r = run();
    expect(await r.level('L0', async () => [check('a', { passed: false, exitCode: 1 })], 'none')).toBe(false);
    let ran = false;
    expect(await r.level('L1', async () => ((ran = true), [check('b')]), 'none')).toBe(false);
    expect(ran).toBe(false);
    expect(r.levels[1]).toMatchObject({ level: 'L1', status: 'not_run', note: 'not run: a lower level failed' });
    expect(r.blocked).toBe(true);
  });

  it('does not let a level that is red only because the base is red hide the levels above it', async () => {
    const r = run();
    await r.level('L0', async () => [check('a', { passed: false, exitCode: 1, baselineRed: true })], 'none');
    expect(r.levels[0]!.status).toBe('failed');
    expect(r.blocked).toBe(false);
    expect(await r.level('L1', async () => [check('b')], 'none')).toBe(true);
  });

  it('says "not run" for a level that only met a Docker or registry fault, and does not block', async () => {
    const r = run();
    await r.level('L3', async () => [check('boot', { passed: false, exitCode: 1, infra: 'the registry rate limit' })], 'none');
    expect(r.levels[0]!.status).toBe('not_run');
    expect(r.levels[0]!.note).toContain('the registry rate limit');
    expect(r.blocked).toBe(false);
  });

  it('says why a level has no checks, and tells "not applicable" apart from "not run"', async () => {
    const r = run();
    await r.level('L0', async () => [], 'no static check is configured');
    await r.level('L2', async () => [], 'no contract is defined', false);
    expect(r.levels[0]).toMatchObject({ status: 'not_run', note: 'no static check is configured' });
    expect(r.levels[1]).toMatchObject({ status: 'not_applicable', note: 'no contract is defined' });
  });

  it('names the repos with nothing configured at a level', () => {
    const r = run();
    const repo = (name: string, l0: string) => ({ name, cfg: { commands: { l0 } } }) as never;
    expect(r.notConfiguredNote([repo('a', 'npm run lint'), repo('b', 'factory:not-configured')], 'l0', 'static check')).toBe('no static check is configured for b, so nothing was checked at this level');
    expect(r.notConfiguredNote([repo('a', 'npm run lint')], 'l0', 'static check')).toBeNull();
  });
});

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryCache } from '../src/verify/cache.js';
import { ADVISORY, CheckRunner, type BenchRepo } from '../src/verify/check-runner.js';
import { FakeBench, type Scripted } from '../src/verify/fake-bench.js';

/**
 * What a failure MEANS, as data, for the checks that moved onto the check verb in step 4: the advisory checks (mutation, unused code,
 * static analysis, the routes list), the Postgres run, the contract runs and the new-test run on the base commit. They run on the
 * in-memory bench and cache, so no Docker is involved.
 */
function setup(over: { cand?: Scripted[]; base?: Scripted[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-advisory-'));
  const cand = new FakeBench(over.cand ?? []);
  const base = new FakeBench(over.base ?? []);
  const repo: BenchRepo = {
    name: 'app',
    cfg: { commands: { install: 'npm ci' } },
    image: 'factory-verify:test',
    trees: { base: 'tree-base', cand: 'tree-cand' },
    benches: { base, cand },
    installs: {},
  };
  const cache = new MemoryCache();
  const runner = new CheckRunner({ cache, logs: join(dir, 'logs'), work: join(dir, 'work'), timeoutMs: 1000 });
  return { repo, cand, base, cache, runner };
}

describe('an advisory check can never fail a gate', () => {
  it('says "not run" for a failing exit and for a timeout, and its check is not a failed one', async () => {
    const t = setup({ cand: [{ match: /^mutate$/, code: 2, stderr: 'tool crashed' }, { match: /^slow$/, code: 137, timedOut: true }] });
    const failed = await t.runner.check({ id: 'M1:app:mutation', repo: t.repo, command: 'mutate', on: ADVISORY });
    expect(failed.status).toBe('not-run');
    expect(failed.check.passed).toBe(true);
    expect(failed.value.exitCode).toBe(2);
    const slow = await t.runner.check({ id: 'M1:app:slow', repo: t.repo, command: 'slow', on: ADVISORY });
    expect(slow.status).toBe('not-run');
    expect(slow.check.passed).toBe(true);
  });

  it('says "not run" when the result file is missing, and passes when it is there', async () => {
    const missing = setup();
    const a = await missing.runner.check({ id: 'S1:app:sast:cand', repo: missing.repo, command: 'scan', run: { collect: '/tmp/out.json' }, on: ADVISORY });
    expect(a.status).toBe('not-run');
    expect(a.check.passed).toBe(true);
    expect(a.value.collected).toBeNull();
    const there = setup({ cand: [{ match: /^scan$/, files: { '/tmp/out.json': '{"results":[]}' } }] });
    const b = await there.runner.check({ id: 'S1:app:sast:cand', repo: there.repo, command: 'scan', run: { collect: '/tmp/out.json' }, on: ADVISORY });
    expect(b.status).toBe('passed');
    expect(b.value.collected).toBe('{"results":[]}');
  });

  it('runs an advisory check on the base side and keeps the two sides apart', async () => {
    const t = setup({ base: [{ match: /^scan$/, files: { '/tmp/out.json': 'base' } }], cand: [{ match: /^scan$/, files: { '/tmp/out.json': 'cand' } }] });
    const base = await t.runner.check({ id: 'U1:app:unused:base', repo: t.repo, side: 'base', command: 'scan', run: { collect: '/tmp/out.json', key: ['u1', 'base'] }, on: ADVISORY });
    const cand = await t.runner.check({ id: 'U1:app:unused:cand', repo: t.repo, command: 'scan', run: { collect: '/tmp/out.json', key: ['u1', 'cand'] }, on: ADVISORY });
    expect(base.value.collected).toBe('base');
    expect(cand.value.collected).toBe('cand');
    expect(t.base.ran(/^scan$/)).toBe(1);
    expect(t.cand.ran(/^scan$/)).toBe(1);
  });

  it('keys a result by what the caller says changes it, so a new input never reuses an old result', async () => {
    const t = setup();
    await t.runner.check({ id: 'M1', repo: t.repo, command: 'mutate', run: { env: { FILES: 'a.ts' }, key: ['m1', ['a.ts']] }, on: ADVISORY });
    await t.runner.check({ id: 'M1', repo: t.repo, command: 'mutate', run: { env: { FILES: 'b.ts' }, key: ['m1', ['b.ts']] }, on: ADVISORY });
    expect(t.cand.ran(/^mutate$/)).toBe(2);
    const again = await t.runner.check({ id: 'M1', repo: t.repo, command: 'mutate', run: { env: { FILES: 'a.ts' }, key: ['m1', ['a.ts']] }, on: ADVISORY });
    expect(again.value.cached).toBe(true);
    expect(t.cand.ran(/^mutate$/)).toBe(2);
  });
});

describe('a generator that must write its file', () => {
  it('fails when it exits 0 and writes nothing, so a stale committed copy cannot pass', async () => {
    const t = setup();
    const v = await t.runner.check({ id: 'L2:app:spec-generates', repo: t.repo, command: 'gen', run: { collect: '/tmp/spec.json' }, on: { unreadable: 'fail' } });
    expect(v.status).toBe('failed');
    expect(v.check.passed).toBe(false);
    expect(v.check.exitCode).toBe(0);
  });

  it('passes when the file is written, and fails when the generator itself fails', async () => {
    const ok = setup({ cand: [{ match: /^gen$/, files: { '/tmp/spec.json': '{}' } }] });
    expect((await ok.runner.check({ id: 'g', repo: ok.repo, command: 'gen', run: { collect: '/tmp/spec.json' }, on: { unreadable: 'fail' } })).status).toBe('passed');
    const bad = setup({ cand: [{ match: /^gen$/, code: 1, stderr: 'boom' }] });
    const v = await bad.runner.check({ id: 'g', repo: bad.repo, command: 'gen', run: { collect: '/tmp/spec.json' }, on: { unreadable: 'fail' } });
    expect(v.status).toBe('failed');
    expect(v.check.note).toContain('boom');
  });

  it('does not judge a missing file when the caller says nothing about it (the default is unchanged)', async () => {
    const t = setup();
    const v = await t.runner.check({ id: 'L2:app:compiles', repo: t.repo, command: 'build', run: { collect: '/tmp/types.ts' } });
    expect(v.status).toBe('passed');
    expect(v.value.collected).toBeNull();
  });
});

describe('a check whose pass condition is not the exit code', () => {
  it('lets the caller decide, and still says what not passing means', async () => {
    const t = setup({ base: [{ match: /^only$/, code: 1, stdout: 'FAIL src/a.test.ts' }] });
    const v = await t.runner.check({ id: 'T1:app:new-tests-fail-on-base', repo: t.repo, side: 'base', command: 'only', run: { expectFail: true }, passes: (r) => r.exitCode !== 0 });
    expect(v.status).toBe('passed');
    expect(v.check.passed).toBe(true);
    const no = await t.runner.check({ id: 'T1b', repo: t.repo, side: 'base', command: 'only', passes: () => false });
    expect(no.status).toBe('failed');
    expect(no.check.passed).toBe(false);
  });
});

describe('a run that needs a database or another secret', () => {
  it('gives the base run its own options, and keeps the secret out of both keys', async () => {
    const t = setup({ cand: [{ match: /^pytest$/, code: 1, stderr: 'FAILED test_a' }], base: [{ match: /^pytest$/, code: 1, stderr: 'FAILED test_a' }] });
    let prepared = '';
    const v = await t.runner.check({
      id: 'P1:app:postgres',
      repo: t.repo,
      command: 'pytest',
      run: { env: { MODE: 'pg' }, runEnv: { PGPASSWORD: 'cand-secret' }, key: ['p1', 'img'], prepare: async () => void (prepared += 'cand;') },
      baseline: 'compare',
      baselineRun: { env: { MODE: 'pg' }, runEnv: { PGPASSWORD: 'base-secret' }, key: ['p1', 'img'], prepare: async () => void (prepared += 'base;') },
    });
    expect(v.check.passed).toBe(false);
    expect(prepared).toBe('cand;base;');
    expect(t.cand.calls.at(-1)!.env.PGPASSWORD).toBe('cand-secret');
    expect(t.base.calls.at(-1)!.env.PGPASSWORD).toBe('base-secret');
    expect(v.check.baselineRed).toBe(true);
    for (const asked of t.cache.asked) expect(JSON.stringify(asked)).not.toMatch(/secret/);
  });

  it('is a real failure when the base passes', async () => {
    const t = setup({ cand: [{ match: /^pytest$/, code: 1, stderr: 'FAILED test_a' }] });
    const v = await t.runner.check({ id: 'P1:app:postgres', repo: t.repo, command: 'pytest', baseline: 'compare' });
    expect(v.check.passed).toBe(false);
    expect(v.check.baselineRed).toBeUndefined();
  });
});

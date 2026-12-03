import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryCache } from '../src/verify/cache.js';
import { BENCH_KEY_VERSION, CheckRunner, type BenchRepo } from '../src/verify/check-runner.js';
import { FakeBench, type Scripted } from '../src/verify/fake-bench.js';

/**
 * Behaviour pins for running a command in a repo's container: what is cached, what never is, how a failing candidate is compared with
 * the base, and the exact cache key. They run on the in-memory bench and cache, so no Docker is involved.
 */
function setup(over: { cand?: Scripted[]; base?: Scripted[]; install?: Scripted[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-runner-'));
  const cand = new FakeBench([...(over.install ?? []), ...(over.cand ?? [])]);
  const base = new FakeBench([...(over.install ?? []), ...(over.base ?? [])]);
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
  return { dir, repo, cand, base, cache, runner };
}

describe('running a command in a repo container', () => {
  it('installs once, then reuses an identical result without touching the container', async () => {
    const { repo, cand, runner } = setup();
    const first = await runner.run(repo, 'cand', 'L1:app:unit', 'npm test');
    expect(first.cached).toBe(false);
    expect(first.exitCode).toBe(0);
    const callsAfterFirst = cand.calls.length;
    const second = await runner.run(repo, 'cand', 'L1:app:unit', 'npm test');
    expect(second.cached).toBe(true);
    expect(cand.calls.length).toBe(callsAfterFirst);
    expect(cand.ran(/npm ci/)).toBe(1);
  });

  it('pins the cache key byte for byte', async () => {
    const { repo, cache, runner } = setup();
    await runner.run(repo, 'cand', 'L0:app:static', 'npm run lint', { env: { A: '1' }, key: ['x'], runEnv: { SECRET: 'never-keyed' } });
    expect(BENCH_KEY_VERSION).toBe('bench/5');
    expect(JSON.stringify(cache.asked[0])).toBe('["bench/5","factory-verify:test","tree-cand","npm ci","npm run lint",{"A":"1"},["x"],[]]');
  });

  it('passes the keyed env and the run-only env to the command and keeps the second out of the key', async () => {
    const { repo, cand, cache, runner } = setup();
    await runner.run(repo, 'cand', 'P1', 'pytest', { env: { MODE: 'ci' }, runEnv: { PASSWORD: 'random' } });
    expect(cand.calls.at(-1)!.env).toEqual({ MODE: 'ci', PASSWORD: 'random' });
    expect(JSON.stringify(cache.asked[0])).not.toContain('random');
  });

  it('never remembers a timeout or a failed install, and installs only once per container', async () => {
    const t = setup({ cand: [{ match: /^slow$/, code: 137, timedOut: true }] });
    expect((await t.runner.run(t.repo, 'cand', 'slow', 'slow')).cached).toBe(false);
    expect((await t.runner.run(t.repo, 'cand', 'slow', 'slow')).cached).toBe(false);

    const f = setup({ install: [{ match: /^npm ci$/, code: 1, stderr: 'registry down' }] });
    const first = await f.runner.run(f.repo, 'cand', 'L1', 'npm test');
    expect(first.installFailed).toBe(true);
    expect(first.tail).toContain('install: ');
    expect(first.tail).toContain('registry down');
    expect(f.cand.ran(/^npm test$/)).toBe(0);
    expect((await f.runner.run(f.repo, 'cand', 'L1', 'npm test')).cached).toBe(false);
    expect(f.cand.ran(/^npm ci$/)).toBe(1);
  });

  it('re-installs after the container was stopped', async () => {
    const { repo, cand, runner } = setup();
    await runner.run(repo, 'cand', 'a', 'one');
    await cand.stop();
    await runner.run(repo, 'cand', 'b', 'two');
    expect(cand.ran(/^npm ci$/)).toBe(2);
  });

  it('only remembers a result that is a pass, or a failure when a failure was expected', async () => {
    const { repo, runner } = setup({ cand: [{ match: /^bad$/, code: 1 }] });
    expect((await runner.run(repo, 'cand', 'bad', 'bad')).cached).toBe(false);
    expect((await runner.run(repo, 'cand', 'bad', 'bad')).cached).toBe(false);
    expect((await runner.run(repo, 'cand', 'bad', 'bad', { expectFail: true })).cached).toBe(false);
    expect((await runner.run(repo, 'cand', 'bad', 'bad', { expectFail: true })).cached).toBe(true);
  });

  it('removes a committed result file before a generator runs, and returns what the generator wrote', async () => {
    const { repo, cand, runner } = setup({ cand: [{ match: /^gen$/, files: { '/work/out.json': '{"ok":true}' } }] });
    const v = await runner.run(repo, 'cand', 'L2:gen', 'gen', { collect: '/work/out.json' });
    expect(v.collected).toBe('{"ok":true}');
    const order = cand.calls.map((c) => c.command);
    expect(order.indexOf("rm -f -- '/work/out.json'")).toBeGreaterThan(-1);
    expect(order.indexOf("rm -f -- '/work/out.json'")).toBeLessThan(order.indexOf('gen'));
  });

  it('does not remove a file under /tmp, and fails the run when the committed copy cannot be removed', async () => {
    const t = setup({ cand: [{ match: /^gen$/, files: { '/tmp/routes.txt': 'GET /' } }] });
    const v = await t.runner.run(t.repo, 'cand', 'routes', 'gen', { collect: '/tmp/routes.txt' });
    expect(v.collected).toBe('GET /');
    expect(t.cand.ran(/rm -f/)).toBe(0);

    const u = setup({ cand: [{ match: /rm -f/, code: 1, stderr: 'read-only file system' }] });
    const w = await u.runner.run(u.repo, 'cand', 'L2:gen', 'gen', { collect: '/work/spec.json' });
    expect(w.exitCode).toBe(1);
    expect(w.tail).toContain('a stale copy could pass');
    expect(u.cand.ran(/^gen$/)).toBe(0);
  });

  it('runs an install-only check without running the command', async () => {
    const { repo, cand, runner } = setup();
    const v = await runner.run(repo, 'cand', 'L0:app:install', 'npm ci', { isInstall: true });
    expect(v.exitCode).toBe(0);
    expect(v.installFailed).toBe(false);
    expect(cand.ran(/^npm ci$/)).toBe(1);
  });
});

describe('comparing a failing candidate with the base', () => {
  const fail = (...ids: string[]): Scripted => ({ match: /^npm test$/, code: 1, stdout: ids.map((i) => `FAILED ${i} - boom`).join('\n') });

  it('marks a failure that every failing test also has on the base as red on the base', async () => {
    const { repo, runner } = setup({ cand: [fail('tests/a.py::one')], base: [fail('tests/a.py::one', 'tests/b.py::two')] });
    const check = runner.toCheck('L1:app:unit', 'app', 'npm test', await runner.run(repo, 'cand', 'L1:app:unit', 'npm test'));
    expect(check.passed).toBe(false);
    const after = await runner.withBaseline(repo, check, 'L1:app:unit', 'npm test');
    expect(after.baselineRed).toBe(true);
    expect(after.note).toContain('every failing test also fails on the base commits');
  });

  it('does not mark it red on the base when a test fails only on the candidate', async () => {
    const { repo, runner } = setup({ cand: [fail('tests/a.py::one', 'tests/c.py::new')], base: [fail('tests/a.py::one')] });
    const check = runner.toCheck('L1:app:unit', 'app', 'npm test', await runner.run(repo, 'cand', 'L1:app:unit', 'npm test'));
    const after = await runner.withBaseline(repo, check, 'L1:app:unit', 'npm test');
    expect(after.baselineRed).toBeUndefined();
    expect(after.note).toContain('1 test(s) fail only on the candidate: tests/c.py::new');
  });

  it('falls back to comparing exit codes when the output has no test ids', async () => {
    const { repo, runner } = setup({ cand: [{ match: /^npm test$/, code: 1 }], base: [{ match: /^npm test$/, code: 1 }] });
    const check = runner.toCheck('L1:app:unit', 'app', 'npm test', await runner.run(repo, 'cand', 'L1:app:unit', 'npm test'));
    const after = await runner.withBaseline(repo, check, 'L1:app:unit', 'npm test');
    expect(after.baselineRed).toBe(true);
    expect(after.note).toContain('could not be compared by name');
  });

  it('leaves a passing check alone and does not touch the base', async () => {
    const { repo, base, runner } = setup();
    const check = runner.toCheck('L1:app:unit', 'app', 'npm test', await runner.run(repo, 'cand', 'L1:app:unit', 'npm test'));
    expect(await runner.withBaseline(repo, check, 'L1:app:unit', 'npm test')).toBe(check);
    expect(base.calls).toHaveLength(0);
  });

  it('does not call the failure inherited when the base passes, and stops the base container', async () => {
    const { repo, base, runner } = setup({ cand: [fail('tests/a.py::one')] });
    const check = runner.toCheck('L1:app:unit', 'app', 'npm test', await runner.run(repo, 'cand', 'L1:app:unit', 'npm test'));
    const after = await runner.withBaseline(repo, check, 'L1:app:unit', 'npm test');
    expect(after.baselineRed).toBeUndefined();
    expect(base.running).toBe(false);
  });
});

describe('what a failure means, as data', () => {
  const spec = (repo: BenchRepo, over: Partial<Parameters<CheckRunner['check']>[0]> = {}) => ({ id: 'X:app', repo, command: 'npm test', ...over });

  it('passes a command that exits 0, and fails one that does not, by default', async () => {
    const t = setup({ cand: [{ match: /^bad$/, code: 1, stderr: 'broke' }] });
    expect((await t.runner.check(spec(t.repo))).status).toBe('passed');
    const bad = await t.runner.check(spec(t.repo, { id: 'Y:app', command: 'bad' }));
    expect(bad.status).toBe('failed');
    expect(bad.check.passed).toBe(false);
    expect(bad.check.note).toContain('broke');
  });

  it('treats a timeout as a failure by default, and a failed install as one too', async () => {
    const slow = setup({ cand: [{ match: /^slow$/, code: 137, timedOut: true }] });
    expect((await slow.runner.check(spec(slow.repo, { command: 'slow' }))).status).toBe('failed');
    const noInstall = setup({ install: [{ match: /^npm ci$/, code: 1, stderr: 'registry down' }] });
    const v = await noInstall.runner.check(spec(noInstall.repo));
    expect(v.status).toBe('failed');
    expect(v.value.installFailed).toBe(true);
  });

  it('an advisory check says flag or not-run and so can never produce a failed check', async () => {
    const t = setup({ cand: [{ match: /^bad$/, code: 1, stderr: 'noisy' }, { match: /^slow$/, code: 137, timedOut: true }] });
    const flagged = await t.runner.check(spec(t.repo, { id: 'M1', command: 'bad', on: { exit: 'flag' } }));
    expect(flagged.status).toBe('flagged');
    expect(flagged.check.passed).toBe(true);
    expect(flagged.check.note).toContain('flagged');
    const notRun = await t.runner.check(spec(t.repo, { id: 'M2', command: 'slow', on: { exit: 'not-run', timeout: 'not-run' } }));
    expect(notRun.status).toBe('not-run');
    expect(notRun.check.passed).toBe(true);
    // The same command with the default table is a failure: the table is the only difference.
    expect((await t.runner.check(spec(t.repo, { id: 'M3', command: 'bad' }))).status).toBe('failed');
  });

  it('with expectFail, a failing command passes, and a timeout or failed install still does not', async () => {
    const t = setup({ cand: [{ match: /^bad$/, code: 1 }, { match: /^slow$/, code: 137, timedOut: true }] });
    expect((await t.runner.check(spec(t.repo, { id: 'R1', command: 'bad', run: { expectFail: true } }))).status).toBe('passed');
    expect((await t.runner.check(spec(t.repo, { id: 'R2', command: 'slow', run: { expectFail: true } }))).status).toBe('failed');
    const noInstall = setup({ install: [{ match: /^npm ci$/, code: 1 }] });
    expect((await noInstall.runner.check(spec(noInstall.repo, { run: { expectFail: true } }))).status).toBe('failed');
  });

  it('runs a failed candidate check again on the base when asked, and not otherwise', async () => {
    const fail: Scripted = { match: /^npm test$/, code: 1, stdout: 'FAILED tests/a.py::one - boom' };
    const withCompare = setup({ cand: [fail], base: [fail] });
    const a = await withCompare.runner.check(spec(withCompare.repo, { baseline: 'compare' }));
    expect(a.check.baselineRed).toBe(true);
    expect(withCompare.base.ran(/^npm test$/)).toBe(1);
    const without = setup({ cand: [fail], base: [fail] });
    const b = await without.runner.check(spec(without.repo));
    expect(b.check.baselineRed).toBeUndefined();
    expect(without.base.calls).toHaveLength(0);
  });

  it('gives the same check as running and judging by hand, which is what the plane did before', async () => {
    const t = setup({ cand: [{ match: /^bad$/, code: 3, stderr: 'oops' }] });
    for (const command of ['npm test', 'bad']) {
      const hand = t.runner.toCheck(`H:${command}`, 'app', command, await t.runner.run(t.repo, 'cand', `H:${command}`, command));
      const viaCheck = (await t.runner.check(spec(t.repo, { id: `H:${command}`, command }))).check;
      expect({ ...viaCheck, logFile: undefined, note: undefined }).toEqual({ ...hand, logFile: undefined, note: undefined });
      expect(viaCheck.passed).toBe(hand.passed);
    }
  });
});

describe('turning a run into a check', () => {
  it('reports a reused result and keeps the log only for a fresh one', async () => {
    const { repo, runner } = setup();
    const a = runner.toCheck('id', 'app', 'cmd', await runner.run(repo, 'cand', 'id', 'cmd'));
    expect(a.passed).toBe(true);
    expect(a.logFile).toBeDefined();
    const b = runner.toCheck('id', 'app', 'cmd', await runner.run(repo, 'cand', 'id', 'cmd'));
    expect(b.logFile).toBeUndefined();
    expect(b.note).toBe('result reused for an identical tree');
  });

  it('notes why a failing command failed', async () => {
    const { repo, runner } = setup({ cand: [{ match: /^cmd$/, code: 2, stderr: 'it broke' }] });
    const c = runner.toCheck('id', 'app', 'cmd', await runner.run(repo, 'cand', 'id', 'cmd'));
    expect(c.passed).toBe(false);
    expect(c.exitCode).toBe(2);
    expect(c.note).toContain('it broke');
  });
});

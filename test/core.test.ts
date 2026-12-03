import { describe, expect, it } from 'vitest';
import { loadContext } from '../src/config.js';
import { EventLog } from '../src/log/eventlog.js';
import { normalizePlan, waves } from '../src/plan/dag.js';
import { PlanSchema } from '../src/plan/schema.js';
import { pushPatch } from '../src/prset/push.js';
import { checkReview } from '../src/review/reviewer.js';
import { validatePatch } from '../src/sandbox/patch-validate.js';
import { globToRegExp } from '../src/util/glob.js';
import { planeEnv, RealCredentialError } from '../src/verify/env.js';
import { decideGate, feedbackFor } from '../src/verify/evidence.js';
import { scanFakeGreen } from '../src/verify/fake-green.js';
import { makeWorld, manifest, patchFor, PLAN, sh, writeFiles } from './helpers.js';

describe('event log', () => {
  it('keeps the first event for a key and ignores later ones', () => {
    const log = new EventLog(':memory:');
    const first = log.append({ key: 'pr:api:BUG-1', type: 'pr', ticket: 'BUG-1', payload: { number: 1 } });
    const second = log.append({ key: 'pr:api:BUG-1', type: 'pr', ticket: 'BUG-1', payload: { number: 2 } });
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.event.payload).toEqual({ number: 1 });
    expect(log.all()).toHaveLength(1);
  });

  it('runs a keyed step once and returns the first result on retry', async () => {
    const log = new EventLog(':memory:');
    let runs = 0;
    const step = () => log.once('branch:api:BUG-1:r0', 'branch', 'BUG-1', async () => ({ n: ++runs }));
    expect(await step()).toEqual({ n: 1 });
    expect(await step()).toEqual({ n: 1 });
    expect(runs).toBe(1);
  });

  it('does not record a step that threw, so a retry runs it again', async () => {
    const log = new EventLog(':memory:');
    await expect(log.once('k', 't', 'BUG-1', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await log.once('k', 't', 'BUG-1', () => 'ok')).toBe('ok');
  });

  it('is append-only at the database level', () => {
    const log = new EventLog(':memory:');
    log.append({ key: 'a', type: 't', ticket: 'BUG-1', payload: 1 });
    const db = (log as unknown as { db: { prepare(sql: string): { run(): unknown } } }).db;
    expect(() => db.prepare("UPDATE events SET payload = '2'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM events').run()).toThrow(/append-only/);
  });
});

describe('leases and effects', () => {
  it('lets one worker hold a ticket, hands it over after expiry, and refuses a stale renew', () => {
    const log = new EventLog(':memory:');
    expect(log.acquire('T-1', 'a', 1000, 0)).toBe(true);
    expect(log.acquire('T-1', 'b', 1000, 500)).toBe(false); // still held by a
    expect(log.acquire('T-1', 'a', 1000, 500)).toBe(true); // the holder may take it again
    expect(log.acquire('T-1', 'b', 1000, 1600)).toBe(true); // a's lease ran out at 1500
    expect(log.renew('T-1', 'a', 1000, 1700)).toBe(false); // a has lost it and must stop
    expect(log.holder('T-1', 1700)).toMatchObject({ owner: 'b' });
    log.release('T-1', 'a'); // a cannot release b's lease
    expect(log.holder('T-1', 1700)?.owner).toBe('b');
    log.release('T-1', 'b');
    expect(log.holder('T-1', 1700)).toBeUndefined();
    // A different ticket is independent.
    expect(log.acquire('T-2', 'b', 1000, 0)).toBe(true);
  });

  it('records an intent, adopts what a crashed attempt created, and never creates it twice', async () => {
    const log = new EventLog(':memory:');
    const external: string[] = [];
    const find = () => external[0] ?? null;
    // The first attempt creates the thing and crashes before its result is logged.
    await expect(
      log.onceEffect('pr:x', 'pr', 'T-1', {
        find,
        run: () => {
          external.push('pr-1');
          throw new Error('crash');
        },
      }),
    ).rejects.toThrow('crash');
    expect(log.get('intent:pr:x')).toBeDefined();
    expect(log.get('pr:x')).toBeUndefined();

    // The retry finds it and adopts it. It does not run again, and the retry is visible in the log.
    const adopted = await log.onceEffect('pr:x', 'pr', 'T-1', { find, run: () => (external.push('pr-2'), 'pr-2') });
    expect(adopted).toBe('pr-1');
    expect(external).toEqual(['pr-1']);
    expect(log.get('reconciled:pr:x')).toBeDefined();

    // Once logged, neither find nor run is called again.
    const again = await log.onceEffect('pr:x', 'pr', 'T-1', { find: () => 'unexpected', run: () => 'unexpected' });
    expect(again).toBe('pr-1');
  });

  it('creates the thing when nothing exists, without calling it a retry', async () => {
    const log = new EventLog(':memory:');
    const made = await log.onceEffect('pr:y', 'pr', 'T-1', { find: () => null, run: () => 'pr-9' });
    expect(made).toBe('pr-9');
    expect(log.get('intent:pr:y')).toBeDefined();
    expect(log.get('reconciled:pr:y')).toBeUndefined();
  });
});

describe('verification plane environment', () => {
  const fakeKey = (prefix: string, n: number) => prefix + 'a'.repeat(n);

  it('leaves the orchestrator\'s credentials out and keeps only ordinary host variables', () => {
    const host = {
      PATH: '/usr/bin',
      HOME: '/home/x',
      LC_ALL: 'C',
      DOCKER_HOST: 'unix:///var/run/docker.sock',
      COMPOSE_PROJECT_NAME: 'p',
      ANTHROPIC_API_KEY: fakeKey('sk-ant-', 30),
      GITHUB_TOKEN: fakeKey('ghp_', 36),
      JIRA_API_TOKEN: 'jira-token',
      DOCKER_AUTH_CONFIG: '{"auths":{}}',
      AWS_SECRET_ACCESS_KEY: 'secret',
    };
    expect(planeEnv({}, host)).toEqual({ PATH: '/usr/bin', HOME: '/home/x', LC_ALL: 'C', DOCKER_HOST: 'unix:///var/run/docker.sock', COMPOSE_PROJECT_NAME: 'p' });
  });

  it('passes the synthetic values the stack is configured with, including a local test database', () => {
    const extra = {
      API_IMAGE: 'factory-api:abc',
      API_SPEC: '/contract/openapi.json',
      JOURNEY_IMAGE: 'factory-journey:0.2.0',
      CASES_DIR: '/cases',
      JOURNEY_SCREENSHOTS: '1',
      SEED_URL: 'postgres://postgres:factory-test@postgres:5432/app',
    };
    expect(planeEnv(extra, { PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin', ...extra });
  });

  it('refuses a variable whose name or value looks like a real credential', () => {
    expect(() => planeEnv({ DB_PASSWORD: 'x' }, {})).toThrow(RealCredentialError);
    expect(() => planeEnv({ SOME_VAR: fakeKey('ghp_', 36) }, {})).toThrow(/SOME_VAR/);
    expect(() => planeEnv({ NOTE: 'postgres://app:hunter2hunter2@db.prod.example.com:5432/app' }, {})).toThrow(/NOTE/);
    expect(() => planeEnv({ A: '1', STRIPE_SECRET_KEY: 'x', B: '2' }, {})).toThrow(/STRIPE_SECRET_KEY/);
  });
});

describe('pushing a factory branch', () => {
  const world = makeWorld();
  const base = sh(world.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
  const opts = (date: string) => ({ repo: 'api', branch: 'factory/LEASE-1', baseSha: base, patch: world.patches.api, message: 'm', date });
  const branchSha = () => sh(world.repos.api, 'git', ['rev-parse', 'refs/heads/factory/LEASE-1']).trim();
  const find = async (): Promise<string | null> => {
    try {
      return branchSha();
    } catch {
      return null;
    }
  };

  it('replaces its own branch for a repair round, and never overwrites a change someone else made', async () => {
    const first = await pushPatch(world.repos.api, opts('2026-01-01T00:00:00Z'), find);
    expect(branchSha()).toBe(first);
    // A repair round makes a different commit and replaces the branch.
    const second = await pushPatch(world.repos.api, opts('2026-01-02T00:00:00Z'), find);
    expect(second).not.toBe(first);
    expect(branchSha()).toBe(second);
    // Someone moves the branch after the factory looked at it. The push is refused, not forced through.
    const seen = branchSha();
    sh(world.repos.api, 'git', ['branch', '-f', 'factory/LEASE-1', base]);
    await expect(pushPatch(world.repos.api, opts('2026-01-03T00:00:00Z'), async () => seen)).rejects.toThrow();
    expect(branchSha()).toBe(base);
  });
});

describe('plan DAG', () => {
  const ctx = makeWorld().ctx;

  it('puts the provider before the consumer even when the planner omits the edge', () => {
    const plan = normalizePlan(PlanSchema.parse(PLAN), ctx.serviceMap);
    expect(waves(plan)).toEqual([['api'], ['web']]);
  });

  it('rejects cycles, unknown repos and dependencies outside the plan', () => {
    const base = PlanSchema.parse(PLAN);
    const cyc = { ...base, repos: [{ ...base.repos[0]!, name: 'api', dependsOn: ['web'] }, { ...base.repos[1]!, name: 'web', dependsOn: ['api'] }] };
    expect(() => normalizePlan(cyc, ctx.serviceMap)).toThrow(/cycle/);
    expect(() => normalizePlan({ ...base, repos: [{ ...base.repos[0]!, name: 'billing' }] }, ctx.serviceMap)).toThrow(/not in the service map/);
    expect(() => normalizePlan({ ...base, repos: [{ ...base.repos[0]!, name: 'web', dependsOn: ['ghost'] }] }, ctx.serviceMap)).toThrow(/not part of the plan/);
  });
});

describe('glob', () => {
  it('matches ** across directories and * within one', () => {
    expect(globToRegExp('.github/**').test('.github/workflows/ci.yml')).toBe(true);
    expect(globToRegExp('**/Dockerfile').test('Dockerfile')).toBe(true);
    expect(globToRegExp('**/Dockerfile').test('a/b/Dockerfile')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/a/b.ts')).toBe(false);
    expect(globToRegExp('**/*.spec.ts').test('src/order.spec.ts')).toBe(true);
  });
});

describe('patch validation', () => {
  const world = makeWorld();
  const rules = { ...world.ctx.config.patch, allowedPaths: ['**'] };
  const base = sh(world.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
  const check = (patch: string, r = rules) => validatePatch(world.repos.api, base, patch, r);

  it('accepts an ordinary source change and re-emits it canonically', async () => {
    const v = await check(world.patches.api);
    expect(v.ok).toBe(true);
    expect(v.files).toEqual(['src/order.ts']);
    expect(v.canonicalPatch).toContain('totalCents');
  });

  it('rejects an empty patch and one that does not apply', async () => {
    expect((await check('')).errors).toEqual(['patch is empty']);
    expect((await check(world.patches.web)).errors[0]).toMatch(/does not apply/);
  });

  it('rejects edits to CI workflows', async () => {
    const patch = patchFor(world.repos.api, (d) => writeFiles(d, { '.github/workflows/ci.yml': 'name: ci\non: push\n' }));
    expect((await check(patch)).errors.join()).toMatch(/protected path/);
  });

  it('rejects changes to dependency and lock files in every ecosystem, unless a person allows them', async () => {
    const files = ['package.json', 'pnpm-lock.yaml', 'requirements.txt', 'services/api/requirements-dev.txt', 'pyproject.toml', 'go.mod', 'Cargo.lock', 'Gemfile.lock', 'composer.json', 'app/App.csproj', 'build.gradle.kts'];
    for (const file of files) {
      const patch = patchFor(world.repos.api, (d) => writeFiles(d, { [file]: 'changed\n' }));
      const v = await check(patch);
      expect(v.ok, file).toBe(false);
      expect(v.errors.join(), file).toMatch(/dependency or lock file/);
    }
    // A person can allow it, and the rest of the rules still apply.
    const patch = patchFor(world.repos.api, (d) => writeFiles(d, { 'requirements.txt': 'left-pad==1.0\n' }));
    expect((await check(patch, { ...rules, allowDependencyChanges: true })).ok).toBe(true);
    // A look-alike name is not a dependency file.
    const lookalike = patchFor(world.repos.api, (d) => writeFiles(d, { 'docs/requirements-notes.md': 'notes\n' }));
    expect((await check(lookalike)).ok).toBe(true);
  });

  it('rejects paths outside the allowed scope', async () => {
    const v = await check(world.patches.api, { ...rules, allowedPaths: ['docs/**'] });
    expect(v.errors.join()).toMatch(/outside the allowed scope/);
  });

  it('rejects symlinks, binaries and oversized patches', async () => {
    const link = patchFor(world.repos.api, (d) => sh(d, 'ln', ['-s', '/etc/passwd', 'src/link']));
    expect((await check(link)).errors.join()).toMatch(/symlinks are not allowed/);
    const bin = patchFor(world.repos.api, (d) => writeFiles(d, { 'src/blob.bin': '\u0000\u0001\u0002binary\u0000' }));
    expect((await check(bin)).errors.join()).toMatch(/binary files are not allowed/);
    expect((await check(world.patches.api, { ...rules, maxBytes: 10 })).errors.join()).toMatch(/the limit is 10/);
  });
});

describe('fake-green scan', () => {
  const world = makeWorld();
  const scan = async (edit: (d: string) => void) => {
    const dir = `${world.dir}/scan-${Math.random().toString(36).slice(2)}`;
    sh(world.dir, 'git', ['clone', '-q', world.repos.api, dir]);
    const base = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    edit(dir);
    sh(dir, 'git', ['add', '-A']);
    sh(dir, 'git', ['commit', '-q', '-m', 'candidate']);
    const head = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    return (await scanFakeGreen(dir, 'api', base, head, ['**/*.spec.ts'])).map((f) => f.kind);
  };

  it('passes a change that swaps one real assertion for another', async () => {
    expect(await scan((d) => writeFiles(d, { 'src/order.spec.ts': 'expect(totalCents).toBe(12999);\nexpect(1).toBe(1);\n' }))).toEqual([]);
  });

  it('flags a real assertion swapped for one that cannot fail, though the count is unchanged', async () => {
    expect(await scan((d) => writeFiles(d, { 'src/order.spec.ts': 'expect(2).toBe(2);\nexpect(1).toBe(1);\n' }))).toEqual(['assertions-weakened']);
    expect(await scan((d) => writeFiles(d, { 'src/order.spec.ts': 'expect(customer).toBeTruthy();\nexpect(1).toBe(1);\n' }))).toEqual(['assertions-weakened']);
    expect(await scan((d) => writeFiles(d, { 'src/order.spec.ts': 'expect(order).toBe(order);\nexpect(1).toBe(1);\n' }))).toEqual(['assertions-weakened']);
  });

  it('flags removed assertions, skipped tests, deleted tests and test-script edits', async () => {
    expect(await scan((d) => writeFiles(d, { 'src/order.spec.ts': 'expect(1).toBe(1);\n' }))).toEqual(['assertions-removed']);
    expect(await scan((d) => writeFiles(d, { 'src/order.spec.ts': "it.skip('x', () => {});\nexpect(total).toBe(129.99);\nexpect(1).toBe(1);\n" }))).toEqual(['test-skipped']);
    expect(await scan((d) => sh(d, 'git', ['rm', '-q', 'src/order.spec.ts']))).toEqual(['test-deleted']);
    expect(await scan((d) => writeFiles(d, { 'package.json': '{ "scripts": { "test": "true" } }\n' }))).toEqual(['test-config-changed']);
  });
});

describe('fake-green scan for Python and unittest assertions', () => {
  const world = makeWorld();
  /** `before` is committed as the base, `after` as the candidate; both are the same Python test file. */
  const scanPy = async (before: string, after: string) => {
    const dir = `${world.dir}/pyscan-${Math.random().toString(36).slice(2)}`;
    sh(world.dir, 'git', ['clone', '-q', world.repos.api, dir]);
    writeFiles(dir, { 'tests/test_order.py': before });
    sh(dir, 'git', ['add', '-A']);
    sh(dir, 'git', ['commit', '-q', '-m', 'base']);
    const base = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    writeFiles(dir, { 'tests/test_order.py': after });
    sh(dir, 'git', ['add', '-A']);
    sh(dir, 'git', ['commit', '-q', '-m', 'candidate']);
    const head = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    return (await scanFakeGreen(dir, 'api', base, head, ['tests/**/test_*.py'])).map((f) => f.kind);
  };
  const REAL = 'def test_total():\n    assert total_cents(order) == 12999\n    assert order.items == 3\n';

  it('flags a plain `assert` swapped for `assert True`, which the count alone cannot see', async () => {
    expect(await scanPy(REAL, 'def test_total():\n    assert True\n    assert order.items == 3\n')).toEqual(['assertions-weakened']);
    expect(await scanPy(REAL, 'def test_total():\n    assert order is not None\n    assert order.items == 3\n')).toEqual(['assertions-weakened']);
  });

  it('counts a removed Python assertion, and passes a real swap', async () => {
    expect(await scanPy(REAL, 'def test_total():\n    assert order.items == 3\n')).toEqual(['assertions-removed']);
    expect(await scanPy(REAL, 'def test_total():\n    assert total_cents(order) == 13999\n    assert order.items == 3\n')).toEqual([]);
  });

  it('flags unittest-style assertions weakened the same way', async () => {
    const before = 'class T(TestCase):\n    def test_a(self):\n        self.assertEqual(total(), 12999)\n        self.assertEqual(n(), 3)\n';
    expect(await scanPy(before, 'class T(TestCase):\n    def test_a(self):\n        self.assertTrue(True)\n        self.assertEqual(n(), 3)\n')).toEqual(['assertions-weakened']);
  });
});

describe('gate', () => {
  const plan = PlanSchema.parse(PLAN);
  const input = { ticket: 'BUG-1', round: 0, plan, repos: [], pinned: {}, outDir: '' };

  it('passes only with target level, reproduction and sealed cases all in place', () => {
    expect(manifest(input).gate).toBe('pass');
    expect(manifest(input).reached).toBe('L4');
  });

  it('fails when a level fails, and stops counting levels above it', () => {
    const m = manifest(input, { failL1: true });
    expect(m.gate).toBe('fail');
    expect(m.reached).toBe('L0');
    expect(feedbackFor(m)).toContain('L1 check failed');
  });

  it('never reports a pass when sealed cases did not run', () => {
    const good = manifest(input);
    const g = decideGate({ plan, levels: good.levels, repro: good.repro, flags: [], sealed: { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'sealed directory not found' } });
    expect(g.gate).toBe('flagged');
    expect(g.reasons.join()).toContain('sealed cases did NOT run');
  });

  it('flags an unreproduced bug even at L4, and fails when the repro still fails on the candidate', () => {
    const good = manifest(input);
    const r0 = decideGate({ ...good, plan, repro: { grade: 'R0', failedOnBase: false, passedOnCandidate: true, detail: 'journey passed on base' } });
    expect(r0.gate).toBe('flagged');
    const still = decideGate({ ...good, plan, repro: { grade: 'R2', failedOnBase: true, passedOnCandidate: false, detail: 'still failing' } });
    expect(still.gate).toBe('fail');
  });

  it('keeps sealed case content out of coder feedback', () => {
    const good = manifest(input);
    const m = { ...good, sealed: { status: 'failed' as const, total: 2, passed: 1, failedCases: [2] }, gate: 'fail' as const };
    expect(feedbackFor(m)).toContain('1 sealed acceptance case(s) failed');
    expect(feedbackFor(m)).not.toMatch(/#2|orders/);
  });
});

describe('review check', () => {
  const evidence = manifest({ ticket: 'BUG-1', round: 0, plan: PlanSchema.parse(PLAN), repos: [], pinned: {}, outDir: '' });

  it('accepts a review that cites passing checks', () => {
    expect(checkReview({ verdict: 'approve', reliedOn: ['L4:check'] }, evidence).valid).toBe(true);
  });

  it('accepts a review that cites the reproduction checks, but not one that did not pass', () => {
    const withRepro = {
      ...evidence,
      repro: {
        ...evidence.repro,
        checks: [
          { id: 'R2:base:repro-journey-fails', command: 'x', exitCode: 0, passed: true, durationMs: 1 },
          { id: 'R1:repo:new-tests-fail-on-base', command: 'x', exitCode: 1, passed: false, durationMs: 1 },
        ],
      },
    };
    expect(checkReview({ verdict: 'approve', reliedOn: ['R2:base:repro-journey-fails', 'L4:check'] }, withRepro).valid).toBe(true);
    expect(checkReview({ verdict: 'approve', reliedOn: ['R1:repo:new-tests-fail-on-base'] }, withRepro).problems.join()).toMatch(/missing or did not pass/);
  });

  it('rejects an approval that cites nothing or cites evidence that does not exist', () => {
    expect(checkReview({ verdict: 'approve', reliedOn: [] }, evidence).valid).toBe(false);
    expect(checkReview({ verdict: 'approve', reliedOn: ['L5:staging'] }, evidence).problems.join()).toMatch(/missing or did not pass/);
    expect(checkReview({ verdict: 'lgtm' }, evidence).valid).toBe(false);
  });
});

describe('config', () => {
  it('loads the real factory config and service map', () => {
    const ctx = loadContext({ state: makeWorld().ctx.paths.state });
    expect(ctx.serviceMap.repos.web?.consumes).toEqual(['api']);
    expect(ctx.config.models.coder).not.toBe(ctx.config.models.reviewer);
  });
});

describe('gate and the repro journey', () => {
  it('flags a run whose repro journey was never seen failing on base, even if unit tests reproduce the bug', () => {
    const plan = PlanSchema.parse(PLAN);
    const good = manifest({ ticket: 'BUG-1', round: 0, plan, repos: [], pinned: {}, outDir: '' });
    const g = decideGate({ ...good, plan, repro: { grade: 'R1', failedOnBase: true, passedOnCandidate: true, detail: 'unit tests only' } });
    expect(g.gate).toBe('flagged');
    expect(g.reasons.join()).toContain('not shown to fail on the base commits');
  });

  it('does not pass a repro that failed on base but has no result on the candidates', () => {
    const plan = PlanSchema.parse(PLAN);
    const good = manifest({ ticket: 'BUG-1', round: 0, plan, repos: [], pinned: {}, outDir: '' });
    const none = decideGate({ ...good, plan, repro: { grade: 'R2', failedOnBase: true, passedOnCandidate: null, detail: 'fails on base' } });
    expect(none.gate).toBe('flagged');
    expect(none.reasons.join()).toContain('produced no result on the candidate commits');
    // The complete proof still passes, and a repro that still fails is still a hard failure.
    expect(decideGate({ ...good, plan, repro: { grade: 'R2', failedOnBase: true, passedOnCandidate: true, detail: 'ok' } }).gate).toBe('pass');
    expect(decideGate({ ...good, plan, repro: { grade: 'R2', failedOnBase: true, passedOnCandidate: false, detail: 'still fails' } }).gate).toBe('fail');
  });

  it('holds a feature to person-written acceptance cases: missing flags it, failing fails it, passing lets it through', () => {
    const plan = PlanSchema.parse(PLAN);
    const good = manifest({ ticket: 'FEAT-1', round: 0, plan, repos: [], pinned: {}, outDir: '' });
    const levels = good.levels;
    const repro = { grade: 'R2' as const, failedOnBase: true, passedOnCandidate: true, detail: 'ok' };
    const gate = (acceptance: Parameters<typeof decideGate>[0]['acceptance'], acceptanceRequired = true) => decideGate({ ...good, plan, repro, levels, acceptance, acceptanceRequired });
    expect(gate(undefined).gate).toBe('flagged');
    expect(gate(undefined).reasons.join()).toContain('no person-written acceptance cases');
    expect(gate({ status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'none' }).gate).toBe('flagged');
    expect(gate({ status: 'failed', total: 2, passed: 1, failedCases: [2] }).gate).toBe('fail');
    expect(gate({ status: 'did_not_run', total: 2, passed: 0, failedCases: [], reason: 'stack down' }).reasons.join()).toContain('acceptance cases did NOT run');
    expect(gate({ status: 'passed', total: 2, passed: 2, failedCases: [] }).gate).toBe('pass');
    // A bug needs none.
    expect(gate(undefined, false).gate).toBe('pass');
  });

  it('fails the gate on a level that is red on the base too (tests must pass to merge), and says it was already red', () => {
    const plan = PlanSchema.parse(PLAN);
    const good = manifest({ ticket: 'BUG-1', round: 0, plan, repos: [], pinned: {}, outDir: '' });
    const check = (id: string, baselineRed?: boolean) => ({ id, command: 'x', exitCode: 1, passed: false, durationMs: 0, baselineRed });
    const repro = { grade: 'R2' as const, failedOnBase: true, passedOnCandidate: true, detail: 'ok' };
    const inherited = decideGate({ ...good, plan, repro, levels: [{ level: 'L1', status: 'failed', checks: [check('L1:a:unit', true)] }] });
    expect(inherited.gate).toBe('fail');
    expect(inherited.reasons.join()).toContain('already red on the base commits');
    expect(inherited.reasons.join()).toContain('must be green before this can merge');
    const own = decideGate({ ...good, plan, repro, levels: [{ level: 'L1', status: 'failed', checks: [check('L1:a:unit', true), check('L1:b:unit')] }] });
    expect(own.gate).toBe('fail');
  });
});

describe('cloneAt', () => {
  it('fetches the requested commit and its ancestors, and no other branch', async () => {
    const { cloneAt } = await import('../src/util/git.js');
    const world = makeWorld();
    const base = sh(world.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
    sh(world.repos.api, 'git', ['checkout', '-q', '-b', 'human-fix']);
    writeFiles(world.repos.api, { 'src/order.ts': 'export const totalCents = 12999; // the answer\n' });
    sh(world.repos.api, 'git', ['commit', '-qam', 'the fix']);
    sh(world.repos.api, 'git', ['checkout', '-q', 'main']);

    const dest = `${world.dir}/clone`;
    await cloneAt(world.repos.api, base, dest);
    expect(sh(dest, 'git', ['rev-parse', 'HEAD']).trim()).toBe(base);
    expect(sh(dest, 'git', ['log', '--all', '--oneline']).trim().split('\n')).toHaveLength(1);
    expect(sh(dest, 'git', ['rev-list', '--all', '--count']).trim()).toBe('1');
  });
});

describe('workspaces', () => {
  it('a new workspace loads with the engine defaults and protects deploy, secret and schema files', async () => {
    const { loadContext } = await import('../src/config.js');
    const { initWorkspace } = await import('../src/workspace.js');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = join(mkdtempSync(join(tmpdir(), 'factory-ws-')), 'ws');
    initWorkspace(dir);
    expect(() => initWorkspace(dir)).toThrow(/already holds a workspace/);
    const ctx = loadContext({ workspace: dir, state: join(dir, '.factory') });
    expect(Object.keys(ctx.serviceMap.repos)).toEqual([]);
    expect(ctx.paths.workspace).toBe(dir);
    expect(ctx.paths.profiles).toBe(join(dir, 'verification', 'profiles'));
    expect(ctx.config.patch.protectedPaths).toEqual(expect.arrayContaining(['deploy/**', 'fly.toml', '.env*', '**/migrations/**']));
  });

  it('repo paths, Dockerfiles, profiles, journeys and sealed cases come from the workspace, not the engine', async () => {
    const { loadContext, inWorkspace, FACTORY_ROOT } = await import('../src/config.js');
    const { initWorkspace } = await import('../src/workspace.js');
    const { mkdirSync, mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = join(mkdtempSync(join(tmpdir(), 'factory-ws-')), 'ws');
    initWorkspace(dir);
    writeFileSync(join(dir, 'service-map.yaml'), 'repos:\n  shop:\n    path: ../shop\n    service: shop\n    commands: { install: "true", l0: "true", l1: "true", testFiles: "true" }\n    stack: { dockerfile: stack/dockerfiles/shop.Dockerfile, imageEnv: SHOP_IMAGE, l3: { profile: shop, journeys: l3-shop } }\n');
    writeFileSync(join(dir, 'stack', 'dockerfiles', 'shop.Dockerfile'), 'FROM scratch\n');
    mkdirSync(join(dir, '..', 'shop'));
    const ctx = loadContext({ workspace: dir, state: join(dir, '.factory') });
    expect(ctx.serviceMap.repos.shop!.path).toBe(join(dir, '..', 'shop'));
    expect(inWorkspace(ctx.paths, 'stack/dockerfiles/shop.Dockerfile')).toBe(join(dir, 'stack', 'dockerfiles', 'shop.Dockerfile'));
    // A file the workspace does not have falls back to the engine's.
    expect(inWorkspace(ctx.paths, 'docker/journey/Dockerfile')).toBe(join(FACTORY_ROOT, 'docker', 'journey', 'Dockerfile'));
    expect(ctx.paths.journeys).toBe(join(dir, 'verification', 'journeys'));
    expect(ctx.paths.sealed).toBe(join(dir, 'sealed', 'cases'));
  });

  it('refuses a workspace folder that does not exist', async () => {
    const { loadContext } = await import('../src/config.js');
    expect(() => loadContext({ workspace: '/nonexistent/factory-workspace' })).toThrow(/workspace folder does not exist/);
  });

  it('the engine repo holds no project files of its own', async () => {
    const { execFileSync } = await import('node:child_process');
    const { FACTORY_ROOT } = await import('../src/config.js');
    const files = execFileSync('git', ['ls-files'], { cwd: FACTORY_ROOT, encoding: 'utf8' }).split('\n');
    expect(files.filter((f) => /pilot-repo/i.test(f))).toEqual([]);
  });
});

describe('baseline comparison by test id', () => {
  it('reads failing ids from pytest and vitest style logs', async () => {
    const { failingTests } = await import('../src/verify/baseline.js');
    const log = ['..F', 'FAILED tests/test_a.py::test_b - AssertionError: assert 1 == 2', ' FAIL  src/x.test.ts > suite > does a thing', 'ERROR tests/test_c.py::test_d', 'FAILED to connect to the database', 'ERROR api:main.py:176 Unhandled exception request_id=e40666de on GET /widgets: no such table', 'ERROR api.main: something broke', '5 failed'].join('\n');
    expect([...failingTests(log)].sort()).toEqual(['src/x.test.ts > suite > does a thing', 'tests/test_a.py::test_b', 'tests/test_c.py::test_d']);
  });

  it('inherits only when no test fails that did not fail on base', async () => {
    const { compareToBase } = await import('../src/verify/baseline.js');
    const base = new Set(['a', 'b']);
    expect(compareToBase(new Set(['a']), base, true)).toEqual({ inherited: true, added: [], byTest: true });
    expect(compareToBase(new Set(['a', 'z']), base, true)).toEqual({ inherited: false, added: ['z'], byTest: true });
    // No ids in a log: exit codes only, and it says so.
    expect(compareToBase(new Set(), base, true)).toEqual({ inherited: true, added: [], byTest: false });
    // A base that passes means the failure is the change's.
    expect(compareToBase(new Set(['a']), new Set(), false).inherited).toBe(false);
  });
});

describe('plans and feedback', () => {
  it('accepts a plan that asks a question instead of changing anything, and rejects the two ways to get that wrong', () => {
    const base = { ...PLAN, repos: [] as unknown[] };
    expect(() => PlanSchema.parse({ ...base, needsInfo: 'What is the production type of widgets.published?' })).not.toThrow();
    // The build-only fields may be left out when only a question is asked.
    const { targetLevel: _t, doneMeans: _d, ...bare } = base;
    expect(() => PlanSchema.parse({ ...bare, needsInfo: 'q' })).not.toThrow();
    expect(() => PlanSchema.parse(base)).toThrow(/at least one repo/);
    expect(() => PlanSchema.parse({ ...PLAN, targetLevel: undefined })).toThrow();
    expect(() => PlanSchema.parse({ ...PLAN, needsInfo: 'x' })).toThrow(/must not also list repos/);
  });

  it('refuses a plan whose repro journey names a service the service map does not have, and accepts declared targets', async () => {
    const { normalizePlan } = await import('../src/plan/dag.js');
    const { ServiceMapSchema } = await import('../src/config.js');
    const map = ServiceMapSchema.parse({
      repos: { app: { path: '/x', service: 'app', targets: ['app-api', 'app-web'], commands: { install: 'true', l0: 'true', l1: 'true', testFiles: 'true' }, stack: { dockerfile: 'd', imageEnv: 'APP', l3: { profile: 'app', journeys: 'j' } } } },
    });
    const plan = (target: string) => ({ ticket: 'T-1', kind: 'bug' as const, summary: 's', rootCause: '', repos: [{ name: 'app', dependsOn: [], task: 't', criteria: [] }], targetLevel: 'L4' as const, doneMeans: 'd', repro: { name: 'r', steps: [{ target, path: '/x', expect: { status: 200 } }] } });
    expect(() => normalizePlan(plan('app'), map)).toThrow(/names target "app"/);
    expect(() => normalizePlan(plan('app-api'), map)).not.toThrow();
    expect(() => normalizePlan(plan('other-app'), map)).toThrow(/names target "other-app".*known: app-api, app-web/);
  });

  it('tells a coder when a failing check is red on the base commit too, instead of blaming the change', async () => {
    const { feedbackFor } = await import('../src/verify/evidence.js');
    const { manifest, PLAN } = await import('./helpers.js');
    const m = manifest({ ticket: PLAN.ticket, round: 0, plan: PLAN, repos: [], pinned: {}, outDir: '' } as never, { failL1: true });
    m.levels[1]!.checks[0]!.baselineRed = true;
    const text = feedbackFor(m);
    expect(text).toContain('red on the base commit too, so it is not caused by your change');
    expect(text).not.toContain('check failed: L1:api:unit');
  });
});

describe('target level for repos that cannot go higher', () => {
  const plan = (target: 'L1' | 'L2' | 'L4') => ({ ticket: 'T-1', kind: 'feature', summary: 's', rootCause: 'r', repos: [{ name: 'web', dependsOn: [], task: 't', criteria: [] }], targetLevel: target, doneMeans: 'd' }) as never;
  const map = (extra: object) => ({ repos: { web: { path: '.', defaultBranch: 'main', service: 'web', consumes: [], targets: [], commands: { install: 'i', l0: 'l', l1: 't', testFiles: 't' }, testGlobs: [], allowedPaths: ['**'], contract: {}, ...extra } } }) as never;

  it('is lowered to L1 for a repo with no stack and no contract', async () => {
    const { normalizePlan } = await import('../src/plan/dag.js');
    expect(normalizePlan(plan('L2'), map({})).targetLevel).toBe('L1');
    expect(normalizePlan(plan('L4'), map({})).targetLevel).toBe('L1');
    expect(normalizePlan(plan('L1'), map({})).targetLevel).toBe('L1');
  });

  it('is left alone for a repo with a contract', async () => {
    const { normalizePlan } = await import('../src/plan/dag.js');
    expect(normalizePlan(plan('L2'), map({ contract: { provides: { generate: 'g', spec: 'openapi.json' } } })).targetLevel).toBe('L2');
  });
});

describe('doctor: macOS folders hidden from launchd', () => {
  it('names the paths in Desktop, Documents or Downloads and nothing else', async () => {
    const { inMacProtectedFolders } = await import('../src/doctor.js');
    const r = inMacProtectedFolders({ engine: '/Users/me/Desktop/projects/factory', ws: '/Users/me/code/ws', docs: '/Users/me/Documents', lookalike: '/Users/me/Desktop2/x', dl: '/Users/me/Downloads/a/b' }, '/Users/me');
    expect(r.map((x) => x.split(' ')[0])).toEqual(['engine', 'docs', 'dl']);
  });
});

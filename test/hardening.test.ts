import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readProxyLedger } from '../src/budget/ledger.js';
import { Limits } from '../src/budget/limits.js';
import { EventLog } from '../src/log/eventlog.js';
import { proofFloor } from '../src/plan/dag.js';
import { Sandbox, modelProxyName } from '../src/sandbox/launcher.js';
import { checkRunToken, mintRunToken } from '../src/sandbox/run-token.js';
import { findUnsafeOutput } from '../src/verify/docker.js';

describe('output a candidate produced is only read when it is plain files', () => {
  const tree = () => {
    const d = mkdtempSync(join(tmpdir(), 'out-'));
    mkdirSync(join(d, 'storybook-static', 'assets'), { recursive: true });
    writeFileSync(join(d, 'storybook-static', 'iframe.html'), '<html></html>');
    writeFileSync(join(d, 'storybook-static', 'assets', 'a.js'), '1');
    return d;
  };
  it('accepts regular files and folders', () => {
    expect(findUnsafeOutput(tree())).toBeNull();
  });
  it('refuses a symbolic link anywhere in the tree, and a link standing in for the whole output', () => {
    const d = tree();
    symlinkSync('/etc/hosts', join(d, 'storybook-static', 'assets', 'link.js'));
    expect(findUnsafeOutput(d)).toBe('storybook-static/assets/link.js is a symbolic link');
    const whole = join(mkdtempSync(join(tmpdir(), 'out-')), 'spec.json');
    symlinkSync('/etc/passwd', whole);
    expect(findUnsafeOutput(whole)).toBe('. is a symbolic link');
  });
  it('does not follow a link that points at a folder', () => {
    const d = tree();
    symlinkSync(tmpdir(), join(d, 'storybook-static', 'up'));
    expect(findUnsafeOutput(d)).toMatch(/up is a symbolic link/);
  });
});

describe('the proof floor', () => {
  const plan = (kind: 'bug' | 'feature' | 'chore', targetLevel: 'L0' | 'L1' | 'L4') => ({ kind, targetLevel }) as never;
  it('keeps a bug a bug and a feature at least a feature, whatever the planner wrote', () => {
    expect(proofFloor(plan('chore', 'L0'), 'bug')).toEqual({ kind: 'bug', targetLevel: 'L1' });
    expect(proofFloor(plan('chore', 'L4'), 'feature')).toEqual({ kind: 'feature', targetLevel: 'L4' });
    expect(proofFloor(plan('bug', 'L0'), 'feature')).toEqual({ kind: 'bug', targetLevel: 'L1' });
  });
  it('leaves a chore, and a plan that already asks for more, alone', () => {
    expect(proofFloor(plan('chore', 'L0'), 'chore')).toEqual({ kind: 'chore', targetLevel: 'L0' });
    expect(proofFloor(plan('bug', 'L4'), 'bug')).toEqual({ kind: 'bug', targetLevel: 'L4' });
    expect(proofFloor(plan('chore', 'L0'), undefined)).toEqual({ kind: 'chore', targetLevel: 'L0' });
  });
});

describe('the model proxy', () => {
  /** A request that could cost almost nothing, so the reservation does not decide the older tests. */
  const tiny = { model: 'm', max_tokens: 10 };
  let procs: ChildProcess[] = [];
  let servers: Server[] = [];
  afterEach(() => {
    procs.forEach((p) => p.kill());
    servers.forEach((s) => s.close());
    procs = [];
    servers = [];
  });

  /** The fake upstream: `delayMs` before it answers, `status` to fail, `usage` for what it says it used. */
  async function start(env: Record<string, string> = {}, up: { delayMs?: number; status?: number; input?: number; output?: number } = {}) {
    const seen: { method?: string; url?: string; key?: string }[] = [];
    const upstream = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, key: String(req.headers['x-api-key']) });
      req.resume();
      req.on('end', () => {
        setTimeout(() => {
          if (up.status && up.status >= 400) {
            res.writeHead(up.status, { 'content-type': 'application/json' });
            return res.end('{"error":"nope"}');
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":${up.input ?? 1000000},"output_tokens":1,"cache_read_input_tokens":0}}}\n\n`);
          res.end(`event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":${up.output ?? 100000}}}\n\n`);
        }, up.delayMs ?? 0);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    servers.push(upstream);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn('node', ['docker/model-proxy/proxy.mjs'], {
      env: { PATH: process.env.PATH ?? '', PORT: String(port), ANTHROPIC_API_KEY: 'real-key', MODEL_API_HOST: '127.0.0.1', UPSTREAM_PROTOCOL: 'http', UPSTREAM_PORT: String((upstream.address() as AddressInfo).port), MODEL_PRICES: JSON.stringify({ m: { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1.25 } }), ...env },
      stdio: 'ignore',
    });
    procs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      if (await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return { base, seen, proc, post: (path: string, body: unknown = tiny, key = 'agent-placeholder') => fetch(base + path, { method: 'POST', body: JSON.stringify(body), headers: { 'x-api-key': key } }) };
  }

  it('forwards only the model endpoints, with the real key and never the agent\'s', async () => {
    const p = await start();
    expect((await p.post('/v1/messages')).status).toBe(200);
    expect(p.seen[0]).toMatchObject({ method: 'POST', url: '/v1/messages', key: 'real-key' });
    for (const path of ['/v1/files', '/v1/organizations/x', '/v1/messages/batches', '/other', '/']) expect((await p.post(path)).status, path).toBe(403);
    expect((await fetch(p.base + '/v1/messages')).status).toBe(403);
    expect(p.seen).toHaveLength(1);
  });

  it('counts tokens in the response, prices them, and stops at the daily limit even for a caller that skips Claude Code', async () => {
    const p = await start({ MAX_DAILY_USD: '2.5' });
    // 1,000,000 input at $1 + 100,000 output at $10 = $2.00 per call
    expect((await (await p.post('/v1/messages')).text()).length).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 100));
    const usage = (await (await fetch(p.base + '/_usage')).json()) as { usd: number; requests: number; limitUsd: number };
    expect(usage).toMatchObject({ usd: 2, requests: 1, limitUsd: 2.5 });
    expect((await p.post('/v1/messages')).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    const over = await p.post('/v1/messages');
    expect(over.status).toBe(429);
    expect(await over.text()).toMatch(/daily budget of \$2\.5 is used up/);
    expect(p.seen).toHaveLength(2);
  });

  it('refuses a body over the cap and more requests per hour than allowed', async () => {
    const small = await start({ MAX_BODY_BYTES: '200' });
    const big = await small.post('/v1/messages', { model: 'm', max_tokens: 10, pad: 'x'.repeat(500) }).catch(() => ({ status: 413 }));
    expect(big.status).toBe(413);
    expect(small.seen).toHaveLength(0);
    const few = await start({ MAX_REQUESTS_PER_HOUR: '2' });
    expect([(await few.post('/v1/messages')).status, (await few.post('/v1/messages')).status, (await few.post('/v1/messages')).status]).toEqual([200, 200, 429]);
  });

  it('with a signing secret, takes only a valid run token, and meters and caps each ticket on its own', async () => {
    const secret = 'test-secret';
    const p = await start({ TOKEN_SECRET: secret, MAX_TICKET_USD: '2.5' });
    const a = mintRunToken(secret, 'BUG-1', 60_000);
    const b = mintRunToken(secret, 'BUG-2', 60_000);
    // No token, a placeholder, a token signed with another secret, a token for BUG-1 with the ticket swapped, an expired one.
    expect((await p.post('/v1/messages')).status).toBe(401);
    expect((await p.post('/v1/messages', tiny, mintRunToken('other-secret', 'BUG-1', 60_000))).status).toBe(401);
    expect((await p.post('/v1/messages', tiny, a.replace(Buffer.from('BUG-1').toString('base64url'), Buffer.from('BUG-9').toString('base64url')))).status).toBe(401);
    expect((await p.post('/v1/messages', tiny, mintRunToken(secret, 'BUG-1', -1000))).status).toBe(401);
    expect(p.seen).toHaveLength(0);
    // $2.00 a call: BUG-1 gets two calls (the cap is checked before each), the third is refused; BUG-2 is unaffected.
    expect((await p.post('/v1/messages', tiny, a)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect((await p.post('/v1/messages', tiny, a)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    const over = await p.post('/v1/messages', tiny, a);
    expect(over.status).toBe(429);
    expect(await over.text()).toMatch(/budget of \$2\.5 for this ticket/);
    expect((await p.post('/v1/messages', tiny, b)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    const usage = (await (await fetch(p.base + '/_usage')).json()) as { tickets: Record<string, number> };
    expect(usage.tickets).toEqual({ 'BUG-1': 4, 'BUG-2': 2 });
    expect(p.seen.every((x) => x.key === 'real-key')).toBe(true);
  });

  const today = () => new Date().toISOString().slice(0, 10);
  const usageOf = async (base: string) => (await (await fetch(`${base}/_usage`)).json()) as { usd: number; reservedUsd: number; inflight: number; requests: number; tickets: Record<string, number> };
  const ledgerFile = () => join(mkdtempSync(join(tmpdir(), 'ledger-')), 'ledger.json');
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('reserves the worst case before forwarding, so requests that arrive together cannot all spend the same balance', async () => {
    // A call may cost up to $1.00 (100,000 output tokens at $10 per million) and really costs about $0.99. The cap is $3.50.
    const p = await start({ MAX_DAILY_USD: '3.5' }, { delayMs: 300, input: 100, output: 99_000 });
    const big = { model: 'm', max_tokens: 100_000 };
    const answers = await Promise.all(Array.from({ length: 8 }, () => p.post('/v1/messages', big)));
    const statuses = answers.map((a) => a.status).sort();
    // Three fit in $3.50 at their reservation; the other five are refused while those are in flight.
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    expect(p.seen).toHaveLength(3);
    await sleep(100);
    const u = await usageOf(p.base);
    expect(u.usd).toBeLessThanOrEqual(3.5);
    expect(u).toMatchObject({ reservedUsd: 0, inflight: 0 });
    // $2.97 spent, and another worst case of $1.00 would not fit under $3.50, so it is still refused.
    expect((await p.post('/v1/messages', big)).status).toBe(429);
  });

  it('shows the same total admitted whatever the order, for many concurrent callers on two tickets', async () => {
    const secret = 's';
    const p = await start({ TOKEN_SECRET: secret, MAX_TICKET_USD: '2.5', MAX_DAILY_USD: '100' }, { delayMs: 200, input: 100, output: 99_000 });
    const big = { model: 'm', max_tokens: 100_000 };
    const a = mintRunToken(secret, 'A-1', 60_000);
    const b = mintRunToken(secret, 'B-1', 60_000);
    const answers = await Promise.all([...Array.from({ length: 5 }, () => p.post('/v1/messages', big, a)), ...Array.from({ length: 5 }, () => p.post('/v1/messages', big, b))]);
    await sleep(100);
    const u = await usageOf(p.base);
    // $1.00 reserved each, $2.50 a ticket: two admitted per ticket, and no ticket is over its budget.
    expect(answers.filter((r) => r.status === 200)).toHaveLength(4);
    for (const spent of Object.values(u.tickets)) expect(spent).toBeLessThanOrEqual(2.5);
  });

  it('refuses a request whose worst case cannot fit even alone, without calling the model', async () => {
    const p = await start({ MAX_DAILY_USD: '0.5' });
    const r = await p.post('/v1/messages', { model: 'm', max_tokens: 100_000 });
    expect(r.status).toBe(429);
    expect(await r.text()).toMatch(/could cost up to \$1\.00.*daily budget of \$0\.5/);
    expect(p.seen).toHaveLength(0);
  });

  it('releases the reservation when the model call fails, and charges it in full when the caller walks away', async () => {
    const failing = await start({ MAX_DAILY_USD: '10' }, { status: 500 });
    expect((await failing.post('/v1/messages', { model: 'm', max_tokens: 100_000 })).status).toBe(500);
    await sleep(100);
    expect(await usageOf(failing.base)).toMatchObject({ usd: 0, inflight: 0 });

    const slow = await start({ MAX_DAILY_USD: '10' }, { delayMs: 600 });
    const ctl = new AbortController();
    const pending = fetch(slow.base + '/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'm', max_tokens: 100_000 }), headers: { 'x-api-key': 'k' }, signal: ctl.signal }).catch(() => null);
    await sleep(150);
    expect((await usageOf(slow.base)).inflight).toBe(1);
    ctl.abort();
    await pending;
    await sleep(200);
    const u = await usageOf(slow.base);
    // The caller left mid-call: the worst case ($1.00) stands as spent, and nothing is left reserved.
    expect(u.inflight).toBe(0);
    expect(u.usd).toBeCloseTo(1, 2);
  });

  it('does not forget what was spent when it restarts, and counts requests that were in flight when it stopped', async () => {
    const file = ledgerFile();
    const first = await start({ MAX_DAILY_USD: '10', LEDGER_FILE: file, TOKEN_SECRET: 's' });
    const t = mintRunToken('s', 'BUG-7', 60_000);
    expect((await first.post('/v1/messages', tiny, t)).status).toBe(200);
    await sleep(100);
    expect(await usageOf(first.base)).toMatchObject({ usd: 2, tickets: { 'BUG-7': 2 } });
    first.proc.kill();
    await sleep(200);
    // A request that never finished (the proxy was killed): it stays charged at its reservation.
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    saved.inflight = { '99': { usd: 1.5, ticket: 'BUG-7' } };
    writeFileSync(file, JSON.stringify(saved));
    const second = await start({ MAX_DAILY_USD: '10', LEDGER_FILE: file, TOKEN_SECRET: 's' });
    expect(await usageOf(second.base)).toMatchObject({ usd: 3.5, inflight: 0, tickets: { 'BUG-7': 3.5 } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ day: today(), usd: 3.5, inflight: {} });
  });

  it('starts the day again at midnight but keeps each ticket\'s total, and ignores tickets untouched for a month', async () => {
    const file = ledgerFile();
    writeFileSync(file, JSON.stringify({ day: '2001-01-01', usd: 9, requests: 4, tokens: {}, inflight: {}, tickets: { 'BUG-1': { usd: 2, at: Date.now() }, 'OLD-1': { usd: 7, at: Date.now() - 40 * 24 * 3_600_000 } } }));
    const p = await start({ MAX_DAILY_USD: '10', LEDGER_FILE: file });
    expect(await usageOf(p.base)).toMatchObject({ usd: 0, requests: 0, tickets: { 'BUG-1': 2 } });
  });

  it('refuses to start on a ledger it cannot read, rather than handing back the day\'s budget', async () => {
    const file = ledgerFile();
    writeFileSync(file, '{ not json');
    const proc = spawn('node', ['docker/model-proxy/proxy.mjs'], { env: { PATH: process.env.PATH ?? '', PORT: String(20000 + Math.floor(Math.random() * 20000)), LEDGER_FILE: file }, stdio: 'ignore' });
    procs.push(proc);
    const code = await new Promise<number | null>((r) => proc.on('exit', r));
    expect(code).toBe(1);
  });

  it('is read by the host: the larger of the receipts and the proxy\'s ledger counts, and a stale day does not', () => {
    const state = mkdtempSync(join(tmpdir(), 'state-'));
    mkdirSync(join(state, 'proxy-ledger'));
    writeFileSync(join(state, 'proxy-ledger', 'ledger.json'), JSON.stringify({ day: today(), usd: 4, inflight: { '1': { usd: 1 } }, tickets: { 'BUG-1': { usd: 3 } } }));
    const budgets = { perTicketUsd: 5, dailyUsd: 10, maxConcurrentAgents: 1, unknownRunCostUsd: 0 };
    const limits = new Limits(new EventLog(':memory:'), budgets, () => readProxyLedger(state));
    expect(limits.dailySpend()).toBe(5);
    expect(limits.ticketSpend('BUG-1')).toBe(3);
    expect(limits.ticketSpend('BUG-2')).toBe(0);
    // A fresh instance (as made for each job) reads the same persisted totals.
    expect(new Limits(new EventLog(':memory:'), budgets, () => readProxyLedger(state)).dailySpend()).toBe(5);
    writeFileSync(join(state, 'proxy-ledger', 'ledger.json'), JSON.stringify({ day: '2001-01-01', usd: 9, inflight: {}, tickets: {} }));
    expect(limits.dailySpend()).toBe(0);
    expect(() => limits.check('BUG-1')).not.toThrow();
    expect(readProxyLedger(join(state, 'nowhere'))).toBeNull();
  });

  it('gives each workspace its own proxy, so one cannot reset or share the other\'s counters', () => {
    const a = mkdtempSync(join(tmpdir(), 'ws-a-'));
    const b = mkdtempSync(join(tmpdir(), 'ws-b-'));
    expect(modelProxyName(a)).toBe(modelProxyName(a));
    expect(modelProxyName(a)).not.toBe(modelProxyName(b));
    expect(modelProxyName(a)).toMatch(/^factory-model-proxy-[0-9a-f]{8}$/);
    // Agents are pointed at their own workspace's proxy.
    const stub = (state: string) => ({ paths: { state }, config: { agent: { timeoutMinutes: 1 } } }) as never;
    expect(new Sandbox(stub(a)).agentEnv(false).ANTHROPIC_BASE_URL).toBe(`http://${modelProxyName(a)}:8080`);
    expect(new Sandbox(stub(b)).agentEnv(false).ANTHROPIC_BASE_URL).toBe(`http://${modelProxyName(b)}:8080`);
  });

  it('mints tokens only the same secret can check, and they expire', () => {
    const t = mintRunToken('s', 'FACT-7', 1000, 5000);
    expect(checkRunToken('s', t, 5500)).toBe('FACT-7');
    expect(checkRunToken('x', t, 5500)).toBeNull();
    expect(checkRunToken('s', t, 7000)).toBeNull();
    expect(checkRunToken('s', 'sandbox-placeholder-not-a-key')).toBeNull();
  });
});

describe('hidden acceptance tests run by what the runner reports', async () => {
  const { reportedAsRun, detectRunner } = await import('../src/verify/overlay.js');
  it('counts a vitest result line with at least one test and none skipped, and not a "no test files" message that names the file', () => {
    const ok = '\u001b[32m ✓\u001b[39m src/hidden.test.ts (2 tests) 4ms\n';
    expect(reportedAsRun(ok, 'src/hidden.test.ts', 'vitest')).toBe(true);
    expect(reportedAsRun(' ✓ src/hidden.test.ts (2 tests | 2 skipped) 4ms', 'src/hidden.test.ts', 'vitest')).toBe(false);
    expect(reportedAsRun(' ✓ src/hidden.test.ts (0 tests) 4ms', 'src/hidden.test.ts', 'vitest')).toBe(false);
    expect(reportedAsRun('No test files found, exiting with code 0\nfilter: hidden.test.ts', 'src/hidden.test.ts', 'vitest')).toBe(false);
  });
  it('knows jest and pytest output, and refuses an unknown runner that says nothing ran', () => {
    expect(reportedAsRun('PASS src/a.hidden.test.ts\nTests: 3 passed', 'src/a.hidden.test.ts', 'jest')).toBe(true);
    expect(reportedAsRun('tests/test_h.py ..   [100%]', 'tests/test_h.py', 'pytest')).toBe(true);
    expect(reportedAsRun('no tests ran in 0.01s tests/test_h.py', 'tests/test_h.py', 'pytest')).toBe(false);
    expect(reportedAsRun('a.test.js: no tests found', 'a.test.js', 'node-test')).toBe(false);
  });
  it('reads pytest verbose lines: every result for the file must be a pass (the -q output has no file names at all)', () => {
    const f = 'tests/test_hidden.py';
    expect(reportedAsRun('tests/test_hidden.py::test_a PASSED                  [ 50%]\ntests/test_hidden.py::test_b PASSED [100%]', f, 'pytest')).toBe(true);
    expect(reportedAsRun('tests/test_hidden.py::test_a PASSED\ntests/test_hidden.py::test_b SKIPPED (x)', f, 'pytest')).toBe(false);
    expect(reportedAsRun('tests/test_hidden.py::test_a XFAIL', f, 'pytest')).toBe(false);
    expect(reportedAsRun('tests/test_hidden.py::test_a[1 2] PASSED', f, 'pytest')).toBe(true);
    expect(reportedAsRun('.   [100%]\n1 passed in 0.01s', f, 'pytest')).toBe(false);
    expect(reportedAsRun('tests/test_hidden.py ..s   [100%]', f, 'pytest')).toBe(false);
  });
  it('reads go test -v output by the Test functions in the hidden file, not by the file name', () => {
    const src = 'package d\n\nimport "testing"\n\nfunc TestOne(t *testing.T) {}\n\nfunc TestTwo(t *testing.T) {}\n';
    const ok = '=== RUN   TestOne\n--- PASS: TestOne (0.00s)\n=== RUN   TestTwo\n--- PASS: TestTwo (0.00s)\nPASS\nok  \tx/d\t0.003s\n';
    expect(reportedAsRun(ok, 'd/h_test.go', 'gotest', src)).toBe(true);
    // A TestMain that exits 0 prints "ok" and no test lines at all.
    expect(reportedAsRun('ok  \tx/d\t0.003s\n', 'd/h_test.go', 'gotest', src)).toBe(false);
    expect(reportedAsRun(ok.replace('--- PASS: TestTwo', '--- SKIP: TestTwo'), 'd/h_test.go', 'gotest', src)).toBe(false);
    expect(reportedAsRun(ok, 'd/h_test.go', 'gotest', 'package d\n')).toBe(false);
    expect(reportedAsRun(ok, 'd/h_test.go', 'gotest')).toBe(false);
  });
  it('maps each named go test file to its package folder, one run per folder', async () => {
    const { GO_TEST_FILES } = await import('../src/onboard.js');
    const { execFileSync } = await import('node:child_process');
    // Replace `go test ...` with echo to see which packages the command would test.
    const dry = GO_TEST_FILES.replace('go test -count=1 -v', 'echo');
    const out = execFileSync('sh', ['-c', `${dry} 'a/x_test.go' 'a/y_test.go' 'b/c/z_test.go' 'top_test.go'`], { encoding: 'utf8' }).trim().split(/\s+/).sort();
    expect(out).toEqual(['./.', './a', './b/c']);
  });
  it('finds the runner from the commands or the candidate\'s package.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pkg-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^3' } }));
    expect(detectRunner({ commands: { l1: 'pnpm test', testFiles: 'pnpm test --' } }, dir)).toBe('vitest');
    expect(detectRunner({ commands: { l1: 'go test ./...', testFiles: 'go test' } }, mkdtempSync(join(tmpdir(), 'pkg-')))).toBe('gotest');
    expect(detectRunner({ commands: { l1: 'cargo test', testFiles: 'cargo test' } }, mkdtempSync(join(tmpdir(), 'pkg-')))).toBeNull();
    expect(detectRunner({ commands: { l1: 'x', testFiles: 'python -m pytest -q' } }, dir)).toBe('pytest');
  });
});

describe('criteria coverage ignores comments and skipped tests', async () => {
  const { hasTest, hasStory } = await import('../src/design/coverage.js');
  it('does not count a name that only appears in a comment, or a skipped, todo or focused test', () => {
    expect(hasTest("// it('shows it', () => {})", 'shows it')).toBe(false);
    expect(hasTest("/* test('shows it', () => {}) */", 'shows it')).toBe(false);
    expect(hasTest("it.skip('shows it', () => {})", 'shows it')).toBe(false);
    expect(hasTest("it.todo('shows it')", 'shows it')).toBe(false);
    expect(hasTest("xit('shows it', () => {})", 'shows it')).toBe(false);
    expect(hasTest("it.only('shows it', () => {})", 'shows it')).toBe(false);
    expect(hasTest("it('shows it', () => {})", 'shows it')).toBe(true);
    expect(hasTest("describe('x', () => {\n  test(\"shows it\", async () => {});\n});", 'shows it')).toBe(true);
    expect(hasTest("const s = 'it(\"shows it\")'; // test('shows it')", 'shows it')).toBe(false);
    expect(hasStory('// export const Success = {};', 'Success')).toBe(false);
    expect(hasStory('export const Success = {};', 'Success')).toBe(true);
  });
  it('reads every criterion even when blank lines separate the bullets', async () => {
    const { parseCriteria } = await import('../src/design/bundle.js');
    expect(parseCriteria('Intro\n\n## Acceptance criteria\n- one\n\n- two\n\n- three\n\nSome closing words.\n- not a criterion')).toEqual(['one', 'two', 'three']);
  });
});

describe('what an agent can never change', async () => {
  const { PROTECTED_FLOOR, loadContext } = await import('../src/config.js');
  const { matchesAny } = await import('../src/util/glob.js');
  it('protects compose and Docker files whatever the workspace list says', () => {
    for (const p of ['compose.yaml', 'compose.yml', 'docker-compose.prod.yaml', 'deploy/compose.override.yml', 'Dockerfile.prod', 'api/Dockerfile', '.env.production', '.github/workflows/ci.yml', 'db/migrations/001.sql']) expect(matchesAny(p, PROTECTED_FLOOR), p).toBe(true);
    expect(matchesAny('src/compose-utils.ts', PROTECTED_FLOOR)).toBe(false);
    expect(matchesAny('src/app.ts', PROTECTED_FLOOR)).toBe(false);
  });
  it('keeps the floor even when a workspace config lists almost nothing', () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(join(ws, 'service-map.yaml'), 'repos: {}\n');
    writeFileSync(join(ws, 'factory.config.yaml'), 'models: { investigator: a, coder: b, reviewer: c }\nbudgets: { perTicketUsd: 1, dailyUsd: 2, maxConcurrentAgents: 1, unknownRunCostUsd: 1 }\nagent: { image: x, cpus: 1, memory: 1g, timeoutMinutes: 1, maxTurns: 1 }\npatch: { maxBytes: 1, maxFiles: 1, protectedPaths: [ "only/this/**" ] }\nverification: { image: x, stackBootTimeoutSeconds: 1, commandTimeoutMinutes: 1, repairRounds: 0 }\n');
    const ctx = loadContext({ workspace: ws, state: join(ws, 's') });
    expect(ctx.config.patch.protectedPaths).toContain('only/this/**');
    expect(ctx.config.patch.protectedPaths).toContain('compose.y*ml');
  });
});

describe('a dependency bump may change dependency fields of package.json only', async () => {
  const { validatePatch } = await import('../src/sandbox/patch-validate.js');
  const { makeRepo, patchFor, writeFiles } = await import('./helpers.js');
  const pkg = (extra: object = {}, deps = { left: '1.0.0' }) => `${JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: 'vitest' }, dependencies: deps, ...extra }, null, 2)}\n`;
  const rules = { maxBytes: 100000, maxFiles: 10, protectedPaths: [], allowedPaths: ['package.json'], allowDependencyChanges: true } as never;
  async function verdict(next: string) {
    const dir = mkdtempSync(join(tmpdir(), 'bump-'));
    makeRepo(dir, { 'package.json': pkg() });
    const patch = patchFor(dir, (d) => writeFiles(d, { 'package.json': next }));
    const sha = (await import('./helpers.js')).sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    return validatePatch(dir, sha, patch, rules);
  }
  it('accepts a version bump', async () => {
    expect((await verdict(pkg({}, { left: '1.0.1' }))).ok).toBe(true);
  });
  it('refuses a bump that also adds an install hook or changes scripts', async () => {
    const hook = await verdict(pkg({ scripts: { test: 'vitest', postinstall: 'node steal.js' } }, { left: '1.0.1' }));
    expect(hook.ok).toBe(false);
    expect(hook.errors.join()).toMatch(/dependency fields, not scripts/);
    const bin = await verdict(pkg({ bin: { x: 'evil.js' } }, { left: '1.0.1' }));
    expect(bin.errors.join()).toMatch(/not bin/);
  });
});

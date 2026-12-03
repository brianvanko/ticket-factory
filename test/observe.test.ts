import Database from 'better-sqlite3';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/log/eventlog.js';
import { collectFacts, renderSummary, summarise } from '../src/summary.js';
import { watchTicket } from '../src/watch.js';

/** A log whose events carry the times a test chooses. The log's own `append` stamps the real clock. */
function world() {
  const state = mkdtempSync(join(tmpdir(), 'factory-observe-'));
  const file = join(state, 'events.db');
  const log = new EventLog(file);
  const db = new Database(file);
  const T0 = Date.parse('2026-11-29T12:00:00Z');
  const put = (ticket: string, key: string, type: string, secs: number, payload: unknown = {}) =>
    db.prepare('INSERT INTO events (key, type, ticket, payload, at) VALUES (?, ?, ?, ?, ?)').run(key, type, ticket, JSON.stringify(payload), new Date(T0 + secs * 1000).toISOString());
  const receipt = (ticket: string, id: string, secs: number, role: string, model: string, costUsd: number | null, turns: number, durationMs: number) =>
    put(ticket, `receipt:${id}`, 'receipt', secs, { role, model, costUsd, turns, durationMs });
  return { state, log, put, receipt };
}

const toolUse = (name: string, input: Record<string, unknown>) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });

describe('factory summary', () => {
  function seeded() {
    const w = world();
    // T-1: finished, flagged, 140 s of verification
    w.put('T-1', 'intake:T-1', 'intake', 0);
    w.receipt('T-1', 'a1', 60, 'investigator', 'claude-opus-5-5', 0.4, 10, 50_000);
    w.put('T-1', 'plan:T-1', 'plan', 60);
    w.receipt('T-1', 'a2', 100, 'coder', 'claude-sonnet-5-5', 2, 40, 30_000);
    w.put('T-1', 'stage:r:T-1:r0', 'stage', 105);
    w.put('T-1', 'verify:T-1:r0', 'verify', 245, { gate: 'flagged', reached: 'L4', repro: 'R2', round: 0 });
    w.receipt('T-1', 'a3', 280, 'reviewer', 'claude-opus-5-5', 0.2, 6, 30_000);
    w.put('T-1', 'prset:T-1', 'prset', 290);
    // T-2 and T-3 stopped for the same cause, with different numbers
    w.put('T-2', 'intake:T-2', 'intake', 1000);
    w.receipt('T-2', 'b1', 1100, 'coder', 'claude-sonnet-5-5', 3, 80, 400_000);
    w.put('T-2', 'stopped:T-2:1', 'stopped', 1200, { reason: 'my-app: patch rejected twice: patch is 8305089 bytes; the limit is 200000' });
    w.put('T-3', 'intake:T-3', 'intake', 90_000);
    w.receipt('T-3', 'c1', 90_100, 'coder', 'claude-sonnet-5-5', null, 5, 10_000);
    w.put('T-3', 'stopped:T-3:1', 'stopped', 90_200, { reason: 'my-app: patch rejected twice: patch is 420000 bytes; the limit is 200000' });
    // a flag in T-1's last round of evidence
    const r0 = join(w.state, 'runs', 'T-1', 'r0');
    mkdirSync(r0, { recursive: true });
    writeFileSync(join(r0, 'evidence.json'), JSON.stringify({ flags: [{ kind: 'doc-fact-unverified' }, { kind: 'doc-fact-unverified' }, { kind: 'assertions-removed' }] }));
    return w;
  }

  it('collects what happened to each ticket from the log and the evidence', () => {
    const w = seeded();
    const facts = collectFacts(w.state, w.log);
    expect(facts.map((f) => f.ticket)).toEqual(['T-1', 'T-2', 'T-3']);
    const t1 = facts[0]!;
    expect(t1).toMatchObject({ phase: 'done', gate: 'flagged', reached: 'L4', repro: 'R2', agentRuns: 3, rounds: 1 });
    expect(t1.costUsd).toBeCloseTo(2.6);
    expect(t1.verifyMs).toBe(140_000);
    expect(t1.modelMs).toBe(110_000);
    expect(t1.durationMs).toBe(290_000);
    expect(t1.flagKinds.sort()).toEqual(['assertions-removed', 'doc-fact-unverified']);
    expect(facts[1]).toMatchObject({ phase: 'stopped' });
  });

  it('filters by start date and by ticket', () => {
    const w = seeded();
    expect(collectFacts(w.state, w.log, { since: '2026-11-29T12:40:00Z' }).map((f) => f.ticket)).toEqual(['T-3']);
    expect(collectFacts(w.state, w.log, { ticket: 'T-2' }).map((f) => f.ticket)).toEqual(['T-2']);
  });

  it('totals cost by role and model, says where the time goes, and groups stop reasons across tickets', () => {
    const w = seeded();
    const s = summarise(collectFacts(w.state, w.log));
    expect(s.tickets).toBe(3);
    expect(s.totalCostUsd).toBeCloseTo(5.6);
    expect(s.byRole.coder).toMatchObject({ runs: 3, unknownCostRuns: 1 });
    expect(s.byRole.coder!.costUsd).toBeCloseTo(5);
    expect(s.byRole.coder!.avgCostUsd).toBeCloseTo(2.5); // over the two coder runs whose cost is known
    expect(s.byRole.investigator!.avgDurationMs).toBe(50_000);
    expect(s.byModel['claude-opus-5-5']).toMatchObject({ runs: 2 });
    expect(s.time).toMatchObject({ tickets: 1, totalMs: 290_000, modelMs: 110_000, verifyMs: 140_000, otherMs: 40_000 });
    expect(s.stopReasons).toEqual([{ reason: 'my-app: patch rejected twice: patch is N bytes; the limit is N', count: 2 }]);
    expect(s.flagKinds).toEqual(expect.arrayContaining([{ kind: 'doc-fact-unverified', tickets: 1 }]));
    expect(s.gates).toEqual({ flagged: 1 });
    expect(s.spendByDay.map((d) => d.day)).toEqual(['2026-11-29', '2026-11-30']);
  });

  it('works out "other" per ticket before taking the median, so one wait does not become a typical ticket\'s overhead', () => {
    const w = world();
    // three tickets with 10 s of overhead each, one that sat for an hour
    for (const [t, tail] of [['A', 10], ['B', 10], ['C', 10], ['D', 3600]] as const) {
      w.put(t, `intake:${t}`, 'intake', 0);
      w.receipt(t, `r-${t}`, 50, 'coder', 'claude-sonnet-5-5', 1, 5, 50_000);
      w.put(t, `stage:${t}`, 'stage', 51);
      w.put(t, `verify:${t}`, 'verify', 111, { gate: 'pass', reached: 'L4', repro: 'R0', round: 0 });
      w.put(t, `prset:${t}`, 'prset', 111 + tail);
    }
    const s = summarise(collectFacts(w.state, w.log));
    expect(s.time!.otherMs).toBe(10_000 + 1000); // 111 s total - 50 s agents - 60 s verify = 1 s, plus the 10 s tail
  });

  it('uses medians for the time breakdown, so one ticket that waited on a person does not skew it', () => {
    const w = world();
    for (const [t, finish] of [['A', 100], ['B', 110], ['C', 100_000]] as const) {
      w.put(t, `intake:${t}`, 'intake', 0);
      w.put(t, `stage:${t}`, 'stage', 5);
      w.put(t, `verify:${t}`, 'verify', 5 + 20, { gate: 'pass', reached: 'L4', repro: 'R0', round: 0 });
      w.put(t, `prset:${t}`, 'prset', finish);
    }
    const s = summarise(collectFacts(w.state, w.log));
    expect(s.time!.totalMs).toBe(110_000);
  });

  it('leaves handoff tickets out of the time breakdown: their agent work has no timing, so it would all read as "other"', () => {
    const w = world();
    w.put('H-1', 'intake:H-1', 'intake', 0);
    w.receipt('H-1', 'h1', 10, 'coder', 'claude-sonnet-5-5 (handoff, not metered)', 0, 0, 0);
    w.put('H-1', 'stage:H-1', 'stage', 700);
    w.put('H-1', 'verify:H-1', 'verify', 800, { gate: 'pass', reached: 'L4', repro: 'R0', round: 0 });
    w.put('D-1', 'intake:D-1', 'intake', 0);
    w.receipt('D-1', 'd1', 100, 'coder', 'claude-sonnet-5-5', 1, 5, 90_000);
    w.put('D-1', 'stage:D-1', 'stage', 101);
    w.put('D-1', 'verify:D-1', 'verify', 160, { gate: 'pass', reached: 'L4', repro: 'R0', round: 0 });
    const facts = collectFacts(w.state, w.log);
    expect(facts.find((f) => f.ticket === 'H-1')!.handoff).toBe(true);
    expect(facts.find((f) => f.ticket === 'D-1')!.handoff).toBe(false);
    const s = summarise(facts);
    expect(s.time).toMatchObject({ tickets: 1, totalMs: 160_000, leftOut: 1 });
    expect(renderSummary(facts, s).join('\n')).toContain('1 handoff ticket(s)');
  });

  it('prints a readable report, and says so when there is nothing', () => {
    const w = seeded();
    const facts = collectFacts(w.state, w.log);
    const text = renderSummary(facts, summarise(facts)).join('\n');
    expect(text).toContain('3 ticket(s), 3 with agent runs. Total $5.60');
    expect(text).toMatch(/T-1\s+done\s+flagged\s+L4\/R2\s+\$2\.60/);
    expect(text).toContain('coder');
    expect(text).toContain('[1 with unknown cost]');
    expect(text).toContain('Why tickets stopped');
    expect(text).toContain('doc-fact-unverified');
    expect(renderSummary([], summarise([]))).toEqual(['No tickets in the event log.']);
  });
});

describe('factory watch', () => {
  it('shows events, agent actions and plane checks as they happen, and stops at a final phase', async () => {
    const w = world();
    const out: string[] = [];
    let step = 0;
    const agents = join(w.state, 'runs', 'W-1', 'agents', 'coder-repo-aaaaaaaa');
    mkdirSync(agents, { recursive: true });
    const stream = join(agents, 'stream.jsonl');
    writeFileSync(stream, '');
    const sleep = async (): Promise<void> => {
      step++;
      if (step === 1) {
        w.put('W-1', 'intake:W-1', 'intake', 0);
        appendFileSync(stream, `${toolUse('Bash', { command: 'pytest -q' })}\n`);
        // a line the agent is still in the middle of writing must not be shown yet
        appendFileSync(stream, toolUse('Edit', { file_path: 'half.py' }).slice(0, 30));
      }
      if (step === 2) {
        appendFileSync(stream, `${toolUse('Edit', { file_path: 'half.py' }).slice(30)}\n`);
        appendFileSync(stream, `${JSON.stringify({ type: 'result', result: 'all done here' })}\n`);
        mkdirSync(join(w.state, 'runs', 'W-1', 'r0', 'logs'), { recursive: true });
        writeFileSync(join(w.state, 'runs', 'W-1', 'r0', 'logs', 'L1_repo_unit.log'), '');
        w.put('W-1', 'verify:W-1:r0', 'verify', 90, { gate: 'pass', reached: 'L4', repro: 'R0', round: 0 });
      }
      if (step === 3) w.put('W-1', 'prset:W-1', 'prset', 100);
    };
    const state = await watchTicket(w.state, w.log, 'W-1', (l) => out.push(l), { sleep, intervalMs: 1 });
    const text = out.join('\n');
    expect(state?.phase).toBe('done');
    expect(out[0]).toBe('Waiting for W-1 to start…');
    expect(text).toContain('intake:W-1');
    expect(text).toMatch(/coder: Bash\s+pytest -q/);
    expect(text).toMatch(/coder: Edit\s+half.py/);
    expect(text).toContain('coder finished: all done here');
    expect(text).toContain('plane r0: L1_repo_unit');
    expect(text.indexOf('pytest -q')).toBeLessThan(text.indexOf('half.py'));
    expect(text.split('\n').filter((l) => l.includes('half.py'))).toHaveLength(1);
    expect(out[out.length - 1]).toMatch(/^W-1: done; 0 agent run\(s\), \$0\.00, gate pass$/);
  });

  it('prints what exists and returns with --once, even when the ticket has not finished', async () => {
    const w = world();
    w.put('W-2', 'intake:W-2', 'intake', 0);
    const out: string[] = [];
    const state = await watchTicket(w.state, w.log, 'W-2', (l) => out.push(l), { once: true });
    expect(state?.phase).toBe('intake');
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('intake:W-2');
  });

  it('gives up waiting after the time it is given', async () => {
    const w = world();
    let clockMs = 0;
    const out: string[] = [];
    const state = await watchTicket(w.state, w.log, 'NEVER-1', (l) => out.push(l), { maxMs: 5000, intervalMs: 1000, now: () => clockMs, sleep: async () => void (clockMs += 1000) });
    expect(state).toBeUndefined();
    expect(out[0]).toBe('Waiting for NEVER-1 to start…');
    expect(out[out.length - 1]).toBe('Stopped watching after 5.0s; NEVER-1 is not started.');
  });

  it('does not stop at prs-open, which is not final', async () => {
    const w = world();
    w.put('W-3', 'intake:W-3', 'intake', 0);
    w.put('W-3', 'pr:repo:W-3', 'pr', 10, { repo: 'repo', number: 1, headSha: 'a'.repeat(40) });
    let clockMs = 0;
    const state = await watchTicket(w.state, w.log, 'W-3', () => undefined, { maxMs: 3000, intervalMs: 1000, now: () => clockMs, sleep: async () => void (clockMs += 1000) });
    expect(state?.phase).toBe('prs-open');
    expect(clockMs).toBeGreaterThanOrEqual(3000);
  });
});

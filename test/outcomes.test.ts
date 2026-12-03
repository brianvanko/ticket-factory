import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/log/eventlog.js';
import { rebuild } from '../src/log/state.js';
import { combineScores, openedPrs, outcomeHistory, recordOutcomes, renderScore, scoreOf, ticketOutcome } from '../src/outcomes.js';
import type { PrOutcomeState } from '../src/prset/codehost.js';
import { Service } from '../src/service/service.js';
import { collectFacts } from '../src/summary.js';
import { runTicket } from '../src/orchestrator.js';
import { makeWorld, sh } from './helpers.js';

const SHA = (c: string): string => c.repeat(40);

/** Logs a ticket that opened the given PRs, the way the orchestrator does. */
function opened(log: EventLog, ticket: string, prs: { repo: string; number: number; headSha: string }[]): void {
  log.append({ key: `intake:${ticket}`, type: 'intake', ticket, payload: {} });
  for (const p of prs) log.append({ key: `pr:${p.repo}:${ticket}`, type: 'pr', ticket, payload: { ...p, round: 0, branch: `factory/${ticket}` } });
}

/** A host that answers from a table and counts how often it was asked. */
function fakeHost(table: Record<string, PrOutcomeState | Error>) {
  const asked: string[] = [];
  return {
    asked,
    table,
    host: {
      async prState(repo: string, number: number): Promise<PrOutcomeState> {
        const k = `${repo}#${number}`;
        asked.push(k);
        const v = table[k];
        if (v instanceof Error) throw v;
        return v ?? { state: 'open' };
      },
    },
  };
}

describe('how the owner\'s review of each PR ended', () => {
  it('says merged when the head is the one the factory opened, and merged after edits when it is not', async () => {
    const log = new EventLog(':memory:');
    opened(log, 'T-1', [{ repo: 'api', number: 1, headSha: SHA('a') }]);
    opened(log, 'T-2', [{ repo: 'api', number: 2, headSha: SHA('b') }]);
    const { host } = fakeHost({ 'api#1': { state: 'merged', headSha: SHA('a') }, 'api#2': { state: 'merged', headSha: SHA('9') } });
    const r = await recordOutcomes(log, host);
    expect(r).toMatchObject({ checked: 2, recorded: 2, problems: [] });
    const h = outcomeHistory(log);
    expect(h.get('T-1:api:1')!.map((x) => x.state)).toEqual(['merged']);
    expect(h.get('T-2:api:2')!.map((x) => x.state)).toEqual(['merged-edited']);
    expect(h.get('T-2:api:2')![0]).toMatchObject({ openedSha: SHA('b'), headSha: SHA('9') });
  });

  it('follows a republished PR: the head the factory last recorded is what "unchanged" means', async () => {
    const log = new EventLog(':memory:');
    opened(log, 'T-1', [{ repo: 'api', number: 1, headSha: SHA('a') }]);
    log.append({ key: 'republish:T-1:1', type: 'republish', ticket: 'T-1', payload: { round: 0, gate: 'pass', reached: 'L4', repro: 'R1', heads: { api: SHA('c') } } });
    expect(openedPrs(log)).toEqual([{ ticket: 'T-1', repo: 'api', number: 1, openedSha: SHA('c') }]);
    await recordOutcomes(log, fakeHost({ 'api#1': { state: 'merged', headSha: SHA('c') } }).host);
    expect(outcomeHistory(log).get('T-1:api:1')![0]!.state).toBe('merged');
  });

  it('records a change once, appends a new event when the state moves, and never asks again about a merged PR', async () => {
    const log = new EventLog(':memory:');
    opened(log, 'T-1', [{ repo: 'api', number: 1, headSha: SHA('a') }]);
    const f = fakeHost({ 'api#1': { state: 'closed' } });
    expect((await recordOutcomes(log, f.host)).recorded).toBe(1);
    // Asking again with the same answer writes nothing.
    expect((await recordOutcomes(log, f.host)).recorded).toBe(0);
    expect(log.all().filter((e) => e.type === 'pr-outcome')).toHaveLength(1);
    // The owner reopened and merged it: a second event, the first is untouched.
    f.table['api#1'] = { state: 'merged', headSha: SHA('a') };
    expect((await recordOutcomes(log, f.host)).recorded).toBe(1);
    expect(outcomeHistory(log).get('T-1:api:1')!.map((x) => x.state)).toEqual(['closed', 'merged']);
    const asked = f.asked.length;
    const again = await recordOutcomes(log, f.host);
    expect(again).toMatchObject({ checked: 0, skipped: 1, recorded: 0 });
    expect(f.asked.length).toBe(asked);
  });

  it('writes nothing for a PR that is simply still open, and keeps going when one PR cannot be read', async () => {
    const log = new EventLog(':memory:');
    opened(log, 'T-1', [{ repo: 'api', number: 1, headSha: SHA('a') }, { repo: 'web', number: 2, headSha: SHA('b') }]);
    const r = await recordOutcomes(log, fakeHost({ 'api#1': new Error('GitHub answered 502'), 'web#2': { state: 'open' } }).host);
    expect(r).toMatchObject({ checked: 2, recorded: 0 });
    expect(r.problems).toEqual(['api#1: GitHub answered 502']);
    expect(log.all().some((e) => e.type === 'pr-outcome')).toBe(false);
  });

  it('does not change a ticket\'s phase, last event time or duration', async () => {
    const log = new EventLog(':memory:');
    opened(log, 'T-1', [{ repo: 'api', number: 1, headSha: SHA('a') }]);
    const before = rebuild(log).get('T-1')!;
    await recordOutcomes(log, fakeHost({ 'api#1': { state: 'merged', headSha: SHA('a') } }).host);
    const after = rebuild(log).get('T-1')!;
    expect(after.phase).toBe(before.phase);
    expect(after.lastEventAt).toBe(before.lastEventAt);
    expect(after.completedKeys).toEqual(before.completedKeys);
    const facts = collectFacts('/nonexistent', log);
    expect(facts[0]!.endedAt).toBe(before.lastEventAt);
  });
});

describe('the running score', () => {
  it('counts a ticket once, from all its PRs, and gives the merge rate of the decided ones', async () => {
    const log = new EventLog(':memory:');
    opened(log, 'T-1', [{ repo: 'api', number: 1, headSha: SHA('a') }, { repo: 'web', number: 1, headSha: SHA('b') }]); // a set, both merged unchanged
    opened(log, 'T-2', [{ repo: 'api', number: 2, headSha: SHA('c') }]); // merged after edits
    opened(log, 'T-3', [{ repo: 'api', number: 3, headSha: SHA('d') }]); // closed
    opened(log, 'T-4', [{ repo: 'api', number: 4, headSha: SHA('e') }]); // open
    opened(log, 'T-5', [{ repo: 'api', number: 5, headSha: SHA('f') }, { repo: 'web', number: 5, headSha: SHA('f') }]); // one merged, one open: undecided
    await recordOutcomes(
      log,
      fakeHost({
        'api#1': { state: 'merged', headSha: SHA('a') },
        'web#1': { state: 'merged', headSha: SHA('b') },
        'api#2': { state: 'merged', headSha: SHA('0') },
        'api#3': { state: 'closed' },
        'api#5': { state: 'merged', headSha: SHA('f') },
      }).host,
    );
    const s = scoreOf(log);
    expect(s).toMatchObject({ opened: 5, merged: 1, mergedEdited: 1, closed: 1, open: 2, decided: 3 });
    expect(s.mergeRate).toBeCloseTo(2 / 3);
    expect(s.unchangedRate).toBeCloseTo(1 / 3);
    const text = renderScore(s).join('\n');
    expect(text).toContain('5 ticket(s) opened PRs');
    expect(text).toContain('67% merged (33% with no edits)');
    expect(text).toContain('2 still waiting for you');
  });

  it('says so when nothing is decided, and adds workspaces without counting a ticket twice', () => {
    expect(renderScore(scoreOf(new EventLog(':memory:')))).toEqual(['PRs: no PR has been opened yet.']);
    const a = { opened: 3, merged: 2, mergedEdited: 0, closed: 1, open: 0, decided: 3, mergeRate: 2 / 3, unchangedRate: 2 / 3 };
    const b = { opened: 1, merged: 0, mergedEdited: 1, closed: 0, open: 0, decided: 1, mergeRate: 1, unchangedRate: 0 };
    expect(combineScores([a, b])).toMatchObject({ opened: 4, merged: 2, mergedEdited: 1, closed: 1, decided: 4, mergeRate: 3 / 4, unchangedRate: 2 / 4 });
    expect(combineScores([]).mergeRate).toBeNull();
  });

  it('decides a ticket from its PRs: any open is open, then any closed is closed, then edits', () => {
    expect(ticketOutcome([])).toBeNull();
    expect(ticketOutcome(['merged', 'open'])).toBe('open');
    expect(ticketOutcome(['merged', 'closed'])).toBe('closed');
    expect(ticketOutcome(['merged', 'merged-edited'])).toBe('merged-edited');
    expect(ticketOutcome(['merged'])).toBe('merged');
  });
});

describe('against the local code host', () => {
  it('sees a PR as open until it is merged, then as merged at the head the factory opened it at', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    deps.sleep = async () => {};
    await runTicket(deps, 'BUG-1');
    expect((await recordOutcomes(deps.log, deps.codehost)).recorded).toBe(0);
    expect(scoreOf(deps.log)).toMatchObject({ opened: 1, open: 1, decided: 0 });

    // The same ticket in a workspace that merges into an integration branch: the host then says merged, at the opened head.
    const other = makeWorld();
    for (const r of [other.repos.api, other.repos.web]) sh(r, 'git', ['branch', 'factory-integration', 'main']);
    other.ctx.config.autonomy.integrationBranch = 'factory-integration';
    const d2 = other.deps({});
    d2.sleep = async () => {};
    await runTicket(d2, 'BUG-1');
    const r = await recordOutcomes(d2.log, d2.codehost);
    expect(r.recorded).toBe(2);
    expect(scoreOf(d2.log)).toMatchObject({ opened: 1, merged: 1, mergedEdited: 0, decided: 1, mergeRate: 1, unchangedRate: 1 });
  });
});

describe('the service keeps the score current', () => {
  function setup(codehost: 'github' | 'local', config: Record<string, unknown> = {}, hooks: Record<string, unknown> = {}) {
    const world = makeWorld();
    world.ctx.paths = { ...world.ctx.paths, workspace: join(world.dir, 'workspace') };
    world.ctx.config.adapters.codehost = codehost;
    Object.assign(world.ctx.config.service, { maxAttempts: 1, ...config });
    let t = Date.parse('2026-01-01T00:00:00Z');
    const svc = new Service(world.ctx, {
      wire: () => world.deps({}),
      runTicket: async () => { throw new Error('no tickets here'); },
      maintain: async () => { throw new Error('no maintain here'); },
      alertDeps: { run: async () => undefined },
      now: () => t,
      say: () => undefined,
      ...hooks,
    } as never, join(world.dir, 'tickets'));
    return { svc, advance: (ms: number) => (t += ms) };
  }
  const result = { checked: 4, recorded: 1, skipped: 0, problems: [] as string[] };

  it('runs an outcomes job every 6 hours by default with a GitHub host, once per workspace', async () => {
    let calls = 0;
    const { svc, advance } = setup('github', {}, { outcomes: async () => { calls++; return result; } });
    await svc.tick();
    expect(calls).toBe(1);
    expect(svc.queue.list().filter((j) => j.kind === 'outcomes')).toHaveLength(1);
    expect(svc.queue.list()[0]!.status).toBe('done');
    await svc.tick();
    expect(calls).toBe(1);
    advance(5 * 3_600_000);
    await svc.tick();
    expect(calls).toBe(1);
    advance(2 * 3_600_000);
    await svc.tick();
    expect(calls).toBe(2);
  });

  it('can be turned off, takes its interval from a schedule entry, and does nothing on the local host', async () => {
    let calls = 0;
    const hooks = { outcomes: async () => { calls++; return result; } };
    await setup('github', { outcomes: { enabled: false } }, hooks).svc.tick();
    await setup('local', {}, hooks).svc.tick();
    expect(calls).toBe(0);
    const s = setup('github', { schedule: [{ job: 'outcomes', everyHours: 1 }] }, hooks);
    await s.svc.tick();
    s.advance(2 * 3_600_000);
    await s.svc.tick();
    expect(calls).toBe(2);
  });

  it('retries and then fails when the host cannot answer about any PR, and notes it when only some fail', async () => {
    const down = setup('github', {}, { outcomes: async () => ({ checked: 2, recorded: 0, skipped: 0, problems: ['api#1: HTTP 401', 'api#2: HTTP 401'] }) });
    await down.svc.tick();
    expect(down.svc.queue.list()[0]).toMatchObject({ kind: 'outcomes', status: 'failed' });
    const some = setup('github', {}, { outcomes: async () => ({ checked: 2, recorded: 0, skipped: 0, problems: ['api#1: HTTP 502'] }) });
    await some.svc.tick();
    expect(some.svc.queue.list()[0]).toMatchObject({ status: 'done' });
  });
});

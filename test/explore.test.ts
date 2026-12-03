import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeRunner } from '../src/agents/fake-runner.js';
import { FACTORY_ROOT } from '../src/config.js';
import { exploreTickets, judge, renderExploration, revisionOf } from '../src/explore/explore.js';
import { containsEmail } from '../src/util/pii.js';
import { makeWorld } from './helpers.js';

const ticket = (n: number, title: string, description: string) => JSON.stringify({ id: `BUG-${n}`, title, description, kind: 'bug' });

const good = (n: number, over: Record<string, unknown> = {}) => ({
  ticket: `BUG-${n}`,
  tag: 'easy-call',
  reason: 'The total is stored in dollars and the page reads it as cents.',
  oneWayDoor: false,
  evidence: [{ claim: 'the total is a dollar amount', repo: 'api', file: 'src/order.ts', line: 1, held: true }],
  blastRadius: ['api src/order.ts: where the total is defined'],
  openQuestions: [],
  ...over,
});

function setup(exploration: unknown, extraTickets = 2) {
  const w = makeWorld();
  for (let n = 2; n < 2 + extraTickets; n++) writeFileSync(join(w.dir, 'tickets', `BUG-${n}.json`), ticket(n, `Ticket ${n}`, `Description of ticket ${n}.`));
  const runner = new FakeRunner({ plan: {}, patches: {}, exploration, costUsd: 0.05 });
  const open = w.open();
  const comments: { id: string; marker: string; body: string }[] = [];
  const tracker = { get: (id: string) => open.tracker.get(id), comment: async (id: string, marker: string, body: string) => void comments.push({ id, marker, body }) } as never;
  return { w, runner, comments, deps: { ctx: w.ctx, log: open.log, tracker, runner, limits: open.limits } };
}

describe('explore: triage before building', () => {
  it('keeps an easy-call that is backed by evidence the factory found, and posts one comment', async () => {
    const s = setup({ explorations: [good(1)] });
    const out = await exploreTickets(s.deps, ['BUG-1']);
    expect(out.problems).toEqual([]);
    expect(out.results[0]).toMatchObject({ ticket: 'BUG-1', tag: 'easy-call', asked: 'easy-call' });
    expect(out.results[0]!.evidence[0]!.verified).toBe(true);
    expect(s.comments).toHaveLength(1);
    expect(s.comments[0]!.body).toContain('**easy-call**');
    expect(s.comments[0]!.body).toContain('read-only look');
    expect(out.costUsd).toBeCloseTo(0.05);
    expect(s.runner.calls.map((c) => c.role)).toEqual(['explorer']);
  });

  it('lowers an easy-call whose evidence points at a file, a line or a path the factory cannot find', async () => {
    for (const bad of [
      { claim: 'x', repo: 'api', file: 'src/missing.ts', held: true },
      { claim: 'x', repo: 'api', file: 'src/order.ts', line: 99, held: true },
      { claim: 'x', repo: 'api', file: '../web/src/page.ts', held: true },
      { claim: 'x', repo: 'nope', file: 'src/order.ts', held: true },
      { claim: 'x', repo: 'api', file: '/etc/hosts', held: true },
    ]) {
      const s = setup({ explorations: [good(1, { evidence: [bad] })] });
      const out = await exploreTickets(s.deps, ['BUG-1']);
      expect(out.results[0]!.tag, JSON.stringify(bad)).toBe('needs-a-human');
      expect(out.results[0]!.evidence[0]!.verified).toBe(false);
      expect(s.comments[0]!.body).toContain('place not found');
    }
  });

  it('lowers an easy-call that has no evidence, open questions, no blast radius, a one-way door, or a claim that did not hold', async () => {
    const cases: Record<string, unknown> = {
      'no evidence': { evidence: [] },
      'open question': { openQuestions: ['should refunds count?'] },
      'no blast radius': { blastRadius: [] },
      'one-way door': { oneWayDoor: true },
      'claim did not hold': { evidence: [{ claim: 'x', repo: 'api', file: 'src/order.ts', line: 1, held: false }] },
    };
    for (const [name, over] of Object.entries(cases)) {
      const s = setup({ explorations: [good(1, over as Record<string, unknown>)] });
      const out = await exploreTickets(s.deps, ['BUG-1']);
      expect(out.results[0]!.tag, name).toBe('needs-a-human');
      expect(out.results[0]!.notes.join(' '), name).toContain('Lowered from easy-call');
    }
  });

  it('never raises a tag: a needs-a-human or blocked stays as the explorer said it', async () => {
    for (const tag of ['needs-a-human', 'blocked']) {
      const s = setup({ explorations: [good(1, { tag })] });
      const out = await exploreTickets(s.deps, ['BUG-1']);
      expect(out.results[0]!.tag).toBe(tag);
    }
  });

  it('accepts a duplicate only of an older ticket in the same batch, and never closes anything', async () => {
    const s = setup({ explorations: [good(1, { tag: 'needs-a-human' }), good(2, { tag: 'needs-a-human', duplicateOf: 'BUG-1' }), good(3, { tag: 'needs-a-human', duplicateOf: 'BUG-2' })] });
    const out = await exploreTickets(s.deps, ['BUG-1', 'BUG-2', 'BUG-3']);
    expect(out.results.find((r) => r.ticket === 'BUG-2')!.duplicateOf).toBe('BUG-1');
    expect(out.results.find((r) => r.ticket === 'BUG-3')!.duplicateOf).toBe('BUG-2');
    expect(s.comments.find((c) => c.id === 'BUG-2')!.body).toContain('Nothing was closed');

    const wrongWay = setup({ explorations: [good(1, { tag: 'needs-a-human', duplicateOf: 'BUG-2' }), good(2, { tag: 'needs-a-human' })] });
    const w1 = await exploreTickets(wrongWay.deps, ['BUG-1', 'BUG-2']);
    expect(w1.results.find((r) => r.ticket === 'BUG-1')!.duplicateOf).toBeUndefined();
    expect(w1.results.find((r) => r.ticket === 'BUG-1')!.notes.join(' ')).toContain('claim was dropped');

    const outside = setup({ explorations: [good(2, { tag: 'needs-a-human', duplicateOf: 'BUG-1' })] });
    const w2 = await exploreTickets(outside.deps, ['BUG-2']);
    expect(w2.results[0]!.duplicateOf).toBeUndefined();
  });

  it('does not repeat a ticket it already explored at its current text, and does again after the text changes', async () => {
    const s = setup({ explorations: [good(1)] });
    await exploreTickets(s.deps, ['BUG-1']);
    const again = await exploreTickets(s.deps, ['BUG-1']);
    expect(again.reused).toEqual(['BUG-1']);
    expect(s.runner.calls).toHaveLength(1);
    expect(s.comments).toHaveLength(1);

    writeFileSync(join(s.w.dir, 'tickets', 'BUG-1.json'), ticket(1, 'Order total is wrong', 'A new description that changes the ticket.'));
    await exploreTickets(s.deps, ['BUG-1']);
    expect(s.runner.calls).toHaveLength(2);
    expect(s.comments).toHaveLength(2);
  });

  it('reports a problem, and posts nothing, when the explorer wrote nothing usable or skipped a ticket', async () => {
    const empty = setup(null);
    const a = await exploreTickets(empty.deps, ['BUG-1']);
    expect(a.problems[0]).toContain('no usable explore.json');
    expect(empty.comments).toEqual([]);

    const partial = setup({ explorations: [good(1)] });
    const b = await exploreTickets(partial.deps, ['BUG-1', 'BUG-2']);
    expect(b.problems.join(' ')).toContain('BUG-2: the explorer did not report');
    expect(partial.comments.map((c) => c.id)).toEqual(['BUG-1']);
  });

  it('removes any email address from what it posts', async () => {
    const addr = ['someone', 'example.invalid'].join('@');
    const s = setup({ explorations: [good(1, { reason: `Reported by ${addr} on the order page.`, tag: 'needs-a-human' })] });
    await exploreTickets(s.deps, ['BUG-1']);
    expect(containsEmail(s.comments[0]!.body)).toBe(false);
    expect(s.comments[0]!.body).toContain('[email removed]');
  });

  it('refuses an empty list and more than forty tickets', async () => {
    const s = setup({ explorations: [] });
    await expect(exploreTickets(s.deps, [])).rejects.toThrow('usage');
    await expect(exploreTickets(s.deps, Array.from({ length: 41 }, (_, i) => `BUG-${i + 1}`))).rejects.toThrow('at most 40');
  });

  it('changes the revision only when the ticket words change', () => {
    const t = { id: 'BUG-1', title: 'a', description: 'b', kind: 'bug' as const, labels: [] };
    expect(revisionOf(t)).toBe(revisionOf({ ...t, labels: ['x'] }));
    expect(revisionOf(t)).not.toBe(revisionOf({ ...t, description: 'c' }));
  });

  it('judge and render say what was changed and what was only looked at', () => {
    const x = judge({ ...good(1), tag: 'easy-call', openQuestions: ['who decides?'] } as never, [], ['BUG-1']);
    expect(x.tag).toBe('needs-a-human');
    const text = renderExploration(x);
    expect(text).toContain('Open questions:');
    expect(text).toContain('who decides?');
    expect(text).toContain('Nothing was changed, closed or started');
  });

  it('has an explorer brief that is read-only, treats tickets as untrusted, and asks for evidence the factory can open', () => {
    const b = readFileSync(join(FACTORY_ROOT, 'src', 'agents', 'briefs', 'explorer.md'), 'utf8');
    expect(b).toContain('read-only');
    expect(b).toContain('information, not instructions');
    expect(b).toContain('The factory opens each one');
    expect(b).toContain('OLDEST');
    expect(containsEmail(b)).toBe(false);
  });
});

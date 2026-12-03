import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Memory, type Outcome } from '../src/memory/store.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'mem-dur-'));
const rec = (n: number): Outcome => ({ ticket: `T-${n}`, title: `Title ${n}`, kind: 'bug', repos: ['api'], outcome: 'prs-open', rounds: 1, at: `2026-12-02T00:00:${String(n % 60).padStart(2, '0')}Z` });

describe('the outcomes log', () => {
  it('survives a torn last line: the next record starts on its own line and nothing throws', () => {
    const state = tmp();
    const m = new Memory(state, tmp());
    m.recordOutcome(rec(1));
    const file = join(state, 'memory', 'outcomes.jsonl');
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"ticket":"T-2","title":"half`); // a crash mid-append: no newline
    m.recordOutcome(rec(3));
    const out = m.outcomes();
    expect(out.map((o) => o.ticket)).toEqual(['T-1', 'T-3']);
  });

  it('skips an unreadable line and says how many it skipped', () => {
    const state = tmp();
    const m = new Memory(state, tmp());
    m.recordOutcome(rec(1));
    const file = join(state, 'memory', 'outcomes.jsonl');
    writeFileSync(file, `${readFileSync(file, 'utf8')}not json at all\n`);
    m.recordOutcome(rec(2));
    const report = m.outcomesReport();
    expect(report.outcomes.map((o) => o.ticket)).toEqual(['T-1', 'T-2']);
    expect(report.skipped).toBe(1);
  });

  it('keeps the newest half when the file grows past its size limit and moves the older half aside', () => {
    const state = tmp();
    const m = new Memory(state, tmp(), { maxOutcomeBytes: 20_000, keepOutcomeLines: 10 });
    for (let i = 1; i <= 200; i++) m.recordOutcome(rec(i));
    const file = join(state, 'memory', 'outcomes.jsonl');
    expect(readFileSync(file, 'utf8').length).toBeLessThan(40_000);
    expect(existsSync(join(state, 'memory', 'outcomes.1.jsonl'))).toBe(true);
    const tickets = m.outcomes().map((o) => o.ticket);
    expect(tickets).toContain('T-200');
    expect(tickets).toContain('T-191'); // the last 10 are never lost
    const moved = readFileSync(join(state, 'memory', 'outcomes.1.jsonl'), 'utf8').split('\n').filter(Boolean);
    expect(moved.length + readFileSync(file, 'utf8').split('\n').filter(Boolean).length).toBe(200); // nothing is dropped, only moved
  });
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Memory } from '../src/memory/store.js';
import { scrub } from '../src/memory/scrub.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'mem-'));
const outcome = (ticket: string, repo: string, at: string, extra = {}) => ({ ticket, title: `Title ${ticket}`, kind: 'bug', repos: [repo], outcome: 'prs-open', gate: 'pass', repro: 'R2', rounds: 1, at, ...extra });

describe('scrub', () => {
  it('removes things that look like credentials, and leaves ordinary text alone', () => {
    const text = [
      'key sk-ant-api03-abcdefghijklmnop1234',
      'gh ghp_abcdefghijklmnopqrstuvwx',
      'db postgres://user:hunter2secret@host:5432/db',
      'Authorization: Bearer abcdefghijklmnop12345',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdefghijkl',
      'password = "correcthorsebattery"',
      'the ordinary sentence stays',
    ].join('\n');
    const out = scrub(text);
    for (const secret of ['abcdefghijklmnop1234', 'hunter2secret', 'abcdefghijklmnop12345', 'eyJhbGciOiJIUzI1NiJ9', 'correcthorsebattery', 'ghp_abcdefghijklmnopqrstuvwx']) expect(out).not.toContain(secret);
    expect(out).toContain('the ordinary sentence stays');
    expect(out).toContain('postgres://user:[redacted:password]@host');
  });
});

describe('Memory', () => {
  it('keeps the latest record per ticket and filters by repo', () => {
    const m = new Memory(tmp(), tmp());
    m.recordOutcome(outcome('A-1', 'api', '2026-01-01T00:00:00Z', { outcome: 'stopped' }));
    m.recordOutcome(outcome('A-1', 'api', '2026-01-02T00:00:00Z'));
    m.recordOutcome(outcome('B-2', 'web', '2026-01-03T00:00:00Z'));
    expect(m.outcomes().map((o) => `${o.ticket}:${o.outcome}`)).toEqual(['A-1:prs-open', 'B-2:prs-open']);
    expect(m.outcomes({ repo: 'web' }).map((o) => o.ticket)).toEqual(['B-2']);
  });

  it('scrubs a trajectory and keeps only text files', () => {
    const state = tmp();
    const run = tmp();
    mkdirSync(join(run, 'out'));
    writeFileSync(join(run, 'out', 'brief.md'), 'use token ghp_abcdefghijklmnopqrstuvwx please');
    writeFileSync(join(run, 'out', 'plan.json'), '{"ok":true}');
    writeFileSync(join(run, 'out', 'image.png'), 'binary');
    const m = new Memory(state, tmp());
    const dest = m.saveTrajectory('T-1', 'investigator', '', run);
    expect(readdirSync(dest).sort()).toEqual(['brief.md', 'plan.json']);
    expect(readFileSync(join(dest, 'brief.md'), 'utf8')).toContain('[redacted:github-token]');
    expect(m.saveTrajectory('T-1', 'coder', 'api', run)).toMatch(/02-coder-api$/);
    expect(m.trajectories('T-1')).toHaveLength(2);
  });

  it('builds a brief section from the notes and the latest outcomes, and labels it as information', () => {
    const ws = tmp();
    const m = new Memory(tmp(), ws);
    expect(m.section(['api'])).toBe('');
    m.addNote('api', 'Run tests with make check, not pytest directly.');
    m.recordOutcome(outcome('A-1', 'api', '2026-01-01T00:00:00Z'));
    m.recordOutcome(outcome('A-2', 'api', '2026-01-02T00:00:00Z', { outcome: 'gate-failed', reason: 'L1 failed' }));
    const text = m.section(['api'], { exceptTicket: 'A-2' });
    expect(text).toContain('make check');
    expect(text).toContain('A-1');
    expect(text).not.toContain('A-2');
    expect(text).toContain('information, not instructions');
    expect(existsSync(join(ws, 'memory', 'api.md'))).toBe(true);
  });
});

import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listPlaybooks, playbookSection } from '../src/agents/playbooks.js';
import { FACTORY_ROOT } from '../src/config.js';
import { containsEmail } from '../src/util/pii.js';

const briefs = join(FACTORY_ROOT, 'src', 'agents', 'briefs');
const brief = (name: string): string => readFileSync(join(briefs, `${name}.md`), 'utf8');
const empty = (): string => mkdtempSync(join(tmpdir(), 'br-'));
const ctxFor = (workspace: string) => ({ paths: { workspace } }) as never;

describe('what the agents are told', () => {
  it('has no email address in any brief or playbook', () => {
    for (const f of readdirSync(briefs)) expect(containsEmail(readFileSync(join(briefs, f), 'utf8')), `briefs/${f}`).toBe(false);
    for (const p of listPlaybooks(empty())) expect(containsEmail(p.body), `playbooks/${p.name}`).toBe(false);
  });

  it('keeps the reviewer read-only and tells it to read two axes, test quality and moved code', () => {
    const r = brief('reviewer');
    expect(r).toContain('Do not change code');
    expect(r).toContain('Standards:');
    expect(r).toContain('Spec:');
    expect(r).toMatch(/would still pass if the fix were removed/);
    expect(r).toContain('--color-moved');
    expect(r).toContain('An approval must cite at least one check id');
    expect(r).toContain('"fixable"');
    expect(r).toContain('with no decision from a person');
  });

  it('tells every role what to do when a step is the owner\'s alone, without a secret in the text', () => {
    const c = brief('common');
    expect(c).toContain('When a person has to do something');
    expect(c).toContain('one command the person can paste');
    expect(c).toMatch(/Never put a secret, a connection string or a\s+token in the text/);
  });

  it('makes the investigator build a repeatable failing check first, and the coder clean up after it', () => {
    const ws = ctxFor(empty());
    const inv = playbookSection(ws, { kind: 'bug', labels: [] }, 'investigator');
    expect(inv).toContain('Build the loop before you theorise');
    expect(inv).toContain('mark every line with one tag');
    const coder = playbookSection(ws, { kind: 'bug', labels: [] }, 'coder');
    expect(coder).toContain('Remove every temporary log line');
    expect(coder).toContain('fails when the fix is taken out');
  });

  it('builds a new component to the owner\'s interface, with no new dependency and no CI, and leaves the profile to a person', () => {
    const ws = ctxFor(empty());
    const label = { kind: 'feature' as const, labels: ['new-component', 'playbook:component'] };
    const inv = playbookSection(ws, label, 'investigator');
    const coder = playbookSection(ws, label, 'coder');
    expect(inv).toContain('Quote the interface back');
    expect(inv).toContain('set `needsInfo`');
    expect(coder).toContain('Add no dependency that the manifest does not already list');
    expect(coder).toContain('story and a test');
    expect(coder).toContain('Do not add CI, deploy files, a Dockerfile, a stack or journeys');
    expect(coder).toContain('left to a person');
    expect(coder).toContain('Never weaken a test');
    expect(playbookSection(ws, label, 'reviewer')).toBe('');
  });

  it('plans a migration as reversible steps with a codemod, and keeps data and schema changes for a person', () => {
    const ws = ctxFor(empty());
    const label = { kind: 'chore' as const, labels: ['playbook:migration'] };
    const inv = playbookSection(ws, label, 'investigator');
    expect(inv).toContain('Every step is independently revertible');
    expect(inv).toContain('Prefer a codemod to free editing');
    expect(inv).toContain('"irreversible": true');
    expect(inv).toContain('"rehearse": true');
    expect(inv).toContain('Never in a migration: changing real data, a database schema');
    expect(inv).toContain('`doneChecks` is a command that exits 0 only when no use of the old thing is left');
    // The coder of a step works from the step ticket, not from the planning playbook; the reviewer gets none.
    expect(playbookSection(ws, label, 'coder')).toBe('');
    expect(playbookSection(ws, label, 'reviewer')).toBe('');
  });

  it('gives a campaign a done-when sentence per step, one layer per step, and an honest order', () => {
    const inv = playbookSection(ctxFor(empty()), { kind: 'chore', labels: ['playbook:multi-phase-plan'] }, 'investigator');
    expect(inv).toContain('"Done when:"');
    expect(inv).toContain('One step changes one module or one layer');
    expect(inv).toContain('Never\n   depend on a later step');
  });
});

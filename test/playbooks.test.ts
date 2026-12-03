import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listPlaybooks, parsePlaybook, playbookSection } from '../src/agents/playbooks.js';

const ctxFor = (workspace: string) => ({ paths: { workspace } }) as never;
const empty = () => mkdtempSync(join(tmpdir(), 'pb-'));

describe('playbooks', () => {
  it('ships the playbooks that all parse, and says which can run', () => {
    const all = listPlaybooks(empty());
    expect(all.map((p) => p.name).sort()).toEqual(['bug-fix', 'component', 'dependency-bump', 'feature', 'figure-it-out', 'hillclimb', 'investigation', 'migration', 'multi-phase-plan', 'perf-issue', 'primitive-map', 'refactoring', 'security-audit', 'security-fix', 'teach', 'ui-feature', 'visual-parity']);
    expect(all.filter((p) => p.status === 'active').map((p) => p.name).sort()).toEqual(['bug-fix', 'component', 'dependency-bump', 'feature', 'figure-it-out', 'investigation', 'migration', 'multi-phase-plan', 'perf-issue', 'primitive-map', 'refactoring', 'security-audit', 'security-fix', 'ui-feature']);
    for (const p of all.filter((x) => x.status === 'reference')) expect(p.needs, p.name).toBeTruthy();
  });

  it('uses the ui-feature playbook for a ui-labelled feature', () => {
    expect(playbookSection(ctxFor(empty()), { kind: 'feature', labels: ['ui'] }, 'coder')).toContain('Playbook: ui-feature');
    expect(playbookSection(ctxFor(empty()), { kind: 'feature', labels: [] }, 'coder')).toContain('Playbook: feature');
  });

  it('picks a playbook by ticket kind, and by a playbook: label', () => {
    const ws = ctxFor(empty());
    expect(playbookSection(ws, { kind: 'bug', labels: [] }, 'coder')).toContain('Playbook: bug-fix');
    expect(playbookSection(ws, { kind: 'chore', labels: [] }, 'investigator')).toContain('Playbook: refactoring');
    expect(playbookSection(ws, { kind: 'feature', labels: [] }, 'coder')).toContain('Playbook: feature');
    expect(playbookSection(ws, { kind: 'bug', labels: ['playbook:perf-issue'] }, 'coder')).toContain('Playbook: perf-issue');
    expect(playbookSection(ws, { kind: 'bug', labels: ['playbook:investigation'] }, 'investigator')).toContain('read-only');
  });

  it('gives the reviewer no playbook, and keeps a playbook to the roles it names', () => {
    const ws = ctxFor(empty());
    expect(playbookSection(ws, { kind: 'bug', labels: [] }, 'reviewer')).toBe('');
    expect(playbookSection(ws, { kind: 'bug', labels: ['playbook:investigation'] }, 'coder')).toBe('');
  });

  it('tells the investigator, not the coder, that a reference-only or unknown playbook cannot run', () => {
    const ws = ctxFor(empty());
    const ref = playbookSection(ws, { kind: 'feature', labels: ['playbook:visual-parity'] }, 'investigator');
    expect(ref).toContain('cannot be run yet');
    expect(ref).toContain('needsInfo');
    expect(playbookSection(ws, { kind: 'feature', labels: ['playbook:visual-parity'] }, 'coder')).toBe('');
    expect(playbookSection(ws, { kind: 'bug', labels: ['playbook:nope'] }, 'investigator')).toContain('does not exist');
  });

  it('lets a workspace replace or add a playbook', () => {
    const w = empty();
    mkdirSync(join(w, 'playbooks'));
    writeFileSync(join(w, 'playbooks', 'bug-fix.md'), '---\nname: bug-fix\nstatus: active\nroles: [coder]\n---\nWorkspace rule: run make check.');
    expect(playbookSection(ctxFor(w), { kind: 'bug', labels: [] }, 'coder')).toContain('Workspace rule');
    expect(parsePlaybook('no front matter', 'engine')).toBeNull();
  });

  it('has a read-only security audit for the investigator and an exploit-first security fix for both roles', () => {
    const ws = ctxFor(empty());
    const audit = { kind: 'chore' as const, labels: ['playbook:security-audit'] };
    expect(playbookSection(ws, audit, 'investigator')).toContain('SECURITY-AUDIT-FINDINGS');
    expect(playbookSection(ws, audit, 'investigator')).toContain('read-only');
    expect(playbookSection(ws, audit, 'coder')).toBe('');
    expect(playbookSection(ws, audit, 'reviewer')).toBe('');
    const fix = { kind: 'bug' as const, labels: ['playbook:security-fix'] };
    expect(playbookSection(ws, fix, 'investigator')).toContain('exploit first');
    expect(playbookSection(ws, fix, 'coder')).toContain('fails when the fix is taken out');
    expect(playbookSection(ws, fix, 'reviewer')).toBe('');
    // A ticket filed from an audit carries the label `security-fix`; that alone chooses the playbook, and a bump keeps its own.
    // The JS and TS section is part of the audit, and the bump playbook prefers removal of a package nothing imports.
    expect(playbookSection(ws, audit, 'investigator')).toContain('JavaScript and TypeScript sites');
    expect(playbookSection(ws, audit, 'investigator')).toContain('dangerouslySetInnerHTML');
    expect(playbookSection(ws, audit, 'investigator')).toContain('Guards that are written and never called');
    expect(playbookSection(ws, { kind: 'chore', labels: ['security-bump'] }, 'investigator')).toContain('Prefer removal when the code does not use the package');
    expect(playbookSection(ws, { kind: 'bug', labels: ['security-fix'] }, 'coder')).toContain('Playbook: security-fix');
    expect(playbookSection(ws, { kind: 'chore', labels: ['security-bump', 'security-fix'] }, 'coder')).toContain('Playbook: dependency-bump');
  });
});

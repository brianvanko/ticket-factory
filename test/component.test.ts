import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ComponentSpecSchema, createComponent } from '../src/component.js';
import { loadContext } from '../src/config.js';
import { initWorkspace } from '../src/workspace.js';
import { mergeAcceptance, overlayDirs } from '../src/verify/overlay.js';
import { TicketSchema } from '../src/intake/tracker.js';

const spec = (dir: string, over: Record<string, unknown> = {}): string => {
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'owner_test.go'), 'package greeter\n');
  const file = join(dir, 'greeter.yaml');
  writeFileSync(file, `id: COMP-1\nname: greeter\necosystem: go\npurpose: Greeting strings.\ninterface: Greet(name) returns Hello, name!\nacceptance:\n  tests: ./tests\n${Object.entries(over).map(([k, v]) => `${k}: ${v}`).join('\n')}\n`);
  return file;
};

describe('component spec', () => {
  it('demands acceptance cases or tests, a valid id and name, and no unknown fields', () => {
    const ok = { id: 'COMP-1', name: 'greeter', ecosystem: 'go', purpose: 'p', interface: 'i', acceptance: { tests: './t' } };
    expect(() => ComponentSpecSchema.parse(ok)).not.toThrow();
    expect(() => ComponentSpecSchema.parse({ ...ok, acceptance: {} })).toThrow(/cannot pass the gate/);
    expect(() => ComponentSpecSchema.parse({ ...ok, name: 'Bad Name' })).toThrow();
    expect(() => ComponentSpecSchema.parse({ ...ok, extra: 1 })).toThrow();
    expect(() => ComponentSpecSchema.parse({ ...ok, ecosystem: 'cobol' })).toThrow();
  });
});

describe('createComponent', () => {
  it('makes an empty repo, adds it to the workspace, files a feature ticket and keeps the owner\'s tests out of the repo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'comp-'));
    const ws = join(root, 'ws');
    initWorkspace(ws);
    const file = spec(join(root, 'specs'));
    const ctx = loadContext({ workspace: ws });
    const r = await createComponent(ctx, file);
    expect(r.repoDir).toBe(join(root, 'greeter'));
    expect(readFileSync(join(r.repoDir, 'go.mod'), 'utf8')).toContain('module example.com/greeter');
    expect(existsSync(join(r.repoDir, '.git'))).toBe(true);
    expect(existsSync(join(r.repoDir, 'owner_test.go'))).toBe(false);
    expect(existsSync(join(r.repoDir, '.github'))).toBe(false);
    const map = parse(readFileSync(join(ws, 'service-map.yaml'), 'utf8')) as { repos: Record<string, { toolchain: string; path: string }> };
    expect(map.repos.greeter).toMatchObject({ toolchain: 'go', path: '../greeter' });
    const ticket = TicketSchema.parse(JSON.parse(readFileSync(r.ticketFile, 'utf8')));
    expect(ticket).toMatchObject({ id: 'COMP-1', kind: 'feature' });
    expect(ticket.labels).toContain('new-component');
    // The agents get the component playbook, chosen by the same label as any other playbook.
    expect(ticket.labels).toContain('playbook:component');
    expect(ticket.description).toContain('Hello, name!');
    expect(ticket.description).not.toContain('package greeter');
    expect(existsSync(join(ws, 'acceptance', 'COMP-1', 'overlay', 'greeter', 'owner_test.go'))).toBe(true);
    expect(overlayDirs(r.acceptanceDir, ['greeter', 'other']).map((o) => o.repo)).toEqual(['greeter']);
    // Running it again refuses: nothing is overwritten.
    await expect(createComponent(loadContext({ workspace: ws }), file)).rejects.toThrow(/already in the service map/);
  });

  it('refuses a directory that already has files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'comp-'));
    const ws = join(root, 'ws');
    initWorkspace(ws);
    mkdirSync(join(root, 'greeter'));
    writeFileSync(join(root, 'greeter', 'keep.txt'), 'x');
    await expect(createComponent(loadContext({ workspace: ws }), spec(join(root, 'specs')))).rejects.toThrow(/not empty/);
  });
});

describe('mergeAcceptance', () => {
  const j = (status: 'passed' | 'failed' | 'did_not_run', total: number, failed: number[] = []) => ({ status, total, passed: total - failed.length, failedCases: failed });
  it('numbers overlay cases after the journeys and lets any failure fail the whole', () => {
    expect(mergeAcceptance(undefined, [])).toBeUndefined();
    expect(mergeAcceptance(j('passed', 2), [{ repo: 'a', passed: true, detail: '' }])).toMatchObject({ status: 'passed', total: 3, passed: 3 });
    expect(mergeAcceptance(j('passed', 2), [{ repo: 'a', passed: false, detail: '' }])).toMatchObject({ status: 'failed', failedCases: [3] });
    expect(mergeAcceptance(undefined, [{ repo: 'a', passed: false, detail: '' }, { repo: 'b', passed: true, detail: '' }])).toMatchObject({ status: 'failed', total: 2, failedCases: [1] });
  });
  it('is not a pass when a part did not run', () => {
    expect(mergeAcceptance(j('did_not_run', 1), [{ repo: 'a', passed: true, detail: '' }])).toMatchObject({ status: 'did_not_run' });
    expect(mergeAcceptance(undefined, [{ repo: 'a', passed: null, detail: 'boom' }])).toMatchObject({ status: 'did_not_run' });
  });
});

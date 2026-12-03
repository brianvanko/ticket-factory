import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HandoffRunner } from '../src/agents/handoff-runner.js';
import { makeRepo, makeWorld, sh, writeFiles } from './helpers.js';

describe('the patch an agent run produces', () => {
  it('does not read a tracked file as deleted just because .gitignore also matches it', async () => {
    const w = makeWorld();
    // A repo that tracks docs/ although .gitignore lists it (the files were added with `git add -f`).
    const repo = join(w.dir, 'repos', 'ignored-docs');
    const sha = makeRepo(repo, { 'README.md': '# one\n', '.gitignore': 'docs/\n' });
    writeFiles(repo, { 'docs/guide.md': 'guide\n' });
    sh(repo, 'git', ['add', '-f', 'docs/guide.md']);
    sh(repo, 'git', ['commit', '-q', '-m', 'track docs']);
    const base = sh(repo, 'git', ['rev-parse', 'HEAD']).trim();
    expect(base).not.toBe(sha);

    const dir = mkdtempSync(join(tmpdir(), 'factory-handoff-'));
    const runner = new HandoffRunner(w.ctx, dir);
    // Play the worker: edit the README only, then say done.
    const worker = setInterval(() => {
      const ws = readdirSync(dir).find((d) => /^\d+-coder/.test(d));
      if (!ws) return;
      const work = join(dir, ws, 'repos', 'ignored-docs');
      if (!existsSync(join(work, 'README.md')) || existsSync(join(dir, ws, 'DONE'))) return;
      writeFileSync(join(work, 'README.md'), '# one\n\nmore\n');
      writeFileSync(join(dir, ws, 'DONE'), '');
    }, 100);
    try {
      const out = await runner.code({
        ticket: { id: 'T-1', title: 't', description: 'd', kind: 'bug', labels: [], attachments: [] } as never,
        plan: { ticket: 'T-1', kind: 'bug', summary: 's', rootCause: 'r', doneMeans: 'd', repos: [], targetLevel: 'L1' } as never,
        task: { name: 'ignored-docs', task: 'edit the README', criteria: [] } as never,
        target: { name: 'ignored-docs', source: repo, sha: base },
        context: [],
        round: 0,
        model: 'm',
      });
      expect(out.patch).toContain('README.md');
      expect(out.patch).not.toContain('docs/guide.md');
      expect(out.patch).not.toMatch(/^deleted file mode/m);
    } finally {
      clearInterval(worker);
    }
  }, 30_000);

  it('adds new files under the allowed documentation paths even when .gitignore matches them, and nothing else that is ignored', async () => {
    const w = makeWorld();
    const repo = join(w.dir, 'repos', 'ignores-docs');
    const base = makeRepo(repo, { 'README.md': '# one\n', '.gitignore': 'docs/\n.env\n.venv/\n' });

    const dir = mkdtempSync(join(tmpdir(), 'factory-handoff-'));
    const runner = new HandoffRunner(w.ctx, dir);
    const worker = setInterval(() => {
      const ws = readdirSync(dir).find((d) => /^\d+-coder/.test(d));
      if (!ws) return;
      const work = join(dir, ws, 'repos', 'ignores-docs');
      if (!existsSync(join(work, 'README.md')) || existsSync(join(dir, ws, 'DONE'))) return;
      mkdirSync(join(work, 'docs/primitives'), { recursive: true });
      mkdirSync(join(work, '.venv'), { recursive: true });
      writeFileSync(join(work, 'docs/primitives/a.md'), '# a\n');
      writeFileSync(join(work, 'docs/scratch.md'), 'not for the PR\n');
      writeFileSync(join(work, '.env'), 'SECRET=1\n');
      writeFileSync(join(work, '.venv/x.py'), 'x\n');
      writeFileSync(join(dir, ws, 'DONE'), '');
    }, 100);
    try {
      const out = await runner.code({
        ticket: { id: 'T-2', title: 't', description: 'd', kind: 'chore', labels: [], attachments: [] } as never,
        plan: { ticket: 'T-2', kind: 'chore', summary: 's', rootCause: 'r', doneMeans: 'd', repos: [], targetLevel: 'L1' } as never,
        task: { name: 'ignores-docs', task: 'document it', criteria: [] } as never,
        target: { name: 'ignores-docs', source: repo, sha: base },
        context: [],
        round: 0,
        model: 'm',
      });
      expect(out.patch).toContain('docs/primitives/a.md');
      expect(out.patch).not.toContain('docs/scratch.md');
      expect(out.patch).not.toContain('.env');
      expect(out.patch).not.toContain('.venv');
      expect([...(out.skippedIgnored ?? [])].sort()).toEqual(['.env', '.venv/x.py', 'docs/scratch.md']);
    } finally {
      clearInterval(worker);
    }
  }, 30_000);
});

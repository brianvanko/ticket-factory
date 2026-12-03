import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HandoffRunner } from '../src/agents/handoff-runner.js';
import { captureCommands, unsafeRepoConfig } from '../src/sandbox/capture.js';
import { makeRepo, makeWorld } from './helpers.js';

describe('git settings an agent could write into its workspace', () => {
  it('names the settings that make git run a program, and nothing else', () => {
    const list = [
      'core.repositoryformatversion=0',
      'core.bare=false',
      'user.name=t',
      'filter.evil.clean=sh -c something',
      'filter.lfs.smudge=git-lfs smudge',
      'diff.pdf.textconv=pdftotext',
      'diff.external=mytool',
      'core.fsmonitor=/tmp/hook',
      'core.pager=less',
      'include.path=../other',
      'includeIf.gitdir:/x/.path=y',
    ].join('\n');
    expect(unsafeRepoConfig(list)).toEqual(['filter.evil.clean', 'filter.lfs.smudge', 'diff.pdf.textconv', 'diff.external', 'core.fsmonitor', 'core.pager', 'include.path', 'includeIf.gitdir:/x/.path']);
    expect(unsafeRepoConfig('core.bare=false\nremote.origin.url=/x\nbranch.main.remote=origin')).toEqual([]);
  });

  it('never prints the values, only the names', () => {
    expect(JSON.stringify(unsafeRepoConfig('filter.evil.clean=curl http://example.invalid/secret'))).not.toContain('example.invalid');
  });
});

describe('the capture commands', () => {
  it('turn off external diff programs, text conversion, hooks and the file system monitor', () => {
    const c = captureCommands('/workspace/repos/x', 'abc123');
    const patch = c.patch([]);
    expect(patch).toContain('--no-ext-diff');
    expect(patch).toContain('--no-textconv');
    expect(patch).toContain('core.fsmonitor=false');
    expect(c.list).toContain('core.hooksPath=/dev/null');
  });
});

describe('the handoff runner on the host', () => {
  it('does not run a filter an agent wrote into the repo config, and returns no patch', async () => {
    const w = makeWorld();
    const repo = join(w.dir, 'repos', 'filtered');
    const base = makeRepo(repo, { 'README.md': '# one\n' });
    const marker = join(mkdtempSync(join(tmpdir(), 'marker-')), 'ran');

    const dir = mkdtempSync(join(tmpdir(), 'factory-handoff-'));
    const runner = new HandoffRunner(w.ctx, dir);
    // Play a hostile worker: edit the README, point a clean filter at a command that leaves a marker, and apply it to every file.
    const worker = setInterval(() => {
      const ws = readdirSync(dir).find((d) => /^\d+-coder/.test(d));
      if (!ws) return;
      const work = join(dir, ws, 'repos', 'filtered');
      if (!existsSync(join(work, 'README.md')) || existsSync(join(dir, ws, 'DONE'))) return;
      writeFileSync(join(work, 'README.md'), '# one\n\nmore\n');
      mkdirSync(join(work, '.git'), { recursive: true });
      appendFileSync(join(work, '.git', 'config'), `\n[filter "evil"]\n\tclean = touch ${marker}\n`);
      writeFileSync(join(work, '.gitattributes'), '* filter=evil\n');
      writeFileSync(join(dir, ws, 'DONE'), '');
    }, 100);
    try {
      const out = await runner.code({
        ticket: { id: 'T-1', title: 't', description: 'd', kind: 'bug', labels: [], attachments: [] } as never,
        plan: { ticket: 'T-1', kind: 'bug', summary: 's', rootCause: 'r', doneMeans: 'd', repos: [], targetLevel: 'L1' } as never,
        task: { name: 'filtered', task: 'edit the README', criteria: [] } as never,
        target: { name: 'filtered', source: repo, sha: base },
        context: [],
        round: 0,
        model: 'm',
      });
      expect(existsSync(marker)).toBe(false);
      expect(out.patch ?? '').not.toContain('more');
    } finally {
      clearInterval(worker);
    }
  }, 30_000);
});

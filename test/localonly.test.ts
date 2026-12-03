import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findLocalOnlyReferences } from '../src/localonly.js';

const repo = (files: Record<string, string>, ignore: string, local: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'localonly-'));
  const sh = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  sh('init', '-q');
  writeFileSync(join(dir, '.gitignore'), ignore);
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  sh('add', '-A');
  sh('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'x');
  for (const [f, c] of Object.entries(local)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  return dir;
};

describe('code that only exists in the owner\'s checkout', () => {
  it('finds an ignored folder that tracked code imports', () => {
    const dir = repo({ 'scripts/job.py': 'import os\nfrom archive.signals.news import NewsMonitor\n' }, 'archive/\n', { 'archive/signals/news.py': 'x = 1\n' });
    expect(findLocalOnlyReferences(dir)).toEqual([{ dir: 'archive', hits: ['scripts/job.py:2'] }]);
  });

  it('finds a relative import of an ignored folder in JavaScript', () => {
    const dir = repo({ 'src/app.ts': "import { x } from './private/thing';\n" }, 'private/\n', { 'private/thing.ts': 'export const x = 1;\n' });
    expect(findLocalOnlyReferences(dir).map((r) => r.dir)).toEqual(['private']);
  });

  it('says nothing for an ignored folder nobody imports, or an ignored folder that is not code', () => {
    const dir = repo({ 'scripts/job.py': 'import os\n' }, 'archive/\nnode_modules/\ndata/\n', { 'archive/old.py': 'x = 1\n', 'node_modules/a/index.js': '', 'data/x.csv': '' });
    expect(findLocalOnlyReferences(dir)).toEqual([]);
  });

  it('says nothing when the imported folder is tracked', () => {
    const dir = repo({ 'archive/old.py': 'x = 1\n', 'job.py': 'from archive.old import x\n' }, '', {});
    expect(findLocalOnlyReferences(dir)).toEqual([]);
  });

  it('gives nothing for a folder that is not a repository', () => {
    expect(findLocalOnlyReferences(mkdtempSync(join(tmpdir(), 'notgit-')))).toEqual([]);
  });
});

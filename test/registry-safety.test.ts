import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chooseWorkspace, listProjects, readRegistry, register, unregister } from '../src/projects.js';

const tmp = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'registry-')));
const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
function repo(parent: string, name: string): string {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'x');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'init');
  return realpathSync(dir);
}

describe('the project registry', () => {
  it('a missing file is an empty registry', () => {
    const d = tmp();
    expect(readRegistry(join(d, 'projects.yaml'))).toEqual({});
    expect(listProjects(join(d, 'projects.yaml'))).toEqual([]);
  });

  it('a corrupt file is an error that names the file, and register never overwrites it', () => {
    const d = tmp();
    const file = join(d, 'projects.yaml');
    const bad = 'projects:\n  /a: /w1\n  /b: [unclosed\n';
    writeFileSync(file, bad);
    expect(() => readRegistry(file)).toThrow(new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    expect(() => register('/new/repo', '/new/ws', file)).toThrow(/projects\.yaml/);
    expect(readFileSync(file, 'utf8')).toBe(bad);
  });

  it('writes atomically: no temp file is left behind and the entry is kept', () => {
    const d = tmp();
    const file = join(d, 'projects.yaml');
    register('/r1', '/w1', file);
    register('/r2', '/w2', file);
    expect(Object.keys(readRegistry(file))).toHaveLength(2);
    expect(readdirSync(d)).toEqual(['projects.yaml']);
  });

  it('removes an entry', () => {
    const d = tmp();
    const file = join(d, 'projects.yaml');
    register('/r1', '/w1', file);
    register('/r2', '/w2', file);
    expect(unregister('/r1', file)).toBe(true);
    expect(unregister('/r1', file)).toBe(false);
    expect(listProjects(file).map((p) => p.repo)).toEqual([expect.stringContaining('r2')]);
  });
});

describe('choosing the workspace for a repository that is not registered', () => {
  it('reports the repository so state-writing commands can refuse, instead of silently using the demo', () => {
    const d = tmp();
    const r = repo(d, 'proj');
    const c = chooseWorkspace({ cwd: r, file: join(d, 'projects.yaml') });
    expect(c.source).toBe('none');
    expect((c as { unregistered?: string }).unregistered).toBe(r);
  });

  it('a folder that is not in a git repository has nothing to report', () => {
    const d = tmp();
    const c = chooseWorkspace({ cwd: d, file: join(d, 'projects.yaml') });
    expect(c).toEqual({ source: 'none' });
  });

  it('a git worktree finds the registry entry of its main checkout', () => {
    const d = tmp();
    const main = repo(d, 'proj');
    const ws = join(d, 'ws');
    mkdirSync(ws);
    const file = join(d, 'projects.yaml');
    register(main, ws, file);
    const wt = join(d, 'proj-wt');
    sh(main, 'worktree', 'add', '-q', '-b', 'side', wt);
    const c = chooseWorkspace({ cwd: wt, file });
    expect(c.source).toBe('registry');
    expect((c as { workspace: string }).workspace).toBe(ws);
    expect(existsSync(wt)).toBe(true);
  });
});

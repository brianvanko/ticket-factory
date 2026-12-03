import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEMO_WORKSPACE, loadContext } from '../src/config.js';
import { chooseWorkspace, gitRootOf, projectFor, readRegistry, register } from '../src/projects.js';

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const repo = (): string => {
  const dir = tmp('proj-repo-');
  execFileSync('git', ['-C', dir, 'init', '-q']);
  return dir;
};

const saved = process.env.FACTORY_WORKSPACE;
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_WORKSPACE;
  else process.env.FACTORY_WORKSPACE = saved;
});

describe('the project registry', () => {
  // Changed from "corrupt reads as empty": that let the next `register` overwrite the file and lose every registration (bug hunt, finding 3).
  it('reads a missing file as empty and refuses a corrupt file or a wrong shape, naming the file', () => {
    const dir = tmp('proj-reg-');
    expect(readRegistry(join(dir, 'none.yaml'))).toEqual({});
    writeFileSync(join(dir, 'bad.yaml'), ':\n  - [unclosed');
    expect(() => readRegistry(join(dir, 'bad.yaml'))).toThrow(/bad\.yaml/);
    writeFileSync(join(dir, 'list.yaml'), '- a\n- b\n');
    expect(() => readRegistry(join(dir, 'list.yaml'))).toThrow(/list\.yaml/);
    writeFileSync(join(dir, 'mixed.yaml'), 'projects:\n  /a: /w\n  /b: 3\n');
    expect(readRegistry(join(dir, 'mixed.yaml'))).toEqual({ '/a': '/w' });
  });

  it('finds a repo from a folder inside it, and from a symlink to it', () => {
    const file = join(tmp('proj-reg-'), 'projects.yaml');
    const r = repo();
    const ws = tmp('proj-ws-');
    register(r, ws, file);
    mkdirSync(join(r, 'src', 'deep'), { recursive: true });
    expect(projectFor(join(r, 'src', 'deep'), file)).toEqual({ repo: r, workspace: ws });
    const link = join(tmp('proj-link-'), 'alias');
    symlinkSync(r, link);
    expect(projectFor(link, file)?.workspace).toBe(ws);
    expect(gitRootOf(tmp('proj-plain-'))).toBeNull();
  });

  it('keeps other entries when one is added', () => {
    const file = join(tmp('proj-reg-'), 'projects.yaml');
    const a = repo();
    const b = repo();
    register(a, '/w/a', file);
    register(b, '/w/b', file);
    expect(Object.keys(readRegistry(file))).toHaveLength(2);
  });
});

describe('which workspace a command runs on', () => {
  it('prefers the flag, then the variable, then the registry, then nothing', () => {
    const file = join(tmp('proj-reg-'), 'projects.yaml');
    const r = repo();
    const ws = tmp('proj-ws-');
    register(r, ws, file);
    const other = tmp('proj-other-');
    expect(chooseWorkspace({ flag: other, env: '/env', cwd: r, file })).toEqual({ source: 'flag', workspace: other });
    expect(chooseWorkspace({ env: other, cwd: r, file })).toEqual({ source: 'env', workspace: other });
    expect(chooseWorkspace({ cwd: r, file })).toEqual({ source: 'registry', workspace: ws, repo: r });
    expect(chooseWorkspace({ cwd: tmp('proj-plain-'), file })).toEqual({ source: 'none' });
  });

  it('treats an empty variable as not set', () => {
    const file = join(tmp('proj-reg-'), 'projects.yaml');
    const r = repo();
    const ws = tmp('proj-ws-');
    register(r, ws, file);
    expect(chooseWorkspace({ env: '', cwd: r, file }).source).toBe('registry');
    process.env.FACTORY_WORKSPACE = '';
    expect(loadContext({}).paths.workspace).toBe(DEMO_WORKSPACE);
  });

  it('names the entry when its workspace folder is gone', () => {
    const file = join(tmp('proj-reg-'), 'projects.yaml');
    const r = repo();
    register(r, join(tmp('proj-ws-'), 'missing'), file);
    expect(() => chooseWorkspace({ cwd: r, file })).toThrow(new RegExp(`${r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is registered to .*no longer exists`));
  });

  it('keeps the old behaviour for the variable and the demo', () => {
    delete process.env.FACTORY_WORKSPACE;
    expect(loadContext({}).paths.workspace).toBe(DEMO_WORKSPACE);
    process.env.FACTORY_WORKSPACE = DEMO_WORKSPACE;
    expect(loadContext({}).paths.workspace).toBe(DEMO_WORKSPACE);
  });
});

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { register } from '../src/projects.js';

const bin = join(__dirname, '..', 'bin', 'factory');

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cli-unreg-')));
  const repo = join(home, 'proj');
  mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  writeFileSync(join(repo, 'a.txt'), 'x');
  return { home, repo: realpathSync(repo) };
}

function factory(home: string, cwd: string, args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, HOME: home, FACTORY_HOME: join(home, '.factory'), FACTORY_NO_KEYCHAIN: '1' };
  delete env.FACTORY_WORKSPACE;
  const r = spawnSync('sh', [bin, ...args], { cwd, env, encoding: 'utf8', timeout: 90_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('a repository that has no registry entry', () => {
  it('commands that change state refuse instead of acting on the demo workspace', () => {
    const { home, repo } = setup();
    for (const args of [['halt', 'why'], ['queue', 'add', 'X-1'], ['remember', 'proj', 'a lesson']]) {
      const r = factory(home, repo, args);
      expect(r.code, args.join(' ')).toBe(1);
      expect(r.out).toMatch(/this repository is not set up.*factory init/s);
    }
  });

  it('an explicit workspace is still honoured there', () => {
    const { home, repo } = setup();
    const r = factory(home, repo, ['halt', 'why', '--workspace', join(home, 'nowhere')]);
    expect(r.out).not.toMatch(/is not set up/);
  });

  it('read-only commands still run, with the demo notice', () => {
    const { home, repo } = setup();
    const r = factory(home, repo, ['status']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/built-in demo workspace/);
  });
});

describe('factory projects', () => {
  it('lists and removes registrations', () => {
    const { home, repo } = setup();
    const ws = join(home, 'ws');
    mkdirSync(ws);
    register(repo, ws, join(home, '.factory', 'projects.yaml'));
    const list = factory(home, home, ['projects', 'list']);
    expect(list.code).toBe(0);
    expect(list.out).toContain(repo);
    expect(list.out).toContain(ws);
    const rm = factory(home, home, ['projects', 'remove', repo]);
    expect(rm.code).toBe(0);
    expect(factory(home, home, ['projects', 'list']).out).toMatch(/No projects/);
    expect(factory(home, home, ['projects', 'remove', repo]).code).toBe(1);
  });

  it('a registry entry whose workspace folder is gone says how to recover', () => {
    const { home, repo } = setup();
    register(repo, join(home, 'gone'), join(home, '.factory', 'projects.yaml'));
    const r = factory(home, repo, ['status']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/no longer exists.*factory init.*factory projects remove/s);
  });
});

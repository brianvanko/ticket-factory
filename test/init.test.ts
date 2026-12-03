import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initProject, projectName } from '../src/init.js';
import { projectFor, readRegistry } from '../src/projects.js';
import { addToServiceMap } from '../src/onboard.js';

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const savedHome = process.env.FACTORY_HOME;
let home: string;
let repo: string;
const lines: string[] = [];
const say = (l: string) => lines.push(l);

beforeEach(() => {
  home = tmp('init-home-');
  process.env.FACTORY_HOME = home;
  repo = tmp('init-repo-');
  execFileSync('git', ['-C', repo, 'init', '-q']);
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","scripts":{"test":"node --test"}}\n');
  lines.length = 0;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
});

const seen: { name?: string; target?: string; write?: boolean; check?: boolean; brief?: boolean }[] = [];
// Like the real onboarding, a successful fake puts the repository in the workspace's service map (init now checks that before it says "already set up").
const fakeOnboard = (code = 0) => async (ctx: { paths: { workspace: string } }, o: { target: string; name?: string; write: boolean; check: boolean; brief?: boolean }) => {
  seen.push({ name: o.name, target: o.target, write: o.write, check: o.check, brief: o.brief });
  if (code === 0) addToServiceMap(join(ctx.paths.workspace, 'service-map.yaml'), o.name ?? 'repo', { path: o.target, service: o.name ?? 'repo', consumes: [], commands: {} });
  return code;
};
const deps = (code = 0) => ({ onboard: fakeOnboard(code) as never, load: (w: string) => ({ paths: { workspace: w } }) as never });

describe('factory init', () => {
  it('creates a workspace under the factory home, registers the repo and onboards it, and writes nothing into the repo', async () => {
    const before = readdirSync(repo).sort();
    const r = await initProject({ cwd: repo, check: true }, say, deps());
    expect(r.code).toBe(0);
    const ws = join(home, 'workspaces', basename(repo));
    expect(r.workspace).toBe(ws);
    expect(existsSync(join(ws, 'service-map.yaml'))).toBe(true);
    expect(readRegistry(join(home, 'projects.yaml'))).toEqual({ [repo]: ws });
    expect(seen.at(-1)).toMatchObject({ target: repo, write: true, check: true, brief: true });
    expect(readdirSync(repo).sort()).toEqual(before);
    expect(lines.join('\n')).toContain('outside your repository');
  });

  it('works from a folder inside the repo and finds the repo root', async () => {
    mkdirSync(join(repo, 'src'));
    const r = await initProject({ cwd: join(repo, 'src'), check: false }, say, deps());
    expect(r.code).toBe(0);
    expect(projectFor(repo)?.workspace).toBe(r.workspace);
    expect(seen.at(-1)?.check).toBe(false);
  });

  it('says so and changes nothing when the repo is already set up', async () => {
    const first = await initProject({ cwd: repo, check: true }, say, deps());
    lines.length = 0;
    const n = seen.length;
    const again = await initProject({ cwd: repo, check: true }, say, deps());
    expect(again.code).toBe(0);
    expect(again.workspace).toBe(first.workspace);
    expect(seen).toHaveLength(n);
    expect(lines.join('\n')).toContain('already set up');
  });

  it('refuses outside a git repository', async () => {
    const r = await initProject({ cwd: tmp('init-plain-'), check: true }, say, deps());
    expect(r.code).toBe(1);
    expect(lines.join('\n')).toContain('inside a git repository');
  });

  it('refuses a folder that exists, is not empty and is not a workspace', async () => {
    const dir = join(home, 'workspaces', basename(repo));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'stuff.txt'), 'x');
    const r = await initProject({ cwd: repo, check: true }, say, deps());
    expect(r.code).toBe(1);
    expect(Object.keys(readRegistry(join(home, 'projects.yaml')))).toHaveLength(0);
  });

  it('joins an existing workspace with --workspace instead of creating one', async () => {
    const a = await initProject({ cwd: repo, check: true }, say, deps());
    const other = tmp('init-repo2-');
    execFileSync('git', ['-C', other, 'init', '-q']);
    const b = await initProject({ cwd: other, workspace: a.workspace, check: true }, say, deps());
    expect(b.workspace).toBe(a.workspace);
    expect(Object.values(readRegistry(join(home, 'projects.yaml')))).toEqual([a.workspace, a.workspace]);
    expect(lines.join('\n')).toContain('Joining the existing workspace');
  });

  // Changed from "registers before onboarding": a failed check left the repo registered but empty, and the next run said "already set up" (bug hunt, finding 2).
  it('keeps the workspace, does not register the repo, and says to run init again when the repo checks fail', async () => {
    const r = await initProject({ cwd: repo, check: true }, say, deps(1));
    expect(r.code).toBe(1);
    expect(existsSync(join(r.workspace!, 'service-map.yaml'))).toBe(true);
    expect(projectFor(repo)).toBeNull();
    expect(lines.join('\n')).toContain('run `factory init` again');
  });

  it('turns a folder name into a safe project name', () => {
    expect(projectName('My Repo!')).toBe('My-Repo');
    expect(projectName('  ')).toBe('project');
    expect(projectName('../x')).toBe('x');
  });
});

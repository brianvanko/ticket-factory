import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initProject } from '../src/init.js';
import { projectFor, readRegistry } from '../src/projects.js';
import { addToServiceMap } from '../src/onboard.js';

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const savedHome = process.env.FACTORY_HOME;
let home: string;
let repo: string;
const lines: string[] = [];
const say = (l: string) => lines.push(l);

beforeEach(() => {
  home = tmp('init-fix-home-');
  process.env.FACTORY_HOME = home;
  repo = tmp('init-fix-repo-');
  execFileSync('git', ['-C', repo, 'init', '-q']);
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","scripts":{"test":"node --test"}}\n');
  lines.length = 0;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.FACTORY_HOME;
  else process.env.FACTORY_HOME = savedHome;
});

/** An onboarding that does what the real one does on success: puts the repository in the workspace's service map. */
const onboardTo =
  (code: number, calls: string[] = []) =>
  async (ctx: { paths?: { workspace: string } }, o: { target: string; name?: string }) => {
    calls.push(o.target);
    if (code === 0) addToServiceMap(join(ctx.paths!.workspace, 'service-map.yaml'), o.name ?? 'repo', { path: o.target, service: o.name ?? 'repo', consumes: [], commands: {} });
    return code;
  };
const load = (w: string) => ({ paths: { workspace: w } }) as never;
const deps = (code = 0, calls: string[] = []) => ({ onboard: onboardTo(code, calls) as never, load });

describe('factory init when onboarding fails', () => {
  it('does not register the repository, and a second run reuses the workspace and onboards it', async () => {
    const first = await initProject({ cwd: repo, check: true }, say, deps(1));
    expect(first.code).toBe(1);
    expect(projectFor(repo, join(home, 'projects.yaml'))).toBeNull();
    expect(lines.join('\n')).toMatch(/run `factory init` again/);

    lines.length = 0;
    const calls: string[] = [];
    const second = await initProject({ cwd: repo, check: true }, say, deps(0, calls));
    expect(second.code).toBe(0);
    expect(calls).toEqual([repo]);
    expect(second.workspace).toBe(first.workspace);
    expect(projectFor(repo, join(home, 'projects.yaml'))?.workspace).toBe(first.workspace);
    expect(lines.join('\n')).toMatch(/Reusing the workspace/);
  });

  it('does not reuse a workspace folder that belongs to another repository', async () => {
    const other = tmp('init-fix-other-');
    execFileSync('git', ['-C', other, 'init', '-q']);
    const a = await initProject({ cwd: other, name: basename(repo), check: true }, say, deps(0));
    expect(a.code).toBe(0);
    const b = await initProject({ cwd: repo, check: true }, say, deps(0));
    expect(b.code).toBe(1);
    expect(lines.join('\n')).toMatch(/--name|--workspace/);
  });
});

describe('factory init on a repository that is already registered', () => {
  it('says it is set up when the workspace exists and holds the repository', async () => {
    await initProject({ cwd: repo, check: true }, say, deps(0));
    lines.length = 0;
    const calls: string[] = [];
    const again = await initProject({ cwd: repo, check: true }, say, deps(0, calls));
    expect(again.code).toBe(0);
    expect(calls).toEqual([]);
    expect(lines.join('\n')).toContain('already set up');
  });

  it('repairs a workspace whose service map does not hold the repository', async () => {
    const first = await initProject({ cwd: repo, check: true }, say, deps(0));
    writeFileSync(join(first.workspace!, 'service-map.yaml'), 'repos: {}\n');
    lines.length = 0;
    const calls: string[] = [];
    const again = await initProject({ cwd: repo, check: true }, say, deps(0, calls));
    expect(again.code).toBe(0);
    expect(calls).toEqual([repo]);
    expect(lines.join('\n')).toMatch(/not in its service map/);
  });

  it('recreates a workspace folder that was deleted and keeps the registration', async () => {
    const first = await initProject({ cwd: repo, check: true }, say, deps(0));
    rmSync(first.workspace!, { recursive: true });
    lines.length = 0;
    const calls: string[] = [];
    const again = await initProject({ cwd: repo, check: true }, say, deps(0, calls));
    expect(again.code).toBe(0);
    expect(existsSync(join(first.workspace!, 'service-map.yaml'))).toBe(true);
    expect(readFileSync(join(first.workspace!, 'service-map.yaml'), 'utf8')).toContain('repos:');
    expect(calls).toEqual([repo]);
    expect(readRegistry(join(home, 'projects.yaml'))[repo]).toBe(first.workspace);
    expect(lines.join('\n')).toMatch(/no longer existed|Recreated/);
  });
});

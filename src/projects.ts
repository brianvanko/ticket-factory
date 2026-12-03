import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { factoryHome } from './service/halt.js';

/**
 * The registry of projects: which workspace belongs to which repository. It lets a person run `factory run <ticket>` inside a repo
 * without naming a workspace. It lives in `<factory home>/projects.yaml`, outside every repo, and maps a repo's git root to the
 * workspace folder that holds its settings, hidden cases and state.
 *
 * What a caller must know: a missing file is an empty registry. A file that exists but cannot be read as a registry is an error
 * that names the file, and it is never overwritten, so one typo cannot lose every registration. A path is stored as its real path,
 * so a symlink and the folder it points at are the same project. A git worktree finds the entry of its main checkout.
 */
export const projectsFile = (): string => join(factoryHome(), 'projects.yaml');

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

export function readRegistry(file: string = projectsFile()): Record<string, string> {
  if (!existsSync(file)) return {};
  let doc: unknown;
  try {
    doc = parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file} is not valid YAML (${(err as Error).message.split('\n')[0]}). Fix it by hand, or delete it and run \`factory init\` in each repository again.`);
  }
  if (doc === null || doc === undefined) return {};
  if (typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`${file} must be a YAML mapping with a "projects:" entry.`);
  const projects = (doc as { projects?: unknown }).projects;
  if (projects === null || projects === undefined) return {};
  if (typeof projects !== 'object' || Array.isArray(projects)) throw new Error(`${file} must hold a "projects:" mapping from a repository path to a workspace folder.`);
  return Object.fromEntries(Object.entries(projects as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function writeRegistry(projects: Record<string, string>, file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `# Which workspace belongs to which repository. Written by \`factory init\`; safe to edit.\n${stringify({ projects })}`);
  renameSync(tmp, file);
}

export function register(gitRoot: string, workspace: string, file: string = projectsFile()): void {
  const projects = readRegistry(file);
  projects[real(gitRoot)] = resolve(workspace);
  writeRegistry(projects, file);
}

/** Removes a repository from the registry. Returns false when it was not there. */
export function unregister(gitRoot: string, file: string = projectsFile()): boolean {
  const projects = readRegistry(file);
  const key = [real(gitRoot), resolve(gitRoot)].find((k) => k in projects);
  if (!key) return false;
  delete projects[key];
  writeRegistry(projects, file);
  return true;
}

export interface RegisteredProject {
  repo: string;
  workspace: string;
}

export function listProjects(file: string = projectsFile()): RegisteredProject[] {
  return Object.entries(readRegistry(file)).map(([repo, workspace]) => ({ repo, workspace }));
}

/** The root folder of the git repository that contains `dir`, or null when `dir` is not inside one. */
export function gitRootOf(dir: string): string | null {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const top = r.stdout.trim();
  return top ? real(top) : null;
}

/** The main checkout of the repository around `dir`: the same as the root, except inside a linked git worktree. */
function mainCheckoutOf(dir: string): string | null {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const common = r.stdout.trim();
  if (!common || basename(common) !== '.git') return null;
  return real(dirname(common));
}

/** The registry entry for the repository that contains `dir`, or null. Does not check that the workspace folder still exists. */
export function projectFor(dir: string, file: string = projectsFile()): RegisteredProject | null {
  const root = gitRootOf(dir);
  if (!root) return null;
  const registry = readRegistry(file);
  const own = registry[root];
  if (own) return { repo: root, workspace: own };
  const main = mainCheckoutOf(dir);
  const shared = main && main !== root ? registry[main] : undefined;
  return main && shared ? { repo: main, workspace: shared } : null;
}

/**
 * Which workspace a command runs on. Order: the `--workspace` flag, the `FACTORY_WORKSPACE` variable, the registry entry for the
 * repository around the current folder, then the built-in demo. An empty variable counts as not set. When the folder is inside a git
 * repository that has no entry, `unregistered` names it, so a command that changes state can refuse instead of using the demo.
 */
export type WorkspaceChoice =
  | { source: 'flag' | 'env'; workspace: string }
  | { source: 'registry'; workspace: string; repo: string }
  | { source: 'none'; unregistered?: string };

export function chooseWorkspace(opts: { flag?: string; env?: string; cwd: string; file?: string }): WorkspaceChoice {
  if (opts.flag) return { source: 'flag', workspace: resolve(opts.flag) };
  if (opts.env?.trim()) return { source: 'env', workspace: resolve(opts.env.trim()) };
  const hit = projectFor(opts.cwd, opts.file);
  if (!hit) {
    const root = gitRootOf(opts.cwd);
    return root ? { source: 'none', unregistered: root } : { source: 'none' };
  }
  if (!existsSync(hit.workspace)) {
    throw new Error(`${hit.repo} is registered to ${hit.workspace}, which no longer exists. Run \`factory init\` in the repo to recreate it, or \`factory projects remove ${hit.repo}\` to forget it.`);
  }
  return { source: 'registry', workspace: hit.workspace, repo: hit.repo };
}

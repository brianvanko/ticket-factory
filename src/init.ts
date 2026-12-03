import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { loadContext, type Context } from './config.js';
import { onboardRepo, type OnboardOptions } from './onboard-run.js';
import { gitRootOf, projectFor, readRegistry, register } from './projects.js';
import { factoryHome } from './service/halt.js';
import { initWorkspace } from './workspace.js';

export const INIT_USAGE = `usage: factory init [--name NAME] [--workspace DIR] [--no-check]

Run it inside a git repository. It creates a workspace for the repository, registers the repository, looks at it, and runs its
install and test commands in a container. It writes nothing into the repository.

  --name NAME       the name the repository goes by (default: its folder name)
  --workspace DIR   use this workspace folder instead of creating one (it may already hold other repositories)
  --no-check        skip running the repository's commands`;

export interface InitDeps {
  onboard?: (ctx: Context, opts: OnboardOptions, say: (line: string) => void) => Promise<number>;
  load?: (workspace: string) => Context;
}

export interface InitResult {
  code: number;
  /** The workspace the repository belongs to, when there is one. */
  workspace?: string;
  ctx?: Context;
  /** The name the repository has in the service map, when init set it up. */
  name?: string;
}

/** A folder name that is safe as a workspace name and a repository name. */
export function projectName(raw: string): string {
  const name = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return name || 'project';
}

const nonEmpty = (dir: string): boolean => existsSync(dir) && readdirSync(dir).length > 0;

/** Whether the workspace's service map already holds the repository at `root`. A map that cannot be read counts as not holding it. */
function inServiceMap(workspace: string, root: string): boolean {
  try {
    const doc = parse(readFileSync(join(workspace, 'service-map.yaml'), 'utf8')) as { repos?: Record<string, { path?: string }> } | null;
    return Object.values(doc?.repos ?? {}).some((r) => typeof r?.path === 'string' && resolve(workspace, r.path) === root);
  } catch {
    return false;
  }
}

/**
 * `factory init`: one command to start using the factory on the repository around `cwd`.
 *
 * What a caller must know: it writes only under the factory home (the workspace and the registry), never into the repository. The
 * repository is registered only after it has been onboarded, so a failed check leaves a workspace but no registration, and running
 * `factory init` again reuses that workspace. A repository that is registered and complete is left alone and reported. A registered
 * repository whose workspace folder was deleted, or whose service map lost it, is repaired by running the onboarding again.
 */
export async function initProject(
  opts: { cwd: string; name?: string; workspace?: string; check: boolean },
  say: (line: string) => void,
  deps: InitDeps = {},
): Promise<InitResult> {
  const root = gitRootOf(opts.cwd);
  if (!root) {
    say('factory init: run it inside a git repository.');
    return { code: 1 };
  }
  const name = projectName(opts.name ?? basename(root));
  const load = deps.load ?? ((w: string) => loadContext({ workspace: w }));
  const onboard = async (dir: string): Promise<InitResult> => {
    const ctx = load(dir);
    const code = await (deps.onboard ?? onboardRepo)(ctx, { target: root, name, check: opts.check, write: true, command: 'add', brief: true }, say);
    if (code !== 0) {
      say('');
      say(`The workspace is ready at ${dir}, but ${name} is not in its service map and is not registered. Fix what failed above, then run \`factory init\` again. It reuses this workspace. Add \`--no-check\` to skip the repository's commands.`);
      return { code, workspace: dir, ctx, name };
    }
    register(root, dir);
    say(`Registered ${root}.`);
    return { code: 0, workspace: dir, ctx, name };
  };

  const known = projectFor(root);
  if (known) {
    if (!existsSync(known.workspace)) {
      say(`The workspace ${known.workspace} no longer existed. Recreating it.`);
      initWorkspace(known.workspace);
      return onboard(known.workspace);
    }
    if (!inServiceMap(known.workspace, root)) {
      say(`${root} is registered, but it is not in its service map (${known.workspace}). Onboarding it again.`);
      return onboard(known.workspace);
    }
    say(`${root} is already set up. Its workspace is ${known.workspace}.`);
    say(`Next: put a ticket in a file and run \`factory run <ticket.json>\` here.`);
    return { code: 0, workspace: known.workspace };
  }

  const dir = opts.workspace ? resolve(opts.workspace) : join(factoryHome(), 'workspaces', name);
  const isWorkspace = existsSync(join(dir, 'service-map.yaml'));
  const ownedByAnother = Object.entries(readRegistry()).some(([repo, ws]) => ws === dir && repo !== root);
  if (opts.workspace && isWorkspace) say(`Joining the existing workspace ${dir}.`);
  else if (isWorkspace && !ownedByAnother) say(`Reusing the workspace ${dir} left by an earlier run.`);
  else {
    if (nonEmpty(dir)) {
      say(`${dir} already exists${isWorkspace ? ' and belongs to another repository' : ' and is not a workspace'}. Pick another folder with --workspace, or another --name.`);
      return { code: 1 };
    }
    initWorkspace(dir);
    say(`Created workspace ${dir}. It keeps this project's settings, hidden test cases and run history outside your repository.`);
  }
  return onboard(dir);
}

export function initNextSteps(workspace: string, repo = '<repo>'): string {
  return [
    '',
    'Next:',
    '  1. Write a ticket as a JSON file: {"id": "BUG-1", "kind": "bug", "title": "...", "description": "...", "labels": ["factory"]}',
    '  2. Run it from this repository: factory run BUG-1.json',
    `  3. Optional, once the repo has a stack: run \`factory discover ${repo}\` to draft hidden cases for you to review. Nothing runs until you approve them.`,
    `Your workspace is ${workspace}. Run \`factory doctor\` to check Docker and your credentials.`,
  ].join('\n');
}

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stringify } from 'yaml';
import type { Context } from './config.js';
import { addToServiceMap, checkBaseline, detectRepo, gitFacts, parseServiceMapForAdd, serviceMapEntry } from './onboard.js';

export interface OnboardOptions {
  /** The repository's root folder. */
  target: string;
  name?: string;
  /** Run the repo's install, level 0 and level 1 commands in a container. */
  check: boolean;
  /** Put the repo in the workspace's service map. */
  write: boolean;
  /** With `add`: register even when the repo's own checks fail. */
  force?: boolean;
  /** `add` refuses to register a repo whose checks fail; `onboard` only prints. */
  command: 'add' | 'onboard';
  /** Skip the service map listing, the optional-check tips and the next-step line. `factory init` prints its own summary. */
  brief?: boolean;
}

/**
 * Looks at one repository, optionally runs its checks, and optionally adds it to the workspace's service map. Returns the exit code.
 * `factory add`, `factory onboard` and `factory init` all go through here.
 */
export async function onboardRepo(ctx: Context, opts: OnboardOptions, say: (line: string) => void): Promise<number> {
  const repoDir = resolve(opts.target);
  if (!existsSync(join(repoDir, '.git'))) throw new Error(`${repoDir} is not a git repository root`);
  const d = detectRepo(repoDir, opts.name);
  // Refuse before the slow container check if the service map cannot take the entry.
  if (opts.write) parseServiceMapForAdd(join(ctx.paths.workspace, 'service-map.yaml'), d.name);
  Object.assign(d, await gitFacts(repoDir));
  say(`${d.name}: ${d.ecosystem}${d.toolchain ? ` (toolchain image: docker/${d.toolchain})` : d.ecosystem === 'node' ? ' (the default Node image)' : ''}, branch ${d.defaultBranch}${d.github ? `, GitHub ${d.github}` : ''}`);
  say(`  install: ${d.commands.install}\n  level 0: ${d.commands.l0}\n  level 1: ${d.commands.l1}`);
  for (const n of d.notes) say(`  note: ${n}`);
  let failed = d.ecosystem === 'unknown';
  if (opts.check) {
    if (d.ecosystem === 'unknown') throw new Error('nothing to check: the ecosystem is not recognised');
    for (const r of await checkBaseline(ctx, d, repoDir, (l) => say(`  running ${l}`))) {
      say(r.notConfigured ? `  ${r.step}: NOT CONFIGURED: the repo has no such check, so this level will not be reached until it has one` : `  ${r.step}: ${r.exitCode === 0 ? 'ok' : `FAILED (exit ${r.exitCode})`} in ${r.seconds}s`);
      if (r.exitCode !== 0) {
        failed = true;
        say(r.tail.split('\n').map((l) => `      ${l}`).join('\n'));
      }
    }
  } else say('  (not run; add --check to try these commands in a container)');
  const entry = serviceMapEntry(d, repoDir, ctx.paths.workspace);
  if (!opts.brief) say(`\nService map entry:\n${stringify({ repos: { [d.name]: entry } }).replace(/^/gm, '  ')}`);
  if (opts.write && opts.command === 'add' && failed && !opts.force) {
    say(`\nNot added: the repo's own checks do not pass yet (see above), so the factory could not prove any change to it. Fix the commands first (for a Node install that needs a native build, try \`npm install --ignore-scripts\`), or add it anyway with --force.`);
    return 1;
  }
  if (opts.write) {
    addToServiceMap(join(ctx.paths.workspace, 'service-map.yaml'), d.name, entry);
    say(`Added ${d.name} to ${join(ctx.paths.workspace, 'service-map.yaml')}. Review and commit it in the workspace repo.`);
  } else say('Add --write to put this in the workspace service map.');
  if (d.ecosystem === 'node' && !opts.brief) {
    say(`Optional, advisory (JS/TS): to flag unused packages and guards that this repo's changes introduce, add under \`commands:\` in the service map\n    unused: npx --yes knip --no-exit-code --no-progress --reporter json > "$FACTORY_UNUSED_OUT"\n  (see docs/runbook.md, "Unused code and dependencies"). Nothing is written for you.`);
  }
  if ((d.ecosystem === 'node' || d.ecosystem === 'python') && !opts.brief) {
    say(`Optional, advisory (no account needed): to flag a weakness in the code that this repo's changes introduce, add under \`commands:\` in the service map\n    sast: semgrep scan --config p/default --json --quiet --metrics=off . > "$FACTORY_SAST_OUT"\n  (Semgrep OSS, no account. The rules download needs the network. Python toolchain: put \`python -m pip install -q semgrep &&\` before it. A repo with no Python in its toolchain, such as the shared Node image: name a pinned tool image in the workspace config, \`verification: { sast: { image: semgrep/semgrep:<version> } }\`.)`);
  }
  if (!opts.brief) say(`Next: factory --workspace ${ctx.paths.workspace} run <ticket> works at levels 0 to 2 now. To prove behaviour (levels 3 and 4) the repo needs a stack, a profile and journeys: \`factory discover ${d.name}\` proposes them, and drafts hidden cases for you to review.`);
  return failed ? 1 : 0;
}

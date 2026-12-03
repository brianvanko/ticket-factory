import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { configSet, effective, readLayers, type ConfigPlace } from './config-cmd.js';
import { DEFAULTS_TEMPLATE } from './defaults.js';
import type { DoctorLine } from './doctor.js';
import type { Prompter } from './prompter.js';
import { whereSecrets, type Keychain, type SecretSource } from './secrets.js';

/**
 * `factory setup`: one guided command that takes a new machine to a working state. It checks the tools, creates the shared defaults
 * file, asks where tickets live, stores the tokens the chosen adapters need, and offers to set up the repository you are in.
 *
 * What a caller must know: it is safe to run again. It prints one plain line per result and changes nothing that is already in place.
 * A token is read with hidden input, goes straight to the keychain and is never printed, logged or written to a file. With no
 * terminal, or with `nonInteractive`, it never prompts and only reports what is missing. With `yes` it keeps the defaults and asks only
 * for the tokens, which have no default. The exit code is 1 only when a required
 * tool is missing. A missing token is reported, not failed, so an install script can run it.
 */
export interface SetupOptions {
  yes: boolean;
  nonInteractive: boolean;
  figma: boolean;
}

export interface ToolResult {
  name: string;
  ok: boolean;
  detail: string;
  /** What to do when it is not ok. */
  fix: string;
}

export interface SetupDeps {
  say: (line: string) => void;
  env: NodeJS.ProcessEnv;
  platform: string;
  /** The engine folder and the defaults file. Setup only ever writes the defaults file. */
  place: Pick<ConfigPlace, 'root' | 'defaultsFile'>;
  keychain: Keychain;
  sources: SecretSource[];
  prompter: Prompter;
  /** True when a person can answer: a terminal, and not `--non-interactive`. */
  interactive: boolean;
  tools: () => Promise<ToolResult[]>;
  cwd: string;
  gitRoot: (dir: string) => string | null;
  isRegistered: (dir: string) => boolean;
  runInit: () => Promise<number>;
  /** The environment lines to finish with. Empty when no project workspace applies yet. */
  finalDoctor: () => Promise<DoctorLine[]>;
}

const HELP: Record<string, string> = {
  ANTHROPIC_API_KEY: 'Create a key at https://console.anthropic.com/settings/keys and give it its own spend limit.',
  GITHUB_TOKEN: 'Create a fine-grained token at https://github.com/settings/personal-access-tokens/new. Pick only the repositories the factory works on. Grant read and write on Contents, Pull requests and Commit statuses, and read on Metadata.',
  JIRA_EMAIL: 'Use the email address of the Atlassian account that owns the API token.',
  JIRA_API_TOKEN: 'Create a token at https://id.atlassian.com/manage-profile/security/api-tokens.',
  FIGMA_TOKEN: 'Create a personal access token with read-only scope in Figma, under Settings and Security: https://www.figma.com/settings.',
};

const ok = (s: string): string => ` ok   ${s}`;
const todo = (s: string): string => `todo ${s}`;
const fail = (s: string): string => `FAIL ${s}`;

function adaptersOf(place: Pick<ConfigPlace, 'root' | 'defaultsFile'>): { tracker: string; codehost: string; jiraBaseUrl?: string; jiraProject?: string } {
  return (effective(readLayers(place)) as { adapters: { tracker: string; codehost: string; jiraBaseUrl?: string; jiraProject?: string } }).adapters;
}

/** The tokens the chosen adapters need. The model key always; the rest only when the setting that uses it is on. */
export function neededSecrets(adapters: { tracker: string; codehost: string }, figma: boolean): string[] {
  return [
    'ANTHROPIC_API_KEY',
    ...(adapters.codehost === 'github' ? ['GITHUB_TOKEN'] : []),
    ...(adapters.tracker === 'jira' ? ['JIRA_EMAIL', 'JIRA_API_TOKEN'] : []),
    ...(figma ? ['FIGMA_TOKEN'] : []),
  ];
}

export async function runSetup(opts: SetupOptions, deps: SetupDeps): Promise<number> {
  const { say, prompter } = deps;
  const can = deps.interactive && !opts.nonInteractive;
  let exit = 0;

  // 1. The tools the factory runs on.
  for (const t of await deps.tools()) {
    if (t.ok) say(ok(`${t.name}: ${t.detail}`));
    else {
      say(fail(`${t.name}: ${t.detail}`));
      say(`     Fix: ${t.fix}`);
      exit = 1;
    }
  }

  // 2. The defaults file every workspace on this machine starts from.
  if (existsSync(deps.place.defaultsFile)) say(ok(`defaults file: ${deps.place.defaultsFile}`));
  else {
    mkdirSync(dirname(deps.place.defaultsFile), { recursive: true });
    writeFileSync(deps.place.defaultsFile, DEFAULTS_TEMPLATE);
    say(ok(`defaults file: created ${deps.place.defaultsFile}`));
  }

  // 3. Where tickets live. Asked only when a person can answer. With --yes the defaults stand and nothing is asked.
  let adapters = adaptersOf(deps.place);
  if (can && !opts.yes) {
    const answer = (await prompter.ask('Where do your tickets live? Type file or jira.', adapters.tracker)).toLowerCase();
    if (answer !== 'file' && answer !== 'jira') say(todo(`"${answer}" is not file or jira, so the tracker stays ${adapters.tracker}.`));
    else if (answer !== adapters.tracker) {
      configSet(deps.place, 'adapters.tracker', answer, 'global');
      say(ok(`tracker: ${answer}`));
    }
    adapters = adaptersOf(deps.place);
    if (adapters.tracker === 'jira') {
      const url = (await prompter.ask('Your Jira site address, for example https://your-team.atlassian.net', adapters.jiraBaseUrl)).replace(/\/+$/, '');
      if (/^https:\/\/[^\s/]+$/.test(url)) {
        if (url !== adapters.jiraBaseUrl) configSet(deps.place, 'adapters.jiraBaseUrl', url, 'global');
        say(ok(`Jira site: ${url}`));
      } else if (url) say(todo(`"${url}" is not an https address, so the Jira site was not changed.`));
      const project = (await prompter.ask('The Jira project key where the factory writes tickets, for example PROJ. Press Enter to skip.', adapters.jiraProject)).toUpperCase();
      if (/^[A-Z][A-Z0-9_]+$/.test(project)) {
        if (project !== adapters.jiraProject) configSet(deps.place, 'adapters.jiraProject', project, 'global');
        say(ok(`Jira project: ${project}`));
      }
      say(todo('Say who may start work from Jira with: factory config set adapters.jiraOwners \'["<account id>"]\' --global'));
      adapters = adaptersOf(deps.place);
    }
  } else {
    say(ok(`tracker: ${adapters.tracker}, code host: ${adapters.codehost}. Change them with: factory config set adapters.tracker jira --global`));
  }

  // 4. The tokens those adapters need.
  const found = whereSecrets(deps.env, deps.keychain, deps.sources);
  for (const name of neededSecrets(adapters, opts.figma)) {
    if (found[name] && found[name] !== '-') {
      say(ok(`${name}: found ${found[name]}`));
      continue;
    }
    say(todo(`${name} is not set. ${HELP[name] ?? ''}`.trim()));
    if (deps.platform !== 'darwin') {
      // A server has no keychain, so `factory secrets set` cannot work. Name the places that do, whether or not a person is here.
      say(`     This machine has no keychain. Set ${name} in the environment, or put it in a file called ${name} inside a folder that FACTORY_SECRETS_DIR names, readable only by the factory's user (chmod 600). On AWS, use Parameter Store: see docs/cloud.md.`);
      continue;
    }
    if (!can) {
      say(`     Store it with: factory secrets set ${name}`);
      continue;
    }
    const value = (await prompter.askHidden(`${name} (press Enter to skip): `)).trim();
    if (!value) {
      say(`     Skipped. Store it later with: factory secrets set ${name}`);
      continue;
    }
    try {
      deps.keychain.set(name, value);
      say(ok(`${name}: stored in the keychain`));
    } catch (e) {
      say(fail(`${name}: ${(e as Error).message.replace(value, '***')}`));
    }
  }

  // 5. The repository you are in.
  const root = deps.gitRoot(deps.cwd);
  let registered = false;
  if (root && resolve(root) === resolve(deps.place.root)) {
    // The engine's own checkout is where a server's setup runs from. It is not a project to set up.
    say(ok('this folder is the factory engine, not a project; run `factory init` inside a project\'s folder'));
  } else if (root && deps.isRegistered(deps.cwd)) {
    registered = true;
    say(ok(`this repository is set up: ${root}`));
  } else if (root) {
    if (can && !opts.yes && (await prompter.confirm(`Set up ${root} with factory init now?`, false))) {
      const code = await deps.runInit();
      registered = code === 0;
      if (code !== 0) say(fail('factory init did not finish. Run it again from this folder after fixing what it reported.'));
    } else say(todo('Run `factory init` in this folder to set up this repository.'));
  }

  // 6. The environment, then what to do next.
  for (const l of await deps.finalDoctor()) say(l.ok ? ok(`${l.check}: ${l.detail}`) : fail(`${l.check}: ${l.detail}`));
  say('');
  say(registered ? 'Next: write a ticket file and run `factory run <ticket.json>`.' : 'Next: open a project folder and run `factory init`.');
  return exit;
}

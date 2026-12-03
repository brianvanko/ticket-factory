import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

/**
 * Settings that every workspace on this machine shares: the tracker and its address, the models, the budgets, the sandbox size.
 * They live in one file, `~/.factory/defaults.yaml` (or the file `FACTORY_DEFAULTS` names), so a new workspace needs only what is
 * different about its projects. Layers, lowest first: the engine's own factory.config.yaml, this file, the workspace's file.
 * Objects merge key by key; a list or a value in a higher layer replaces the lower one.
 */
export function defaultsFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  if (env.FACTORY_DEFAULTS) return env.FACTORY_DEFAULTS;
  // Next to the project registry and the kill switch. On a server the service runs with FACTORY_HOME set and its user's own home
  // folder hidden from it, so a file under the home folder would be written by `factory setup` and never read by the service.
  const base = env.FACTORY_HOME?.trim() ? env.FACTORY_HOME : join(home, '.factory');
  return join(base, 'defaults.yaml');
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (!isObj(base) || !isObj(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

/** The parsed defaults file, or `{}` when there is none. A file that is not a mapping is an error, never silently ignored. */
export function readDefaults(file: string = defaultsFile()): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file} is not valid YAML: ${(err as Error).message.split('\n')[0]}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (!isObj(parsed)) throw new Error(`${file} must be a YAML mapping of settings`);
  return parsed;
}

/** What `factory defaults init` writes: the settings people most often share across workspaces, commented. */
export const DEFAULTS_TEMPLATE = `# Settings shared by every factory workspace on this machine. A workspace's own factory.config.yaml overrides anything here.
# Edit this once; new workspaces start from it. Secrets never go in this file (use \`factory secrets set NAME\`).

adapters:
  tracker: file            # file | jira
  codehost: github         # local | github
  # jiraBaseUrl: https://YOUR-ORG.atlassian.net
  # jiraOwners: ["<atlassian account id>"]   # who may file work for the factory

models:
  investigator: claude-opus-5-5
  coder: claude-sonnet-5-5
  reviewer: claude-opus-5-5   # keep the reviewer on a different model from the coder

budgets:
  perTicketUsd: 5
  dailyUsd: 50

# agent:
#   cpus: 2
#   memory: 3g
`;

/**
 * Command-line arguments: `--flag value`, `--flag=value`, `--` to end the flags, and an error for a flag the command does not know.
 *
 * What a caller must know: whether a flag takes a value is decided by its name alone (SWITCHES or VALUE_FLAGS), so the command can
 * come before or after its flags. A typo is an error and never a silent default: `--runnr fake:x` must not start real agents.
 * A flag that takes a value and gets none is an error. A switch never takes a value, so `--where budgets` reads `budgets` as an argument.
 */
export interface Args {
  positional: string[];
  flags: Record<string, string | true>;
  multi: Record<string, string[]>;
  /** Flag names that are neither a switch nor a value flag. Checked against the command by `checkFlags`. */
  unknown: string[];
}

/** Flags that stand alone. */
export const SWITCHES = new Set([
  'help', 'where', 'json', 'global', 'yes', 'non-interactive', 'dry-run', 'figma', 'force', 'once', 'all', 'verbose', 'no-check', 'no-cache',
  'check', 'write', 'apply', 'github-alerts', 'osv', 'offline', 'choices', 'from-explore', 'sandbox', 'stack', 'alert', 'bump',
]);

/** Flags that take one value. `repo` and `advisory` may repeat. */
export const VALUE_FLAGS = new Set([
  'workspace', 'out', 'plan', 'repo', 'advisory', 'kind', 'request', 'runner', 'budget', 'name', 'project', 'as', 'proposal', 'cases', 'only',
  'timeout', 'since', 'proposal-days', 'expires', 'owner', 'height', 'width', 'platform', 'commit', 'date', 'license',
]);

/** Flags every command accepts: the workspace, help, and the settings that apply to any run of agents. */
const COMMON = ['workspace', 'help', 'budget', 'runner', 'no-cache'];

/** The flags each command reads, besides the common ones. A command that is not listed accepts only the common flags. */
export const COMMAND_FLAGS: Record<string, string[]> = {
  primitives: ['json'],
  trace: ['verbose'],
  watch: ['once', 'timeout'],
  summary: ['json', 'since'],
  evidence: ['dry-run'],
  outcomes: ['offline'],
  verify: ['advisory', 'bump', 'kind', 'out', 'plan', 'repo', 'request'],
  republish: ['force'],
  approve: ['as'],
  discover: ['out', 'proposal'],
  maintain: ['out'],
  acceptance: ['from-explore'],
  scan: ['github-alerts', 'json', 'osv'],
  backtest: ['cases', 'only'],
  campaign: ['force'],
  ticket: ['project'],
  add: ['check', 'force', 'name', 'no-check', 'write'],
  onboard: ['check', 'force', 'name', 'no-check', 'write'],
  init: ['name', 'no-check'],
  setup: ['yes', 'non-interactive', 'figma'],
  config: ['where', 'json', 'global'],
  serve: ['once'],
  halt: ['all'],
  unhalt: ['all'],
  memory: ['apply', 'proposal-days'],
  remember: ['expires', 'owner'],
  backup: ['out'],
  restore: ['force'],
  service: ['platform'],
  health: ['alert'],
  design: ['height', 'width'],
  playbooks: ['choices'],
  skills: ['commit', 'date', 'license', 'repo'],
  doctor: ['sandbox', 'stack'],
  projects: [],
};

export function parseArgs(argv: string[]): Args {
  const out: Args = { positional: [], flags: {}, multi: {}, unknown: [] };
  let ended = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (ended || !a.startsWith('--')) {
      out.positional.push(a);
      continue;
    }
    if (a === '--') {
      ended = true;
      continue;
    }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    if (SWITCHES.has(name)) {
      if (inline !== undefined) throw new Error(`--${name} does not take a value`);
      out.flags[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      const next = argv[i + 1];
      let value = inline;
      if (value === undefined) {
        if (next === undefined || next.startsWith('--')) throw new Error(`--${name} needs a value`);
        value = next;
        i++;
      }
      out.flags[name] = value;
      (out.multi[name] ??= []).push(value);
    } else {
      out.unknown.push(name);
      out.flags[name] = true;
    }
  }
  return out;
}

/** Throws for a flag the command does not know. The error names the flag and the command, and suggests the closest known flag. */
export function checkFlags(args: Args, command: string | undefined): void {
  const known = new Set([...COMMON, ...(command ? (COMMAND_FLAGS[command] ?? []) : [])]);
  const bad = [...new Set([...args.unknown, ...Object.keys(args.flags).filter((f) => !known.has(f))])];
  if (bad.length === 0) return;
  const name = bad[0]!;
  const near = [...known].find((k) => k.startsWith(name.slice(0, 3)) || name.startsWith(k.slice(0, 3)));
  throw new Error(`unknown flag --${name}${command ? ` for \`${command}\`` : ''}${near ? `. Did you mean --${near}?` : ''}`);
}

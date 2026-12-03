import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Where the factory's credentials live. Lookup order for a name: the environment, then the macOS keychain (generic password,
 * service `factory`, account = the name). The keychain keeps tokens out of shell profiles and launchd plists.
 *
 * Only names on KNOWN are ever read or written, so a typo or a hostile config cannot make the factory read some other
 * keychain item. Values are never printed, logged or put on a command line: they go to `security` on standard input.
 */
export const KNOWN_SECRETS = ['ANTHROPIC_API_KEY', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'GITHUB_TOKEN', 'FACTORY_WEBHOOK_SECRET', 'FACTORY_ALERT_WEBHOOK', 'FIGMA_TOKEN', 'LOGROCKET_TOKEN', 'GROUNDCOVER_TOKEN', 'ATLASSIAN_MCP_TOKEN'] as const;
export type SecretName = (typeof KNOWN_SECRETS)[number];

const SERVICE = 'factory';
export const isKnown = (name: string): name is SecretName => (KNOWN_SECRETS as readonly string[]).includes(name);

export interface Keychain {
  get(name: string): string | undefined;
  set(name: string, value: string): void;
  remove(name: string): boolean;
  has(name: string): boolean;
}

/** The macOS keychain through the `security` tool. Every method is a no-op or `undefined` elsewhere. */
export class MacKeychain implements Keychain {
  constructor(private readonly platform: string = process.platform) {}
  private get on(): boolean {
    return this.platform === 'darwin';
  }
  get(name: string): string | undefined {
    if (!this.on || !isKnown(name)) return undefined;
    const r = spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.replace(/\n$/, '') : undefined;
  }
  has(name: string): boolean {
    if (!this.on || !isKnown(name)) return false;
    return spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', name], { encoding: 'utf8' }).status === 0;
  }
  set(name: string, value: string): void {
    if (!this.on) {
      throw new Error(
        'the keychain is only available on macOS. On this machine set the environment variable, or put the value in a file called ' +
          `${name} in a folder that FACTORY_SECRETS_DIR names (chmod 600 the file and chmod 700 the folder). See docs/cloud.md.`,
      );
    }
    if (!isKnown(name)) throw new Error(`${name} is not a name the factory uses (${KNOWN_SECRETS.join(', ')})`);
    if (!value || /[\r\n\0]/.test(value)) throw new Error('a secret must be one non-empty line');
    // `security -i` reads commands from standard input, so the value never appears in the process list.
    const quoted = `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    const r = spawnSync('security', ['-i'], { input: `add-generic-password -U -s ${SERVICE} -a ${name} -w ${quoted}\n`, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`could not write ${name} to the keychain: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  }
  remove(name: string): boolean {
    if (!this.on || !isKnown(name)) return false;
    return spawnSync('security', ['delete-generic-password', '-s', SERVICE, '-a', name], { encoding: 'utf8' }).status === 0;
  }
}

/** A keychain that holds nothing. `FACTORY_NO_KEYCHAIN=1` selects it, so a test or a child process never touches the real one. */
export class NoKeychain implements Keychain {
  get(): undefined {
    return undefined;
  }
  has(): boolean {
    return false;
  }
  set(): void {
    throw new Error('the keychain is switched off (FACTORY_NO_KEYCHAIN is set)');
  }
  remove(): boolean {
    return false;
  }
}

/** The keychain this process uses: none when `FACTORY_NO_KEYCHAIN` is set to something other than empty or 0, else the macOS one. */
export function defaultKeychain(env: NodeJS.ProcessEnv = process.env): Keychain {
  const off = env.FACTORY_NO_KEYCHAIN?.trim();
  return off && off !== '0' ? new NoKeychain() : new MacKeychain();
}

/** One secret: the environment wins, so a CI job or a test can override the keychain. */
export function secret(name: string, env: NodeJS.ProcessEnv = process.env, keychain: Keychain = defaultKeychain(env)): string | undefined {
  return env[name] || keychain.get(name) || undefined;
}

/**
 * Fills in any known name missing from `env`: from the keychain, then from the other sources. Returns the names it filled
 * (never the values). Sources are read only for a name that is still missing, so a machine with none configured does no work.
 */
export function loadSecrets(
  env: NodeJS.ProcessEnv = process.env,
  keychain: Keychain = defaultKeychain(env),
  sources: SecretSource[] = configuredSources(env),
  // Only the real process environment is remembered, so a test that fills its own object leaves nothing behind.
  loaded: Record<string, string> = env === process.env ? LOADED_FROM : {},
): string[] {
  const filled: string[] = [];
  for (const name of KNOWN_SECRETS) {
    if (env[name]) continue;
    // An empty value is a missing value: it must not stop the later sources from being asked.
    const fromKeychain = keychain.get(name) || undefined;
    let origin = fromKeychain ? KEYCHAIN_LABEL : undefined;
    let v = fromKeychain;
    if (!v) {
      for (const s of sources) {
        const got = s.get(name);
        if (got) {
          v = got;
          origin = s.label;
          break;
        }
      }
    }
    if (v && origin) {
      env[name] = v;
      loaded[name] = origin;
      filled.push(name);
    }
  }
  return filled;
}

const KEYCHAIN_LABEL = 'in the keychain';

/** Where `loadSecrets` found each value it put in this process's environment. Names only, never values. */
export const LOADED_FROM: Record<string, string> = {};

/**
 * Where a credential can come from besides the environment and the macOS keychain. These are for a machine that is not a Mac:
 * a mounted secrets folder (Docker, Kubernetes and most hosts give secrets as files) and AWS Systems Manager Parameter Store.
 * Both read only the names on KNOWN, and a value never reaches a log, a message or a command line.
 */
export interface SecretSource {
  /** Short name for `factory secrets list` and the doctor. */
  readonly label: string;
  get(name: string): string | undefined;
  /** One plain line saying why the source could not be read at all, once it has been tried. Absent when it works or was not tried. */
  readonly problem?: string;
}

/** One file per secret, named after it, in a folder (`/run/secrets/GITHUB_TOKEN`). A trailing newline is dropped. */
export class FileSecrets implements SecretSource {
  readonly label: string;
  constructor(private readonly dir: string) {
    this.label = `files in ${dir}`;
  }
  get(name: string): string | undefined {
    if (!isKnown(name)) return undefined;
    try {
      const v = readFileSync(join(this.dir, name), 'utf8').replace(/\r?\n$/, '');
      return v && !/[\r\n\0]/.test(v) ? v : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Runs a command and returns its output, or undefined if it failed. Injected so the tests never start a process. */
export type CommandRunner = (cmd: string, args: string[]) => string | undefined;

const realRunner: CommandRunner = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000 });
  return r.status === 0 ? r.stdout : undefined;
};

/**
 * SecureString parameters under one path (`/factory/prod/ANTHROPIC_API_KEY`), read with the `aws` CLI and the machine's own
 * role. The role needs `ssm:GetParameter` on that path and `kms:Decrypt`; no access key belongs in the factory's environment.
 */
export class SsmSecrets implements SecretSource {
  readonly label: string;
  constructor(
    private readonly path: string,
    private readonly region?: string,
    private readonly runner: CommandRunner = realRunner,
  ) {
    this.label = `AWS SSM ${path}`;
  }
  private values: Map<string, string> | undefined;
  private failure: string | undefined;

  /** All the known names are fetched with one `aws ssm get-parameters` call (the limit is 10 names, and there are 10 known names). */
  private load(): Map<string, string> {
    if (this.values) return this.values;
    const base = this.path.replace(/\/+$/, '');
    const args = ['ssm', 'get-parameters', '--names', ...KNOWN_SECRETS.map((n) => `${base}/${n}`), '--with-decryption', '--output', 'json'];
    if (this.region) args.push('--region', this.region);
    const out = this.runner('aws', args);
    const map = new Map<string, string>();
    this.values = map;
    if (out === undefined) {
      this.failure = `${this.label} could not be read (the aws command failed or timed out). Continuing without it.`;
      return map;
    }
    try {
      const doc = JSON.parse(out) as { Parameters?: { Name?: string; Value?: string }[] };
      for (const p of doc.Parameters ?? []) {
        const name = p.Name?.slice(p.Name.lastIndexOf('/') + 1);
        const v = p.Value?.replace(/\r?\n$/, '');
        if (name && isKnown(name) && v && v !== 'None' && !/[\r\n\0]/.test(v)) map.set(name, v);
      }
    } catch {
      this.failure = `${this.label} could not be read (the aws command printed something unexpected). Continuing without it.`;
    }
    return map;
  }

  get problem(): string | undefined {
    return this.failure;
  }

  get(name: string): string | undefined {
    if (!isKnown(name)) return undefined;
    return this.load().get(name);
  }
}

/**
 * The sources this process is set up for. `FACTORY_SECRETS_DIR` names a folder of secret files (`/run/secrets` is used when
 * it exists and the variable is not set); `FACTORY_SECRETS_SSM_PATH` names a Parameter Store path.
 */
export function configuredSources(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync, runner?: CommandRunner): SecretSource[] {
  const out: SecretSource[] = [];
  const dir = env.FACTORY_SECRETS_DIR || (exists('/run/secrets') ? '/run/secrets' : '');
  if (dir) out.push(new FileSecrets(dir));
  if (env.FACTORY_SECRETS_SSM_PATH) out.push(new SsmSecrets(env.FACTORY_SECRETS_SSM_PATH, env.AWS_REGION || env.AWS_DEFAULT_REGION, runner));
  return out;
}

/** Where each known name would come from right now, without reading any value into the output. */
export function whereSecrets(env: NodeJS.ProcessEnv, keychain: Keychain, sources: SecretSource[], loaded: Record<string, string> = LOADED_FROM): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of KNOWN_SECRETS) {
    // The places that hold a value, in the order they are tried. A value `loadSecrets` copied into the environment still counts as
    // coming from the place it was copied from, so the environment only counts when a person set the variable.
    const holders: string[] = [];
    if (env[n] && !loaded[n]) holders.push('in the environment');
    if (keychain.has(n)) holders.push(KEYCHAIN_LABEL);
    for (const s of sources) if (s.get(n) !== undefined) holders.push(s.label);
    if (holders.length === 0) {
      out[n] = env[n] ? (loaded[n] ?? 'in the environment') : '-';
      continue;
    }
    // The first holder is in use. The rest are shadowed by it, and saying so makes a stale value easy to find.
    const [used, ...shadowed] = holders;
    const where = env[n] && loaded[n] ? loaded[n]! : used!;
    const rest = shadowed.filter((h) => h !== where).map((h) => (h === KEYCHAIN_LABEL ? 'the keychain' : h));
    out[n] = rest.length ? `${where} (shadows ${rest.join(', ')})` : where;
  }
  return out;
}

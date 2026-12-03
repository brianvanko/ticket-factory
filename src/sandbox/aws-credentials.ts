import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { run } from '../util/exec.js';

/**
 * How the host gets the AWS credentials the model proxy signs Bedrock requests with. These values are secrets. They are never
 * logged, never written to a command line, and never given to an agent or a verification container. The only place they are
 * written to disk is the file the proxy reads (see `writeProxyCredentials`), which only the proxy container mounts.
 */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type AwsAuth =
  | { kind: 'bearer'; token: string; source: string; expiresAt?: number }
  | { kind: 'sigv4'; credentials: AwsCredentials; source: string; expiresAt?: number };

export interface ResolveDeps {
  env: NodeJS.ProcessEnv;
  /** Runs a program without a shell; the real one is `run` from util/exec. */
  exec: (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string }>;
  readFile: (path: string) => string | null;
  home: string;
}

export const realResolveDeps = (env: NodeJS.ProcessEnv = process.env): ResolveDeps => ({
  env,
  exec: async (cmd, args, timeoutMs) => {
    const r = await run(cmd, args, { timeoutMs, env });
    return { code: r.code, stdout: r.stdout };
  },
  readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
  home: homedir(),
});

/** What to do when nothing was found. One plain line, names every way. */
export const NO_CREDENTIALS =
  'no AWS credentials found. Do one of: set AWS_BEARER_TOKEN_BEDROCK to a Bedrock API key; set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY; run `aws sso login --profile NAME` and set models.bedrock.profile to NAME; put a profile in the shared credentials file; or on a cloud VM, give the instance a role that may invoke Bedrock';

/** The shared credentials file's `[profile]` section as key and value pairs. */
export function parseIniSection(text: string, profile: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inside = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const head = /^\[(.+)\]$/.exec(line);
    if (head) {
      inside = head[1]!.trim() === profile;
      continue;
    }
    if (!inside) continue;
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** `aws configure export-credentials` returns short-lived credentials as JSON, and resolves SSO and instance roles. Null on any failure. */
async function exportViaCli(deps: ResolveDeps, extraArgs: string[], source: string): Promise<AwsAuth | null> {
  const r = await deps.exec('aws', ['configure', 'export-credentials', '--format', 'process', ...extraArgs], 30_000).catch(() => ({ code: 127, stdout: '' }));
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.stdout) as { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: string };
    if (!j.AccessKeyId || !j.SecretAccessKey) return null;
    const expiresAt = j.Expiration ? Date.parse(j.Expiration) : undefined;
    return {
      kind: 'sigv4',
      source,
      credentials: { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, ...(j.SessionToken ? { sessionToken: j.SessionToken } : {}) },
      ...(expiresAt && Number.isFinite(expiresAt) ? { expiresAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Finds credentials, in this order:
 *  1. AWS_BEARER_TOKEN_BEDROCK, a Bedrock API key (sent as a bearer token, no signing);
 *  2. AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN) in the environment;
 *  3. the `aws` CLI, when a profile is named (models.bedrock.profile or AWS_PROFILE): `aws configure export-credentials`, which
 *     returns short-lived credentials and works after `aws sso login`;
 *  4. the shared credentials file (AWS_SHARED_CREDENTIALS_FILE or ~/.aws/credentials), the named profile or `default`;
 *  5. with no profile named, the aws CLI's default credential chain, which finds an instance role on a cloud VM.
 * Throws an error whose message is NO_CREDENTIALS when none works. The message never contains a credential value.
 */
export async function resolveAwsAuth(profile: string | undefined, deps: ResolveDeps = realResolveDeps()): Promise<AwsAuth> {
  const { env } = deps;
  if (env.AWS_BEARER_TOKEN_BEDROCK) return { kind: 'bearer', token: env.AWS_BEARER_TOKEN_BEDROCK, source: 'AWS_BEARER_TOKEN_BEDROCK (a Bedrock API key)' };
  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    return {
      kind: 'sigv4',
      source: 'environment access keys',
      credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) },
    };
  }
  const named = profile ?? env.AWS_PROFILE;
  if (named) {
    const viaCli = await exportViaCli(deps, ['--profile', named], `aws CLI profile ${named}`);
    if (viaCli) return viaCli;
  }
  const file = env.AWS_SHARED_CREDENTIALS_FILE ?? join(deps.home, '.aws', 'credentials');
  const text = deps.readFile(file);
  if (text) {
    const section = parseIniSection(text, named ?? 'default');
    if (section.aws_access_key_id && section.aws_secret_access_key) {
      return {
        kind: 'sigv4',
        source: `shared credentials file (profile ${named ?? 'default'})`,
        credentials: { accessKeyId: section.aws_access_key_id, secretAccessKey: section.aws_secret_access_key, ...(section.aws_session_token ? { sessionToken: section.aws_session_token } : {}) },
      };
    }
  }
  // Last, the CLI's own default chain, which also finds an instance role on a cloud VM. Only when no profile was named.
  if (!named) {
    const viaChain = await exportViaCli(deps, [], 'aws CLI default credential chain (for example an instance role)');
    if (viaChain) return viaChain;
  }
  throw new Error(NO_CREDENTIALS + (named && !deps.env.AWS_BEARER_TOKEN_BEDROCK ? `. The profile ${named} gave none; if it uses SSO, run: aws sso login --profile ${named}` : ''));
}

/**
 * Writes the signing credentials where only the model proxy container can read them (a folder the launcher mounts read-only into
 * that one container). Readable by the owner only, replaced atomically, and rewritten only when they changed. A Bedrock API key
 * is never written: it goes to the proxy through its environment, as the Anthropic key does. Returns whether the file changed.
 */
export function writeProxyCredentials(dir: string, auth: AwsAuth): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'credentials.json');
  if (auth.kind !== 'sigv4') {
    if (!existsSync(file)) return false;
    rmSync(file);
    return true;
  }
  const next = JSON.stringify({ ...auth.credentials, ...(auth.expiresAt ? { expiresAt: auth.expiresAt } : {}) });
  if (existsSync(file) && readFileSync(file, 'utf8') === next) return false;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, next, { mode: 0o600 });
  renameSync(tmp, file);
  return true;
}

/** How long before a credential's expiry it is fetched again, and how long one with no expiry is kept. */
export const REFRESH_BEFORE_MS = 5 * 60_000;
export const NO_EXPIRY_KEEP_MS = 60 * 60_000;

/** Keeps the resolved credentials in memory only, until shortly before they expire. */
export class AwsCredentialCache {
  private held: { auth: AwsAuth; fetchedAt: number } | null = null;
  constructor(
    private readonly resolve: () => Promise<AwsAuth>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<AwsAuth> {
    const t = this.now();
    const h = this.held;
    const fresh = h && (h.auth.expiresAt ? h.auth.expiresAt - t > REFRESH_BEFORE_MS : t - h.fetchedAt < NO_EXPIRY_KEEP_MS);
    if (fresh) return h.auth;
    const auth = await this.resolve();
    this.held = { auth, fetchedAt: t };
    return auth;
  }
}

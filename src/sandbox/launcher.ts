import { AwsCredentialCache, realResolveDeps, resolveAwsAuth, writeProxyCredentials, type AwsAuth } from './aws-credentials.js';
import { bedrockAgentEnv, bedrockNameById, providerOf } from './provider.js';
import { mintRunToken, proxySecret } from './run-token.js';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { run } from '../util/exec.js';
import { buildImage, imageExists } from '../verify/docker.js';

/** Internal network that reaches the model proxy and nothing else. */
export const MODEL_NET = 'factory-model';
/** Internal network that reaches the egress allowlist proxy and nothing else. */
export const EGRESS_NET = 'factory-egress';
const MODEL_PROXY_PREFIX = 'factory-model-proxy';
const EGRESS_PROXY = 'factory-egress-proxy';
/** What agents see in place of an API key. The model proxy swaps in the real one. */
export const PLACEHOLDER_KEY = 'sandbox-placeholder-not-a-key';

/** Where a workspace's model proxy keeps its spend ledger, and the file in it. The host reads the same file. */
export const proxyLedgerDir = (stateDir: string): string => join(stateDir, 'proxy-ledger');
export const proxyLedgerFile = (stateDir: string): string => join(proxyLedgerDir(stateDir), 'ledger.json');
/** Where the AWS signing credentials are written for the model proxy, and only for it: mounted read-only into that one container. */
export const proxyAwsDir = (stateDir: string): string => join(stateDir, 'proxy-aws');

/**
 * Each workspace gets its own model proxy, named after its state folder. The proxy keeps that workspace's day and ticket
 * totals and checks tokens signed with that workspace's secret, so sharing one proxy would mean recreating it (and losing
 * or mixing its counters) every time another workspace ran. With one each, a workspace's ledger is only ever its own.
 */
export function modelProxyName(stateDir: string): string {
  let real = stateDir;
  try {
    real = realpathSync(stateDir);
  } catch {
    // not created yet: the path as given
  }
  return `${MODEL_PROXY_PREFIX}-${createHash('sha256').update(real).digest('hex').slice(0, 8)}`;
}

export interface SandboxRequest {
  /** Host directory copied into the container as /workspace. */
  workspace: string;
  /** Shell command run inside /workspace. */
  command: string;
  /** Coders may reach the package registry through the allowlist. Other roles get the model API only. */
  registry: boolean;
  /** The ticket this run works on. The model key it holds names it, so the proxy can meter and cap the ticket. */
  ticket?: string;
  logFile: string;
  onStdout?: (chunk: string) => void;
  timeoutMs?: number;
  /** Kills the container when aborted, for example when the run has spent its budget. */
  signal?: AbortSignal;
  /** Extra internal networks to attach, for example the one shared with the browser sidecar. Each must already exist. */
  networks?: string[];
  /** Extra environment for the container. No secret belongs here (the browser token is a per-run random value that opens one sidecar). */
  env?: Record<string, string>;
  /**
   * Host folders mounted read-only at a path inside /workspace, for example the skills the agent may read. The agent cannot change or
   * remove them, and they are not in the volume, so nothing read back from the workspace includes them. The container path must be under /workspace.
   */
  readOnlyMounts?: { host: string; container: string }[];
}

/** `-v host:container:ro` for each mount. A container path must be under /workspace and free of anything that could add a mount option. */
export function readOnlyMountArgs(mounts: { host: string; container: string }[]): string[] {
  return mounts.flatMap((m) => {
    if (!m.container.startsWith('/workspace/') || m.container.includes('..') || /[:,\s]/.test(m.container) || /[:,]/.test(m.host)) throw new Error(`refusing a read-only mount at ${m.container}`);
    return ['-v', `${m.host}:${m.container}:ro`];
  });
}

export interface SandboxResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** Reads a file from the finished workspace. Null if missing or too large. */
  read(path: string): Promise<string | null>;
  /** Runs a command over the finished workspace in a container with no network. */
  post(command: string): Promise<{ code: number; stdout: string }>;
  dispose(): Promise<void>;
}

const MAX_READ = 2 * 1024 * 1024;
const outNet = (net: string): string => `${net}-out`;

/**
 * Launches agent containers. Each run gets a fresh volume, a read-only root,
 * no Docker socket, no real credentials, and no route out except through the
 * two proxies. The only things that leave are what the caller reads back.
 */
export class Sandbox {
  private readonly modelProxy: string;

  constructor(private readonly ctx: Context) {
    mkdirSync(ctx.paths.state, { recursive: true });
    this.modelProxy = modelProxyName(ctx.paths.state);
  }

  private async docker(args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    return run('docker', args, opts);
  }

  /** Builds the agent image if missing and starts the networks and proxies. Idempotent. */
  async ensureInfra(opts: { apiKey?: string } = {}): Promise<void> {
    const { paths, config } = this.ctx;
    if (!(await imageExists(config.agent.image))) {
      const built = await buildImage(config.agent.image, join(paths.root, 'docker/agent/Dockerfile'), join(paths.root, 'docker/agent'));
      if (built.code !== 0) throw new Error(`could not build ${config.agent.image}: ${built.stderr.slice(-800)}`);
    }
    for (const net of [MODEL_NET, EGRESS_NET]) {
      if ((await this.docker(['network', 'inspect', net])).code !== 0) {
        const made = await this.docker(['network', 'create', '--internal', net]);
        if (made.code !== 0) throw new Error(`could not create network ${net}: ${made.stderr}`);
      }
      // Each proxy's way out is its own bridge, not Docker's default one. Containers on the default bridge (the verification
      // benches, which have ordinary outbound network to install packages) cannot reach a container on another bridge.
      if ((await this.docker(['network', 'inspect', outNet(net)])).code !== 0) {
        const made = await this.docker(['network', 'create', outNet(net)]);
        if (made.code !== 0) throw new Error(`could not create network ${outNet(net)}: ${made.stderr}`);
      }
    }
    // An explicit key (the selftests pass one) always means the Anthropic path. Otherwise the configured provider decides.
    const bedrock = opts.apiKey === undefined && providerOf(config) === 'bedrock';
    const apiKey = bedrock ? '' : opts.apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
    let providerArgs: string[] = [];
    let providerEnv: Record<string, string> = {};
    if (bedrock) {
      const auth = await this.awsAuth();
      writeProxyCredentials(proxyAwsDir(paths.state), auth);
      providerArgs = [
        '-e', 'PROVIDER', '-e', 'BEDROCK_REGION', '-e', 'BEDROCK_MODEL_NAMES',
        // By name, so a Bedrock API key never appears on a command line. Empty when the credentials are the signing kind.
        '-e', 'AWS_BEARER_TOKEN_BEDROCK',
        '-e', 'AWS_CREDENTIALS_FILE=/aws/credentials.json',
        '-v', `${proxyAwsDir(paths.state)}:/aws:ro`,
        '-v', `${join(paths.root, 'docker/model-proxy/sigv4.mjs')}:/sigv4.mjs:ro`,
      ];
      providerEnv = {
        PROVIDER: 'bedrock',
        BEDROCK_REGION: config.models.bedrock.region ?? '',
        BEDROCK_MODEL_NAMES: JSON.stringify(bedrockNameById(config)),
        AWS_BEARER_TOKEN_BEDROCK: auth.kind === 'bearer' ? auth.token : '',
      };
    }
    // Each proxy sits on the default bridge (its way out) and on one internal network (the agents' way in).
    // The proxy enforces the day's spend itself, from the same numbers the orchestrator uses, so a caller that skips Claude
    // Code and talks to the API directly still stops at the limit.
    const prices = JSON.stringify(config.pricing);
    const cap = String(config.budgets.dailyUsd);
    const tokenSecret = proxySecret(paths.state);
    // The ledger folder is made by the host (so it is the user's) and mounted writable; the proxy runs as the same user.
    mkdirSync(proxyLedgerDir(paths.state), { recursive: true });
    const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
    await this.ensureProxy(this.modelProxy, MODEL_NET, [
      '--user', user,
      '-v', `${proxyLedgerDir(paths.state)}:/ledger`,
      '-e', 'LEDGER_FILE=/ledger/ledger.json',
      // Passed by name, so the key never appears on a command line.
      '-e', 'ANTHROPIC_API_KEY',
      '-e', 'MODEL_PRICES',
      '-e', 'MAX_DAILY_USD',
      '-e', 'MAX_TICKET_USD',
      '-e', 'TOKEN_SECRET',
      ...providerArgs,
      '-v', `${join(paths.root, 'docker/model-proxy/proxy.mjs')}:/proxy.mjs:ro`,
      'node:22-alpine', 'node', '/proxy.mjs',
    ], apiKey, { MODEL_PRICES: prices, MAX_DAILY_USD: cap, MAX_TICKET_USD: String(config.budgets.perTicketUsd), TOKEN_SECRET: tokenSecret, ...providerEnv });
    await this.ensureProxy(EGRESS_PROXY, EGRESS_NET, [
      '-v', `${join(paths.root, 'docker/egress/squid.conf')}:/etc/squid/squid.conf:ro`,
      'ubuntu/squid:latest',
    ], '');
  }

  private async ensureProxy(name: string, net: string, args: string[], apiKey: string, extraEnv: Record<string, string> = {}): Promise<void> {
    // Restart when the key, the prices or the cap changed, and when an older proxy sits on the default bridge.
    const stamp = apiKey + JSON.stringify(extraEnv) + 'run-token-v1-ledger-v1';
    // The label records which key the proxy was started with, without storing the key.
    const label = `factory.stamp=${stamp ? randomStamp(stamp) : 'none'}`;
    const existing = await this.docker(['inspect', '--format', '{{.State.Running}} {{index .Config.Labels "factory.stamp"}}', name]);
    if (existing.code === 0 && existing.stdout.trim() === `true ${label.split('=')[1]}`) return;
    await this.docker(['rm', '-f', '-v', name]);
    const started = await this.docker(['run', '-d', '--name', name, '--network', outNet(net), '--restart', 'unless-stopped', '--label', label, ...args], {
      env: { ...process.env, ANTHROPIC_API_KEY: apiKey, ...extraEnv },
    });
    if (started.code !== 0) throw new Error(`could not start ${name}: ${started.stderr}`);
    const joined = await this.docker(['network', 'connect', net, name]);
    if (joined.code !== 0) throw new Error(`could not attach ${name} to ${net}: ${joined.stderr}`);
  }

  private awsCache?: AwsCredentialCache;

  /** The AWS credentials the proxy signs with, kept in memory until shortly before they expire. Never logged. */
  private awsAuth(): Promise<AwsAuth> {
    this.awsCache ??= new AwsCredentialCache(() => resolveAwsAuth(this.ctx.config.models.bedrock.profile, realResolveDeps()));
    return this.awsCache.get();
  }

  /**
   * With the Bedrock provider, writes fresh signing credentials for the proxy when they changed (short-lived ones are replaced
   * before they expire). Call it before each agent run. It does nothing for the Anthropic provider.
   */
  async refreshModelCredentials(): Promise<void> {
    if (providerOf(this.ctx.config) !== 'bedrock') return;
    writeProxyCredentials(proxyAwsDir(this.ctx.paths.state), await this.awsAuth());
  }

  async stopInfra(): Promise<void> {
    await this.docker(['rm', '-f', '-v', this.modelProxy, MODEL_PROXY_PREFIX, EGRESS_PROXY]); // the bare prefix is the name before proxies were per workspace
    await this.docker(['network', 'rm', MODEL_NET, EGRESS_NET, outNet(MODEL_NET), outNet(EGRESS_NET)]);
  }

  /** Environment every agent container gets. Contains no secret. */
  agentEnv(registry: boolean, ticket?: string, ttlMs = 0): Record<string, string> {
    // A per-ticket run token when one is asked for (the proxy then meters this ticket and rejects anything else), else the old placeholder.
    const key = ticket ? mintRunToken(proxySecret(this.ctx.paths.state), ticket, ttlMs || (this.ctx.config.agent.timeoutMinutes + 15) * 60_000) : PLACEHOLDER_KEY;
    const url = `http://${this.modelProxy}:8080`;
    const env: Record<string, string> = {
      // With Bedrock the run token travels as a bearer token (AWS_BEARER_TOKEN_BEDROCK) and Claude Code is pointed at the proxy
      // through its Bedrock variables; the Anthropic variables then hold only the placeholder.
      ...(providerOf(this.ctx.config) === 'bedrock'
        ? { ANTHROPIC_API_KEY: PLACEHOLDER_KEY, AWS_BEARER_TOKEN_BEDROCK: key, ...bedrockAgentEnv(this.ctx.config, url) }
        : { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: key }),
      NO_PROXY: this.modelProxy,
      no_proxy: this.modelProxy,
      npm_config_store_dir: '/workspace/.pnpm-store',
      GIT_AUTHOR_NAME: 'agent',
      GIT_AUTHOR_EMAIL: 'agent@example.invalid',
      GIT_COMMITTER_NAME: 'agent',
      GIT_COMMITTER_EMAIL: 'agent@example.invalid',
    };
    if (registry) {
      const proxy = `http://${EGRESS_PROXY}:3128`;
      Object.assign(env, { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy });
    }
    return env;
  }

  async launch(req: SandboxRequest): Promise<SandboxResult> {
    const { config } = this.ctx;
    // Short-lived AWS credentials are replaced before they expire, at every container launch. A no-op for the Anthropic provider.
    await this.refreshModelCredentials();
    const id = randomBytes(5).toString('hex');
    const name = `factory-agent-${id}`;
    const volume = `factory-ws-${id}`;
    const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
    mkdirSync(join(req.logFile, '..'), { recursive: true });
    const must = async (args: string[]): Promise<void> => {
      const r = await this.docker(args);
      if (r.code !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim().slice(-500)}`);
    };
    const dispose = async (): Promise<void> => {
      await this.docker(['rm', '-f', name, `${name}-seed`]);
      await this.docker(['volume', 'rm', '-f', volume]);
    };

    try {
      await must(['volume', 'create', volume]);
      // Seed the volume through a never-started container, then hand it to the agent's uid.
      await must(['create', '--name', `${name}-seed`, '-v', `${volume}:/workspace`, 'alpine', 'true']);
      await must(['cp', `${req.workspace}/.`, `${name}-seed:/workspace/`]);
      await must(['rm', `${name}-seed`]);
      await must(['run', '--rm', '--network', 'none', '-v', `${volume}:/workspace`, 'alpine', 'chown', '-R', user, '/workspace']);

      const env = Object.entries({ ...this.agentEnv(req.registry, req.ticket), ...(req.env ?? {}) }).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      await must([
        'create', '--name', name,
        '--user', user,
        '--read-only',
        '--tmpfs', `/tmp:rw,exec,mode=1777,size=${this.ctx.config.agent.tmpSize}`,
        '--tmpfs', `/home/agent:rw,exec,mode=1777,size=${this.ctx.config.agent.homeSize}`,
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges',
        '--pids-limit', '1024',
        '--cpus', String(config.agent.cpus),
        '--memory', config.agent.memory,
        '--network', MODEL_NET,
        ...env,
        '-v', `${volume}:/workspace`,
        ...readOnlyMountArgs(req.readOnlyMounts ?? []),
        '-w', '/workspace',
        config.agent.image,
        'sh', '-c', req.command,
      ]);
      if (req.registry) await must(['network', 'connect', EGRESS_NET, name]);
      for (const net of req.networks ?? []) await must(['network', 'connect', net, name]);

      const timeoutMs = req.timeoutMs ?? config.agent.timeoutMinutes * 60_000;
      const started = Date.now();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void this.docker(['kill', name]);
      }, timeoutMs);
      const kill = (): void => void this.docker(['kill', name]);
      req.signal?.addEventListener('abort', kill, { once: true });
      const res = await run('docker', ['start', '-a', name], { onStdout: req.onStdout, timeoutMs: timeoutMs + 30_000 });
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', kill);
      appendFileSync(req.logFile, res.stderr ? `\n[stderr]\n${res.stderr}\n` : '');

      const post = async (command: string): Promise<{ code: number; stdout: string }> =>
        run('docker', ['run', '--rm', '--network', 'none', '--user', user, '--read-only', '--tmpfs', '/tmp:rw,exec,mode=1777', '-e', 'HOME=/tmp', '-v', `${volume}:/workspace`, '-w', '/workspace', config.agent.image, 'sh', '-c', command], { timeoutMs: 120_000 });
      return {
        exitCode: res.code,
        timedOut,
        durationMs: Date.now() - started,
        post,
        read: async (path) => {
          const r = await post(`test -f ${shq(path)} && head -c ${MAX_READ + 1} ${shq(path)}`);
          return r.code === 0 && Buffer.byteLength(r.stdout) <= MAX_READ ? r.stdout : null;
        },
        dispose,
      };
    } catch (err) {
      await dispose();
      throw err;
    }
  }
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** A short fingerprint of the key, so a changed key restarts the proxy. */
function randomStamp(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 10);
}

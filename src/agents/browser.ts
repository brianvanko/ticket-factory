import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inWorkspace, type Context } from '../config.js';
import { run } from '../util/exec.js';
import { cloneAt } from '../util/git.js';
import { buildImage, ensureFactoryImage, imageExists, StackSession } from '../verify/docker.js';
import type { RepoAt } from './runner.js';

/** Prefix of every container and network this module makes, so `factory gc` and a person can find leftovers. */
export const BROWSE_PREFIX = 'factory-browse-';
const SIDECAR_PORT = 9222;

export interface StackLike {
  readonly project: string;
  up(timeoutSeconds: number): Promise<{ ok: boolean; detail: string }>;
  startSidecar(o: { name: string; script: string; env: Record<string, string>; healthUrl: string; timeoutSeconds: number }): Promise<{ ok: boolean; detail: string }>;
  down(): Promise<void>;
}

/** Everything that touches Docker or the disk, so the tests can run the whole sequence, and its teardown, with fakes. */
export interface BrowserDeps {
  docker(args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  imageExists(tag: string): Promise<boolean>;
  buildImage(tag: string, dockerfile: string, context: string, logFile: string): Promise<{ code: number; stderr: string; stdout: string }>;
  ensureJourneyImage(tag: string, logFile: string): Promise<void>;
  clone(source: string, sha: string, dir: string): Promise<void>;
  newStack(profile: string, env: Record<string, string>, logFile: string): StackLike;
}

export function realDeps(ctx: Context): BrowserDeps {
  return {
    docker: (args) => run('docker', args),
    imageExists,
    buildImage: (tag, dockerfile, context, logFile) => buildImage(tag, dockerfile, context, logFile),
    ensureJourneyImage: (tag, logFile) => ensureFactoryImage(tag, ctx.paths.root, 'journey', logFile),
    clone: (source, sha, dir) => cloneAt(source, sha, dir),
    newStack: (profile, env, logFile) => new StackSession(ctx.paths.stack, profile, env, logFile, { dir: ctx.paths.workspace, stackDir: ctx.paths.workspaceStack }),
  };
}

export interface BrowserHandle {
  /** Environment for the agent container: where the sidecar is, and its per-run token (which opens that one sidecar and nothing else). */
  env: Record<string, string>;
  /** Internal networks to attach to the agent container. Only the agent and the sidecar are on them. */
  networks: string[];
  /** Removes the sidecar, the stack and the network. Never throws, and may be called twice. */
  close(): Promise<void>;
}

export interface BrowserRequest {
  ticket: string;
  /** Every repo that has a stack, at its base commit. A stack that needs one that is missing here is not started. */
  repos: RepoAt[];
  logDir: string;
}

export type BrowserOpened = { ok: true; handle: BrowserHandle } | { ok: false; reason: string };

/** One stack per ticket at a time: a second run for the same ticket waits until the first one's stack is gone. */
const locks = new Map<string, Promise<void>>();
async function acquireTicket(ticket: string): Promise<() => void> {
  const previous = locks.get(ticket) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const tail = previous.then(() => gate);
  locks.set(ticket, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (locks.get(ticket) === tail) locks.delete(ticket);
  };
}

/** The stack target the browser opens first: the web front end if there is one. */
export function browseTarget(ctx: Context, stacked: string[]): string | undefined {
  // A repo that names no targets has the one named after its service.
  const all = stacked.flatMap((n) => {
    const r = ctx.serviceMap.repos[n];
    return r ? (r.targets.length > 0 ? r.targets : [r.service]) : [];
  });
  return all.find((t) => /(^|-)(web|ui|frontend|dashboard)$/.test(t)) ?? all[0];
}

/** Docker's own memory, in GB, or null when it cannot be read. */
export async function dockerMemoryGb(deps: Pick<BrowserDeps, 'docker'>): Promise<number | null> {
  const r = await deps.docker(['info', '--format', '{{.MemTotal}}']);
  const bytes = Number(r.stdout.trim());
  return r.code === 0 && Number.isFinite(bytes) && bytes > 0 ? bytes / 1e9 : null;
}

/** Puts the `browse` command into an agent's workspace. It is a copy of docker/browse/browse.mjs and a shell shim. */
export function installBrowseCli(workspace: string, root: string): void {
  mkdirSync(join(workspace, 'bin'), { recursive: true });
  copyFileSync(join(root, 'docker', 'browse', 'browse.mjs'), join(workspace, 'bin', 'browse.mjs'));
  const shim = join(workspace, 'bin', 'browse');
  writeFileSync(shim, '#!/bin/sh\nexec node /workspace/bin/browse.mjs "$@"\n');
  chmodSync(shim, 0o755);
  chmodSync(join(workspace, 'bin', 'browse.mjs'), 0o755);
}

const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

/**
 * Starts what an agent needs to look at the running app, or says why it cannot. Never throws for a problem with Docker, the build or
 * the stack: those are "unavailable" with a reason the agent is told, and the ticket carries on without a browser. Whatever was
 * started is removed on every path, including a timeout.
 *
 * Layout: the stack's own internal network (services only, no route out) holds the stack and the sidecar. A second internal
 * network holds the sidecar and the agent container and nothing else. The agent therefore reaches the sidecar and the model proxy,
 * and the sidecar reaches the stack and the agent: neither has a route to the host, the internet or anything else.
 */
export async function openAgentBrowser(ctx: Context, req: BrowserRequest, deps: BrowserDeps = realDeps(ctx)): Promise<BrowserOpened> {
  const cfg = ctx.config.agent.browser;
  if (!cfg.enabled) return { ok: false, reason: 'agent.browser.enabled is off' };
  const stacked = Object.entries(ctx.serviceMap.repos).filter(([, r]) => r.stack);
  if (stacked.length === 0) return { ok: false, reason: 'no repository in this workspace has a stack to look at' };

  const releaseTicket = await acquireTicket(req.ticket);
  // The lock is kept while the stack is up, and released by close() (or here, on every path that hands nothing back).
  let keepLock = false;
  try {
    const mem = await dockerMemoryGb(deps);
    if (mem !== null && mem < cfg.minDockerMemoryGb) {
      return { ok: false as const, reason: `Docker has ${mem.toFixed(1)} GB of memory and a stack plus an agent need ${cfg.minDockerMemoryGb} GB` };
    }
    // The stack boots every repo that has one, as the plane's L4 does, so all must be profile-compatible and present here.
    const profiles = new Set(stacked.map(([, r]) => r.stack!.l4?.profile ?? 'full'));
    if (profiles.size > 1) return { ok: false as const, reason: 'the repositories name different full-stack profiles' };
    const profile = [...profiles][0]!;
    const byName = new Map(req.repos.map((r) => [r.name, r]));
    const missing = stacked.map(([n]) => n).filter((n) => !byName.has(n));
    if (missing.length > 0) return { ok: false as const, reason: `the stack needs ${missing.join(', ')} at its base commit and it was not given` };
    const target = browseTarget(ctx, stacked.map(([n]) => n));
    if (!target) return { ok: false as const, reason: 'the stack names no journey target to open' };

    mkdirSync(req.logDir, { recursive: true });
    const id = randomBytes(4).toString('hex');
    const sidecar = `${BROWSE_PREFIX}${id}`;
    const network = `${BROWSE_PREFIX}net-${id}`;
    const token = randomBytes(24).toString('hex');
    const logFile = join(req.logDir, 'browser-stack.log');
    let stack: StackLike | null = null;
    let netMade = false;
    let sidecarMade = false;
    const scratch: string[] = [];
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (sidecarMade) await deps.docker(['rm', '-f', sidecar]).catch(() => undefined);
      if (stack) await stack.down().catch(() => undefined);
      if (netMade) await deps.docker(['network', 'rm', network]).catch(() => undefined);
      for (const d of scratch) rmSync(d, { recursive: true, force: true });
      releaseTicket();
    };

    let cancelled = false;
    const setup = async (): Promise<BrowserOpened> => {
      const journeyImage = ctx.config.verification.journeyImage;
      await deps.ensureJourneyImage(journeyImage, logFile);
      const env: Record<string, string> = { JOURNEY_IMAGE: journeyImage };
      for (const [name, r] of stacked) {
        if (cancelled) return { ok: false, reason: 'cancelled' };
        const at = byName.get(name)!;
        const dockerfile = inWorkspace(ctx.paths, r.stack!.dockerfile);
        const tag = `factory-stack-${name}:${at.sha.slice(0, 12)}-${sha256(readFileSync(dockerfile)).slice(0, 8)}`;
        if (!(await deps.imageExists(tag))) {
          const dir = mkdtempSync(join(tmpdir(), 'factory-browse-src-'));
          scratch.push(dir);
          await deps.clone(at.source, at.sha, dir);
          const built = await deps.buildImage(tag, dockerfile, dir, logFile);
          if (built.code !== 0) return { ok: false, reason: `the image for ${name} did not build (${(built.stderr || built.stdout).trim().split('\n').slice(-1)[0]?.slice(0, 160) ?? 'no output'})` };
        }
        env[r.stack!.imageEnv] = tag;
      }
      if (cancelled) return { ok: false, reason: 'cancelled' };
      stack = deps.newStack(profile, env, logFile);
      const up = await stack.up(ctx.config.verification.stackBootTimeoutSeconds);
      if (!up.ok) return { ok: false, reason: `the stack did not come up (${up.detail.slice(0, 160)})` };
      const made = await deps.docker(['network', 'create', '--internal', network]);
      if (made.code !== 0) return { ok: false, reason: `could not create the browser network (${made.stderr.trim().slice(-120)})` };
      netMade = true;
      const script = join(ctx.paths.root, 'docker', 'browse', 'server.mjs');
      sidecarMade = true; // set before the start: a half-started container is removed too
      const started = await stack.startSidecar({
        name: sidecar,
        script,
        env: { BROWSE_TOKEN: token, BROWSE_TARGET: target, BROWSE_LIFETIME_MS: String((cfg.timeoutMinutes + ctx.config.agent.timeoutMinutes + 10) * 60_000) },
        healthUrl: `http://127.0.0.1:${SIDECAR_PORT}/health`,
        timeoutSeconds: 90,
      });
      if (!started.ok) return { ok: false, reason: started.detail };
      const joined = await deps.docker(['network', 'connect', network, sidecar]);
      if (joined.code !== 0) return { ok: false, reason: `could not attach the browser to its network (${joined.stderr.trim().slice(-120)})` };
      keepLock = true;
      return {
        ok: true,
        handle: {
          env: {
            BROWSE_URL: `http://${sidecar}:${SIDECAR_PORT}`,
            BROWSE_TOKEN: token,
            BROWSE_OUT: '/workspace/out/browse',
            PATH: '/workspace/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          },
          networks: [network],
          close,
        },
      };
    };

    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<BrowserOpened>((resolve) => {
        timer = setTimeout(() => {
          cancelled = true;
          resolve({ ok: false, reason: `the stack was not up within ${cfg.timeoutMinutes} minutes` });
        }, cfg.timeoutMinutes * 60_000);
      });
      const result = await Promise.race([setup().catch((err: unknown): BrowserOpened => ({ ok: false, reason: `the browser could not be started (${String((err as Error)?.message ?? err).split('\n')[0]?.slice(0, 160)})` })), timeout]);
      if (!result.ok) await close();
      return result;
    } catch (err) {
      await close();
      return { ok: false, reason: `the browser could not be started (${String((err as Error)?.message ?? err).slice(0, 160)})` };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } finally {
    if (!keepLock) releaseTicket();
  }
}

/** Saves what an agent's browser session left (its screenshots) next to the run's other agent files, and nowhere the PR reads. */
export function keepBrowseFiles(workspace: string, runDir: string): void {
  const from = join(workspace, 'out', 'browse');
  if (!existsSync(from)) return;
  // Only plain jpeg files with a plain name: whatever else is in the folder stays in the workspace, which is deleted.
  const files = readdirSync(from).filter((f) => /^[a-z0-9_-]{1,40}\.jpg$/.test(f));
  if (files.length === 0) return;
  const to = join(runDir, 'browse');
  mkdirSync(to, { recursive: true });
  for (const f of files) copyFileSync(join(from, f), join(to, f));
}

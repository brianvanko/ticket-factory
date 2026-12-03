import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** True when the command wrote more than the capture limit and the rest was dropped. The text here is then incomplete. */
  truncated?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  /** Append combined output to this file as it arrives. */
  logFile?: string;
  /** Called with each stdout chunk (used for stream-json parsing). */
  onStdout?: (chunk: string) => void;
  /** For `must`: accept output that was cut at the capture limit. Off by default, so a partial result is never used by mistake. */
  allowTruncated?: boolean;
}

const MAX_CAPTURE = 8 * 1024 * 1024;

/**
 * Docker commands that normally answer in seconds. One of them still running after minutes means Docker (or its credential helper)
 * has stopped answering, which `factory health` reports as "docker seems hung". Builds, pulls and `up` are not listed: they take long.
 */
const FAST_DOCKER = new Set(['info', 'inspect', 'ps', 'rmi', 'version', 'network', 'volume', 'image', 'stats']);
const inFlight = new Map<number, { cmd: string; since: number }>();
let nextFlight = 1;

/** Fast Docker commands that have been running for longer than `afterMs` (default five minutes), as `docker <subcommand>`. */
export function slowDockerCommands(now = Date.now(), afterMs = 300_000): string[] {
  return [...inFlight.values()].filter((f) => now - f.since > afterMs).map((f) => f.cmd);
}

/** Runs a command without a shell. Never throws on a non-zero exit. */
export function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const started = Date.now();
  if (opts.logFile) {
    mkdirSync(dirname(opts.logFile), { recursive: true });
    appendFileSync(opts.logFile, `$ ${cmd} ${args.join(' ')}\n`);
  }
  return new Promise((resolve) => {
    const flight = cmd === 'docker' && FAST_DOCKER.has(args[0] ?? '') ? nextFlight++ : 0;
    if (flight) inFlight.set(flight, { cmd: `docker ${args[0]}`, since: Date.now() });
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const finish = (r: ExecResult): void => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
          // A killed command's own children can keep its output pipes open, and then 'close' never comes. A command that timed out
          // must still return, so give the pipes a second to drain and answer anyway.
          setTimeout(() => finish({ code: 137, stdout, stderr, durationMs: Date.now() - started, timedOut: true }), 1000).unref();
        }, opts.timeoutMs)
      : undefined;
    child.stdout.on('data', (d: Buffer) => {
      const s = d.toString();
      if (stdout.length < MAX_CAPTURE) stdout += s;
      else truncated = true;
      opts.onStdout?.(s);
      if (opts.logFile) appendFileSync(opts.logFile, s);
    });
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString();
      if (stderr.length < MAX_CAPTURE) stderr += s;
      else truncated = true;
      if (opts.logFile) appendFileSync(opts.logFile, s);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (flight) inFlight.delete(flight);
      finish({ code: 127, stdout, stderr: stderr + String(err), durationMs: Date.now() - started, timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (flight) inFlight.delete(flight);
      finish({ code: code ?? 137, stdout, stderr, durationMs: Date.now() - started, timedOut, ...(truncated ? { truncated } : {}) });
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

/** Like run, but throws with the captured stderr when the command fails. */
export async function must(cmd: string, args: string[], opts: ExecOptions = {}): Promise<string> {
  const r = await run(cmd, args, opts);
  if (r.timedOut) throw new Error(`${cmd} ${args.join(' ')} timed out after ${Math.round((opts.timeoutMs ?? 0) / 1000)} s`);
  if (r.code !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-2000)}`);
  }
  // Output over the capture limit was cut. A partial result read as a whole one (a diff that stops half way) is worse than an error.
  if (r.truncated && !opts.allowTruncated) throw new Error(`${cmd} ${args.join(' ')} wrote more than ${MAX_CAPTURE} characters and the rest was cut; refusing to use a partial result`);
  return r.stdout;
}

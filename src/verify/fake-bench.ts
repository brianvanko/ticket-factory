import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ExecResult } from '../util/exec.js';
import type { RunBench } from './check-runner.js';

/**
 * The in-memory adapter for the bench seam: a container that runs nothing. Each command is answered by the first script entry whose
 * pattern matches it; anything unscripted exits 0 with no output. It records every call, including the environment each command was
 * given, so a test can assert what reached a container without Docker.
 */
export interface Scripted {
  match: RegExp;
  code?: number;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  /** Files a successful command leaves in the container, by container path. */
  files?: Record<string, string>;
}

export interface BenchCall {
  command: string;
  env: Record<string, string>;
  logFile?: string;
}

export class FakeBench implements RunBench {
  readonly calls: BenchCall[] = [];
  private up = false;
  private readonly inside = new Map<string, string>();

  constructor(private readonly script: Scripted[] = []) {}

  get running(): boolean {
    return this.up;
  }

  async exec(command: string, opts: { env?: Record<string, string>; logFile?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    this.up = true;
    this.calls.push({ command, env: { ...(opts.env ?? {}) }, logFile: opts.logFile });
    const hit = this.script.find((s) => s.match.test(command));
    const code = hit?.code ?? 0;
    const result: ExecResult = { code, stdout: hit?.stdout ?? '', stderr: hit?.stderr ?? '', durationMs: 1, timedOut: hit?.timedOut ?? false };
    if (code === 0) for (const [p, c] of Object.entries(hit?.files ?? {})) this.inside.set(p, c);
    // The real container writes the command's output to the log file; so does this one, so a test can read what a log would hold.
    if (opts.logFile) {
      mkdirSync(dirname(opts.logFile), { recursive: true });
      writeFileSync(opts.logFile, `${result.stdout}\n${result.stderr}`);
    }
    return result;
  }

  async copyOut(containerPath: string, hostPath: string): Promise<boolean> {
    const content = this.inside.get(containerPath);
    if (content === undefined) return false;
    mkdirSync(dirname(hostPath), { recursive: true });
    writeFileSync(hostPath, content);
    return true;
  }

  async stop(): Promise<void> {
    this.up = false;
  }

  /** Commands run so far that matched the pattern. */
  ran(pattern: RegExp): number {
    return this.calls.filter((c) => pattern.test(c.command)).length;
  }
}

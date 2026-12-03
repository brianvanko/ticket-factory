import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { secret } from '../secrets.js';
import type { Fetch } from '../util/http.js';

export const AlertChannelSchema = z.discriminatedUnion('type', [
  /** A macOS notification. */
  z.object({ type: z.literal('macos') }),
  /** Runs a program with the message in FACTORY_ALERT_TITLE and FACTORY_ALERT_BODY. No shell, no interpolation. */
  z.object({ type: z.literal('command'), command: z.string().min(1), args: z.array(z.string()).default([]) }),
  /** POSTs `{ "text": "..." }` (Slack and most chat tools accept this) to an https URL kept in the keychain or environment. */
  z.object({ type: z.literal('webhook'), secret: z.string().default('FACTORY_ALERT_WEBHOOK') }),
]);
export type AlertChannel = z.infer<typeof AlertChannelSchema>;

export const AlertsConfigSchema = z
  .object({
    channels: z.array(AlertChannelSchema).default([]),
    /** The same alert is not sent again for this long. */
    repeatHours: z.number().positive().default(6),
    /** Warn once the day's spend passes this share of `budgets.dailyUsd`. */
    budgetWarnAt: z.number().min(0).max(1).default(0.8),
    /** `factory health` calls the service stalled when its status file is older than this. */
    stallSeconds: z.number().positive().default(300),
  })
  .default({});
export type AlertsConfig = z.infer<typeof AlertsConfigSchema>;

export interface AlertMessage {
  /** Same key, same alert: it is sent at most once per `repeatHours`. */
  key: string;
  title: string;
  body: string;
}

export interface AlerterDeps {
  fetch?: Fetch;
  run?: (command: string, args: string[], env: Record<string, string>) => Promise<void>;
  secret?: (name: string) => string | undefined;
  now?: () => number;
  platform?: string;
}

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Tells the owner something needs a person. A channel that fails is logged and never stops the others or the service. */
export class Alerter {
  private readonly file: string;
  constructor(
    private readonly stateDir: string,
    private readonly cfg: AlertsConfig,
    private readonly deps: AlerterDeps = {},
  ) {
    this.file = join(stateDir, 'alerts.json');
  }

  get enabled(): boolean {
    return this.cfg.channels.length > 0;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private sentAt(): Record<string, number> {
    try {
      return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, number>) : {};
    } catch {
      return {};
    }
  }

  private note(line: string): void {
    mkdirSync(this.stateDir, { recursive: true });
    appendFileSync(join(this.stateDir, 'alerts.log'), `${new Date(this.now()).toISOString()} ${line}\n`);
  }

  async send(m: AlertMessage): Promise<{ sent: string[]; skipped?: string }> {
    if (!this.enabled) return { sent: [], skipped: 'no alert channels configured' };
    const seen = this.sentAt();
    if (seen[m.key] !== undefined && this.now() - seen[m.key]! < this.cfg.repeatHours * 3_600_000) return { sent: [], skipped: 'sent recently' };
    const title = cut(m.title.replace(/[\r\n]+/g, ' '), 120);
    const body = cut(m.body, 1500);
    const sent: string[] = [];
    for (const ch of this.cfg.channels) {
      try {
        await this.deliver(ch, title, body);
        sent.push(ch.type);
      } catch (err) {
        this.note(`${ch.type} failed for "${m.key}": ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`);
      }
    }
    // Remembered even when every channel failed, so a broken channel does not turn into a retry storm.
    seen[m.key] = this.now();
    mkdirSync(this.stateDir, { recursive: true });
    writeFileSync(this.file, JSON.stringify(seen, null, 2));
    this.note(`${m.key}: ${title} -> ${sent.join(', ') || 'no channel worked'}`);
    return { sent };
  }

  private async deliver(ch: AlertChannel, title: string, body: string): Promise<void> {
    const run = this.deps.run ?? runProgram;
    if (ch.type === 'macos') {
      if ((this.deps.platform ?? process.platform) !== 'darwin') throw new Error('macOS notifications only work on macOS');
      // The text goes in through the environment, not into the script, so it cannot change what the script does.
      await run('osascript', ['-e', 'display notification (system attribute "FACTORY_ALERT_BODY") with title (system attribute "FACTORY_ALERT_TITLE")'], { FACTORY_ALERT_TITLE: title, FACTORY_ALERT_BODY: body });
    } else if (ch.type === 'command') {
      await run(ch.command, ch.args, { FACTORY_ALERT_TITLE: title, FACTORY_ALERT_BODY: body });
    } else {
      const url = (this.deps.secret ?? ((n: string) => secret(n)))(ch.secret);
      if (!url) throw new Error(`no ${ch.secret} in the environment or keychain`);
      if (!/^https:\/\//.test(url)) throw new Error('the webhook URL must start with https://');
      const res = await (this.deps.fetch ?? fetch)(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `*${title}*\n${body}` }), signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`webhook answered ${res.status}`);
    }
  }
}

function runProgram(command: string, args: string[], env: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: { PATH: process.env.PATH ?? '', ...env }, timeout: 15_000 }, (err) => (err ? reject(err) : resolve()));
  });
}

/** What `factory health` concludes from the service's status file. */
export function judgeHealth(status: { at?: string; pid?: number; state?: string } | null, nowMs: number, stallSeconds: number, alive: (pid: number) => boolean): { ok: boolean; problem?: string } {
  if (!status?.at) return { ok: false, problem: 'the service has never written a status file (is `factory serve` running?)' };
  const age = (nowMs - Date.parse(status.at)) / 1000;
  if (status.pid && !alive(status.pid)) return { ok: false, problem: `the service process ${status.pid} is not running (last seen ${Math.round(age)}s ago, state "${status.state}")` };
  if (age > stallSeconds) return { ok: false, problem: `the service has not written its status for ${Math.round(age)}s (limit ${stallSeconds}s; state "${status.state}")` };
  return { ok: true };
}

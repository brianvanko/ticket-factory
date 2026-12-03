import type { Service } from './service.js';

/** The part of `process` the loop listens on, so a test can send a signal without sending one to the test runner. */
export interface SignalSource {
  on(sig: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
  off(sig: 'SIGINT' | 'SIGTERM', fn: () => void): unknown;
}

export interface ServeOptions {
  /** One round, then return. */
  once?: boolean;
  say: (line: string) => void;
  signals?: SignalSource;
  /** Waits between rounds. Defaults to a timer; it is cut short by a stop. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * `factory serve`'s loop. On SIGINT or SIGTERM it asks every service to stop: a ticket that is running reaches its next
 * checkpoint, goes back in the queue with no attempt counted, and the loop returns. A supervisor's stop timeout (systemd's
 * TimeoutStopSec, launchd's ExitTimeOut) is then enough, however long a ticket would have taken to finish.
 */
export async function serveLoop(services: Service[], opts: ServeOptions): Promise<void> {
  const signals: SignalSource = opts.signals ?? process;
  let stopping = false;
  let wake: (() => void) | undefined;
  const onSignal = (): void => {
    stopping = true;
    for (const svc of services) svc.requestStop();
    opts.say('stopping: running tickets stop at their next checkpoint and are queued again');
    wake?.();
  };
  const sigs = ['SIGINT', 'SIGTERM'] as const;
  for (const s of sigs) signals.on(s, onSignal);
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((res) => {
        const t = setTimeout(res, ms);
        wake = () => {
          clearTimeout(t);
          res();
        };
      }));
  try {
    do {
      for (const svc of services) {
        try {
          const r = await svc.tick();
          if (r.halted) opts.say(`[${svc.ctx.paths.workspace}] ${r.halted}`);
        } catch (err) {
          // One bad tick must not take the service down. Say so, tell the owner (once in a while), and carry on.
          const why = err instanceof Error ? err.message : String(err);
          opts.say(`[${svc.ctx.paths.workspace}] tick failed: ${why}`);
          await svc.alerter.send({ key: 'tick-failed', title: 'Factory: the service hit an error', body: `${why.slice(0, 500)}. It is still running and will try again.` }).catch(() => undefined);
        }
      }
      if (opts.once || stopping) break;
      await sleep(Math.min(...services.map((x) => x.ctx.config.service.pollSeconds)) * 1000);
    } while (!stopping);
  } finally {
    for (const s of sigs) signals.off(s, onSignal);
  }
}

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventLog, FactoryEvent } from './log/eventlog.js';
import { rebuild, type Phase, type TicketState } from './log/state.js';
import { actionsFromLine, fmtDuration, oneLine, resultFromLine } from './trace.js';

/**
 * Follows one ticket while it runs: each event as it is logged, each action an agent takes as it takes it (read from the
 * transcript file the agent is still writing), and each log file the verification plane starts. It reads what the factory already
 * writes and changes none of it. It ends when the ticket reaches a final phase, or after `maxMs`.
 */

/** A phase the ticket does not leave without a person. (`prs-open` is not final: the PR set is still being finished.) */
export const FINAL_PHASES: Phase[] = ['done', 'gate-failed', 'needs-info', 'campaign-drafted', 'stopped'];

export interface WatchOptions {
  intervalMs?: number;
  /** Print what exists now and return, without waiting. */
  once?: boolean;
  /** Stop waiting after this long. */
  maxMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 8);
const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function eventLine(e: FactoryEvent, t0: number): string {
  const p = asObject(e.payload);
  let extra = '';
  if (e.type === 'receipt') {
    const r = asObject(p.receipt ?? p);
    const cost = typeof r.costUsd === 'number' ? `$${r.costUsd.toFixed(2)}` : 'cost unknown';
    extra = ` ${String(r.role ?? '')} ${String(r.model ?? '')} ${cost}, ${String(r.turns ?? '?')} turns, ${fmtDuration(Number(r.durationMs) || 0)}`;
  }
  return `${clock(Date.parse(e.at))}  +${fmtDuration(Date.parse(e.at) - t0).padStart(6)}  ${e.type.padEnd(8)} ${e.key}${extra}`;
}

/** `coder-my-app-14b96e36` is a coder run. */
const roleOf = (dir: string): string => dir.split('-')[0] ?? dir;

export async function watchTicket(stateDir: string, log: EventLog, ticket: string, emit: (line: string) => void, opts: WatchOptions = {}): Promise<TicketState | undefined> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const interval = opts.intervalMs ?? 2000;
  const started = now();
  const runDir = join(stateDir, 'runs', ticket);
  let seq = 0;
  let t0: number | null = null;
  const shown = new Map<string, number>(); // transcript file -> complete lines already shown
  const finished = new Set<string>();
  const logs = new Set<string>();
  let announcedWaiting = false;

  for (;;) {
    for (const e of log.all(ticket).filter((x) => x.seq > seq)) {
      t0 ??= Date.parse(e.at);
      emit(eventLine(e, t0));
      seq = e.seq;
    }

    const agentsDir = join(runDir, 'agents');
    if (existsSync(agentsDir)) {
      for (const dir of readdirSync(agentsDir).sort()) {
        const file = join(agentsDir, dir, 'stream.jsonl');
        if (!existsSync(file)) continue;
        // Only complete lines: the agent may be in the middle of writing one.
        const text = readFileSync(file, 'utf8');
        const complete = text.endsWith('\n') ? text : text.slice(0, text.lastIndexOf('\n') + 1);
        const all = complete.split('\n').filter((l) => l.length > 0);
        for (const line of all.slice(shown.get(file) ?? 0)) {
          for (const a of actionsFromLine(line)) emit(`${clock(now())}            ${roleOf(dir)}: ${a.tool.padEnd(6)} ${oneLine(a.detail, 110)}`);
          const result = resultFromLine(line);
          if (result !== null && !finished.has(file)) {
            finished.add(file);
            emit(`${clock(now())}            ${roleOf(dir)} finished: ${oneLine(result, 140)}`);
          }
        }
        shown.set(file, all.length);
      }
    }

    // The plane starts one log file per check; a new file means a new check has begun.
    if (existsSync(runDir)) {
      for (const round of readdirSync(runDir).filter((d) => /^r\d+$/.test(d)).sort()) {
        const dir = join(runDir, round, 'logs');
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir).sort()) {
          const key = `${round}/${f}`;
          if (logs.has(key)) continue;
          logs.add(key);
          emit(`${clock(now())}            plane ${round}: ${f.replace(/\.log$/, '')}`);
        }
      }
    }

    const state = rebuild(log).get(ticket);
    if (!state && !announcedWaiting && !opts.once) {
      emit(`Waiting for ${ticket} to start…`);
      announcedWaiting = true;
    }
    if (opts.once) return state;
    if (state && FINAL_PHASES.includes(state.phase)) {
      emit(`${ticket}: ${state.phase}${state.stopReason ? ` (${oneLine(state.stopReason, 160)})` : ''}; ${state.agentRuns} agent run(s), $${state.spendUsd.toFixed(2)}${state.gate ? `, gate ${state.gate}` : ''}`);
      return state;
    }
    if (opts.maxMs !== undefined && now() - started >= opts.maxMs) {
      emit(`Stopped watching after ${fmtDuration(now() - started)}; ${ticket} is ${state ? state.phase : 'not started'}.`);
      return state;
    }
    await sleep(interval);
  }
}

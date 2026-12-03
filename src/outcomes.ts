import type { CodeHost } from './prset/codehost.js';
import type { EventLog } from './log/eventlog.js';
import { rebuild } from './log/state.js';

/**
 * How the owner's review of each PR ended, kept as events in the log and counted into a running quality score.
 *
 * The factory has no backtest for its pilot repo, so what the owner does with a PR is the measure of how good it was: merged as
 * opened, merged after the owner changed it, closed without merging, or still waiting. Each state is an append-only
 * `pr-outcome` event; nothing is rewritten, so the history of a PR (open, then merged after edits) stays readable. A ticket is
 * counted once, from the state of all its PRs.
 */

export type OutcomeState = 'open' | 'merged' | 'merged-edited' | 'closed';

export interface PrRef {
  ticket: string;
  repo: string;
  number: number;
  /** The head commit the factory last recorded for the PR (its republish moves it), so a different head at merge time means the owner changed it. */
  openedSha: string;
}

export interface OutcomePayload {
  repo: string;
  number: number;
  state: OutcomeState;
  openedSha: string;
  headSha?: string;
}

const prKey = (r: { ticket: string; repo: string; number: number }): string => `${r.ticket}:${r.repo}:${r.number}`;
const isMerged = (s: OutcomeState): boolean => s === 'merged' || s === 'merged-edited';

/** Every PR the factory opened, with the commit it opened (or last republished) it at. */
export function openedPrs(log: EventLog): PrRef[] {
  const out: PrRef[] = [];
  for (const s of rebuild(log).values()) for (const pr of s.prs) out.push({ ticket: s.ticket, repo: pr.repo, number: pr.number, openedSha: pr.headSha });
  return out;
}

/** The recorded states of each PR, oldest first. */
export function outcomeHistory(log: EventLog): Map<string, OutcomePayload[]> {
  const out = new Map<string, OutcomePayload[]>();
  for (const e of log.all()) {
    if (e.type !== 'pr-outcome') continue;
    const p = e.payload as OutcomePayload;
    const k = prKey({ ticket: e.ticket, repo: p.repo, number: p.number });
    out.set(k, [...(out.get(k) ?? []), p]);
  }
  return out;
}

export interface RefreshResult {
  checked: number;
  recorded: number;
  skipped: number;
  problems: string[];
}

/**
 * Asks the host how each PR stands and appends an event when the state is not the one last recorded. A merged PR is final and is not
 * asked about again. A host that cannot answer for one PR leaves it as it was and is reported, so one bad PR does not hide the rest.
 */
export async function recordOutcomes(log: EventLog, host: Pick<CodeHost, 'prState'> & Partial<Pick<CodeHost, 'headIsVerified'>>): Promise<RefreshResult> {
  const history = outcomeHistory(log);
  const result: RefreshResult = { checked: 0, recorded: 0, skipped: 0, problems: [] };
  for (const ref of openedPrs(log)) {
    const past = history.get(prKey(ref)) ?? [];
    const last = past[past.length - 1];
    if (last && isMerged(last.state)) {
      result.skipped++;
      continue;
    }
    result.checked++;
    let seen;
    try {
      seen = await host.prState(ref.repo, ref.number);
    } catch (err) {
      result.problems.push(`${ref.repo}#${ref.number}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
      continue;
    }
    // The factory's own evidence commit on top of the opened commit is not an edit by the owner.
    const moved = seen.state === 'merged' && !!seen.headSha && seen.headSha !== ref.openedSha && !((await host.headIsVerified?.(ref.repo, ref.openedSha, seen.headSha))?.ok ?? false);
    const state: OutcomeState = seen.state === 'merged' ? (moved ? 'merged-edited' : 'merged') : seen.state;
    if (last?.state === state) continue;
    // A PR still open and never seen before is the state it was opened in: nothing to record until it changes.
    if (!last && state === 'open') continue;
    const payload: OutcomePayload = { repo: ref.repo, number: ref.number, state, openedSha: ref.openedSha, ...(seen.headSha ? { headSha: seen.headSha } : {}) };
    // One event per change of state: the index in the key keeps "closed, then open again" two events, and a second writer racing on the same change loses quietly.
    if (log.append({ key: `pr-outcome:${prKey(ref)}:${past.length}`, type: 'pr-outcome', ticket: ref.ticket, payload }).inserted) result.recorded++;
  }
  return result;
}

/** One ticket's outcome from its PRs: merged only when all merged, still open while any PR waits, closed when none waits and any was closed. */
export function ticketOutcome(states: OutcomeState[]): OutcomeState | null {
  if (states.length === 0) return null;
  if (states.some((s) => s === 'open')) return 'open';
  if (states.some((s) => s === 'closed')) return 'closed';
  return states.some((s) => s === 'merged-edited') ? 'merged-edited' : 'merged';
}

export interface Score {
  /** Tickets with at least one PR. */
  opened: number;
  merged: number;
  mergedEdited: number;
  closed: number;
  open: number;
  /** merged + mergedEdited + closed. */
  decided: number;
  /** Share of decided tickets that were merged, edited or not. Null when nothing is decided. */
  mergeRate: number | null;
  /** Share of decided tickets merged exactly as opened. */
  unchangedRate: number | null;
}

const empty = (): Score => ({ opened: 0, merged: 0, mergedEdited: 0, closed: 0, open: 0, decided: 0, mergeRate: null, unchangedRate: null });

function finish(s: Score): Score {
  s.decided = s.merged + s.mergedEdited + s.closed;
  s.mergeRate = s.decided > 0 ? (s.merged + s.mergedEdited) / s.decided : null;
  s.unchangedRate = s.decided > 0 ? s.merged / s.decided : null;
  return s;
}

export function scoreOf(log: EventLog): Score {
  const history = outcomeHistory(log);
  const byTicket = new Map<string, OutcomeState[]>();
  for (const ref of openedPrs(log)) {
    const past = history.get(prKey(ref)) ?? [];
    byTicket.set(ref.ticket, [...(byTicket.get(ref.ticket) ?? []), past[past.length - 1]?.state ?? 'open']);
  }
  const s = empty();
  for (const states of byTicket.values()) {
    const o = ticketOutcome(states);
    if (!o) continue;
    s.opened++;
    if (o === 'merged') s.merged++;
    else if (o === 'merged-edited') s.mergedEdited++;
    else if (o === 'closed') s.closed++;
    else s.open++;
  }
  return finish(s);
}

/** Adds scores from several workspaces. Tickets are per workspace, so none is counted twice. */
export function combineScores(scores: Score[]): Score {
  const t = empty();
  for (const s of scores) {
    t.opened += s.opened;
    t.merged += s.merged;
    t.mergedEdited += s.mergedEdited;
    t.closed += s.closed;
    t.open += s.open;
  }
  return finish(t);
}

const pct = (n: number | null): string => (n === null ? 'n/a' : `${Math.round(n * 100)}%`);

export function renderScore(s: Score, label = 'PRs'): string[] {
  if (s.opened === 0) return [`${label}: no PR has been opened yet.`];
  return [
    `${label}: ${s.opened} ticket(s) opened PRs. Merged as opened ${s.merged}, merged after your edits ${s.mergedEdited}, closed without merging ${s.closed}, still open ${s.open}.`,
    `  Of the ${s.decided} you decided: ${pct(s.mergeRate)} merged (${pct(s.unchangedRate)} with no edits).${s.open > 0 ? ` ${s.open} still waiting for you.` : ''}`,
  ];
}

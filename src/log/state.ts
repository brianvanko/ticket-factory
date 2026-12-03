import type { EventLog, FactoryEvent } from './eventlog.js';

export type Phase =
  | 'intake'
  | 'planned'
  | 'coding'
  | 'verifying'
  | 'reviewing'
  | 'prs-open'
  | 'done'
  | 'gate-failed'
  | 'needs-info'
  | 'campaign-drafted'
  | 'stopped';

export interface TicketState {
  ticket: string;
  phase: Phase;
  round: number;
  spendUsd: number;
  agentRuns: number;
  gate?: string;
  reached?: string;
  repro?: string;
  prs: { repo: string; number: number; headSha: string }[];
  stopReason?: string;
  lastEventAt: string;
  completedKeys: string[];
}

const PHASE_BY_TYPE: Record<string, Phase> = {
  intake: 'intake',
  base: 'intake',
  plan: 'planned',
  patch: 'coding',
  stage: 'coding',
  branch: 'coding',
  verify: 'verifying',
  review: 'reviewing',
  pr: 'prs-open',
  prset: 'done',
  'gate-failed': 'gate-failed',
  'needs-info': 'needs-info',
  answer: 'intake',
  campaign: 'campaign-drafted',
  stopped: 'stopped',
};

/**
 * Rebuilds every ticket's state from the log. A crash and a planned restart
 * both go through here, so there is one recovery path.
 */
export function rebuild(log: EventLog): Map<string, TicketState> {
  const states = new Map<string, TicketState>();
  for (const e of log.all()) apply(states, e);
  return states;
}

function apply(states: Map<string, TicketState>, e: FactoryEvent): void {
  // What the owner later did with a PR is not part of the ticket's run: it must not move the ticket's phase, its last-event time or its duration.
  if (e.type === 'pr-outcome') return;
  let s = states.get(e.ticket);
  if (!s) {
    s = { ticket: e.ticket, phase: 'intake', round: 0, spendUsd: 0, agentRuns: 0, prs: [], lastEventAt: e.at, completedKeys: [] };
    states.set(e.ticket, s);
  }
  s.lastEventAt = e.at;
  const p = (e.payload ?? {}) as Record<string, unknown>;
  if (e.type === 'receipt') {
    s.spendUsd += Number(p.costUsd ?? 0);
    s.agentRuns += 1;
    return;
  }
  s.completedKeys.push(e.key);
  const phase = PHASE_BY_TYPE[e.type];
  // A stop is cleared by any later progress, which is what a resume produces.
  if (phase) s.phase = phase;
  if (typeof p.round === 'number') s.round = Math.max(s.round, p.round);
  if (e.type === 'verify') {
    s.gate = String(p.gate);
    s.reached = String(p.reached);
    s.repro = String(p.repro);
  }
  if (e.type === 'republish') {
    // A later verification of the commits now on the PR branches: what status shows is the latest.
    const heads = (p.heads ?? {}) as Record<string, string>;
    s.gate = String(p.gate);
    s.reached = String(p.reached);
    s.repro = String(p.repro);
    s.prs = s.prs.map((pr) => ({ ...pr, headSha: heads[pr.repo] ?? pr.headSha }));
  }
  if (e.type === 'pr') {
    s.prs.push({ repo: String(p.repo), number: Number(p.number), headSha: String(p.headSha) });
  }
  if (e.type === 'stopped' || e.type === 'gate-failed') s.stopReason = String(p.reason ?? '');
  if (e.type === 'needs-info') s.stopReason = String(p.question ?? '');
}

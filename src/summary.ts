import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventLog, FactoryEvent } from './log/eventlog.js';
import { rebuild, type TicketState } from './log/state.js';
import { fmtDuration, oneLine } from './trace.js';

/**
 * What the factory has done, across every ticket in a workspace's log: where the money and the time went, how tickets ended,
 * and which flags keep coming back. Everything is read from the event log and the evidence files already on disk.
 */

export interface ReceiptFact {
  role: string;
  model: string;
  /** Null when the run died without reporting a cost. */
  costUsd: number | null;
  turns: number | null;
  durationMs: number;
}

export interface TicketFacts {
  ticket: string;
  phase: TicketState['phase'];
  gate?: string;
  reached?: string;
  repro?: string;
  stopReason?: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  costUsd: number;
  agentRuns: number;
  rounds: number;
  receipts: ReceiptFact[];
  /** Time agents spent working (the sum of the receipts' durations). */
  modelMs: number;
  /** Time from staging a candidate to the verification result, summed over rounds. */
  verifyMs: number;
  /** Kinds of flag in the last round's evidence. */
  flagKinds: string[];
  /** The agent work was done through the handoff runner (a person or another session), so it carries no agent timing. */
  handoff: boolean;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function receiptOf(e: FactoryEvent): ReceiptFact {
  const p = obj(e.payload);
  const r = obj(p.receipt ?? p);
  return { role: String(r.role ?? 'unknown'), model: String(r.model ?? 'unknown'), costUsd: num(r.costUsd), turns: num(r.turns), durationMs: num(r.durationMs) ?? 0 };
}

/** The flag kinds in a ticket's last round of evidence (`r<N>/evidence.json`, not a later re-verification). */
function lastFlagKinds(stateDir: string, ticket: string): string[] {
  const dir = join(stateDir, 'runs', ticket);
  if (!existsSync(dir)) return [];
  const rounds = readdirSync(dir).filter((d) => /^r\d+$/.test(d) && existsSync(join(dir, d, 'evidence.json'))).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const last = rounds[rounds.length - 1];
  if (!last) return [];
  try {
    const e = obj(JSON.parse(readFileSync(join(dir, last, 'evidence.json'), 'utf8')));
    return [...new Set((Array.isArray(e.flags) ? e.flags : []).map((f) => String(obj(f).kind ?? '')).filter(Boolean))];
  } catch {
    return [];
  }
}

export function collectFacts(stateDir: string, log: EventLog, opts: { since?: string; ticket?: string } = {}): TicketFacts[] {
  const states = rebuild(log);
  const byTicket = new Map<string, FactoryEvent[]>();
  // Outcome events record what the owner did later; they are not part of the run, so they do not stretch its duration.
  for (const e of log.all()) if (e.type !== 'pr-outcome') byTicket.set(e.ticket, [...(byTicket.get(e.ticket) ?? []), e]);
  const out: TicketFacts[] = [];
  for (const [ticket, events] of byTicket) {
    const state = states.get(ticket);
    if (!state || events.length === 0) continue;
    if (opts.ticket && ticket !== opts.ticket) continue;
    const startedAt = events[0]!.at;
    if (opts.since && startedAt < opts.since) continue;
    const endedAt = events[events.length - 1]!.at;
    const receipts = events.filter((e) => e.type === 'receipt').map(receiptOf);
    let verifyMs = 0;
    events.forEach((e, i) => {
      if (e.type === 'verify' && i > 0) verifyMs += Math.max(0, Date.parse(e.at) - Date.parse(events[i - 1]!.at));
    });
    out.push({
      ticket,
      phase: state.phase,
      gate: state.gate,
      reached: state.reached,
      repro: state.repro,
      stopReason: state.stopReason,
      startedAt,
      endedAt,
      durationMs: Math.max(0, Date.parse(endedAt) - Date.parse(startedAt)),
      costUsd: state.spendUsd,
      agentRuns: state.agentRuns,
      rounds: events.filter((e) => e.type === 'verify').length,
      receipts,
      modelMs: receipts.reduce((n, r) => n + r.durationMs, 0),
      verifyMs,
      flagKinds: lastFlagKinds(stateDir, ticket),
      handoff: receipts.some((r) => /handoff/i.test(r.model)),
    });
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export interface RoleStats {
  runs: number;
  costUsd: number;
  unknownCostRuns: number;
  avgCostUsd: number;
  avgDurationMs: number;
  avgTurns: number;
}

export interface Summary {
  tickets: number;
  withAgentRuns: number;
  totalCostUsd: number;
  avgCostUsd: number;
  maxCostUsd: number;
  byRole: Record<string, RoleStats>;
  byModel: Record<string, { runs: number; costUsd: number }>;
  /** Medians over tickets that were verified at least once (a median, so one ticket that waited on a person does not skew it). */
  time: { tickets: number; totalMs: number; modelMs: number; verifyMs: number; otherMs: number; leftOut: number } | null;
  phases: Record<string, number>;
  gates: Record<string, number>;
  stopReasons: { reason: string; count: number }[];
  flagKinds: { kind: string; tickets: number }[];
  /** Spend by the UTC day a ticket started. */
  spendByDay: { day: string; costUsd: number }[];
}

const avg = (xs: number[]): number => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

export function summarise(facts: TicketFacts[]): Summary {
  const withRuns = facts.filter((f) => f.agentRuns > 0);
  const byRole: Record<string, RoleStats> = {};
  const byModel: Record<string, { runs: number; costUsd: number }> = {};
  for (const f of facts) {
    for (const r of f.receipts) {
      const s = (byRole[r.role] ??= { runs: 0, costUsd: 0, unknownCostRuns: 0, avgCostUsd: 0, avgDurationMs: 0, avgTurns: 0 });
      s.runs++;
      if (r.costUsd === null) s.unknownCostRuns++;
      else s.costUsd += r.costUsd;
      const m = (byModel[r.model] ??= { runs: 0, costUsd: 0 });
      m.runs++;
      m.costUsd += r.costUsd ?? 0;
    }
  }
  for (const [role, s] of Object.entries(byRole)) {
    const rs = facts.flatMap((f) => f.receipts.filter((r) => r.role === role));
    s.avgCostUsd = s.runs - s.unknownCostRuns > 0 ? s.costUsd / (s.runs - s.unknownCostRuns) : 0;
    s.avgDurationMs = avg(rs.map((r) => r.durationMs));
    s.avgTurns = avg(rs.map((r) => r.turns).filter((t): t is number => t !== null));
  }
  // A handoff ticket's agent work was a person's or another session's, with no timing: its time would all look like "other".
  const verified = facts.filter((f) => f.rounds > 0 && !f.handoff);
  const leftOut = facts.filter((f) => f.rounds > 0 && f.handoff).length;
  const count = (xs: (string | undefined)[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const x of xs) if (x) out[x] = (out[x] ?? 0) + 1;
    return out;
  };
  const reasons = new Map<string, number>();
  for (const f of facts) {
    if (!f.stopReason) continue;
    // Group the same cause across tickets: drop numbers and ticket ids.
    const key = oneLine(f.stopReason.replace(/[A-Z][A-Z0-9]*-\d+/g, '<ticket>').replace(/\d+/g, 'N'), 110);
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  const flags = new Map<string, number>();
  for (const f of facts) for (const k of f.flagKinds) flags.set(k, (flags.get(k) ?? 0) + 1);
  const days = new Map<string, number>();
  for (const f of facts) days.set(f.startedAt.slice(0, 10), (days.get(f.startedAt.slice(0, 10)) ?? 0) + f.costUsd);
  return {
    tickets: facts.length,
    withAgentRuns: withRuns.length,
    totalCostUsd: facts.reduce((n, f) => n + f.costUsd, 0),
    avgCostUsd: avg(withRuns.map((f) => f.costUsd)),
    maxCostUsd: Math.max(0, ...facts.map((f) => f.costUsd)),
    byRole,
    byModel,
    time: verified.length ? { tickets: verified.length, totalMs: median(verified.map((f) => f.durationMs)), modelMs: median(verified.map((f) => f.modelMs)), verifyMs: median(verified.map((f) => f.verifyMs)), otherMs: median(verified.map((f) => Math.max(0, f.durationMs - f.modelMs - f.verifyMs))), leftOut } : null,
    phases: count(facts.map((f) => f.phase)),
    gates: count(facts.map((f) => f.gate)),
    stopReasons: [...reasons].map(([reason, n]) => ({ reason, count: n })).sort((a, b) => b.count - a.count),
    flagKinds: [...flags].map(([kind, tickets]) => ({ kind, tickets })).sort((a, b) => b.tickets - a.tickets),
    spendByDay: [...days].map(([day, costUsd]) => ({ day, costUsd })).sort((a, b) => a.day.localeCompare(b.day)),
  };
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
const list = (o: Record<string, number>): string => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';

export function renderSummary(facts: TicketFacts[], s: Summary): string[] {
  if (facts.length === 0) return ['No tickets in the event log.'];
  const lines: string[] = [];
  lines.push(`${s.tickets} ticket(s), ${s.withAgentRuns} with agent runs. Total ${usd(s.totalCostUsd)}; ${usd(s.avgCostUsd)} on average per ticket that ran agents (most expensive ${usd(s.maxCostUsd)}).`);

  lines.push('', 'Tickets');
  lines.push(`  ${'TICKET'.padEnd(14)}${'OUTCOME'.padEnd(13)}${'GATE'.padEnd(9)}${'LEVEL'.padEnd(7)}${'COST'.padStart(7)}${'TIME'.padStart(9)}  RUNS`);
  for (const f of facts) {
    lines.push(`  ${f.ticket.padEnd(14)}${f.phase.padEnd(13)}${(f.gate ?? '-').padEnd(9)}${`${f.reached ?? '-'}/${f.repro ?? '-'}`.padEnd(7)}${usd(f.costUsd).padStart(7)}${fmtDuration(f.durationMs).padStart(9)}  ${f.agentRuns}`);
  }

  lines.push('', 'Cost by role');
  for (const [role, r] of Object.entries(s.byRole).sort((a, b) => b[1].costUsd - a[1].costUsd)) {
    const share = s.totalCostUsd > 0 ? Math.round((r.costUsd / s.totalCostUsd) * 100) : 0;
    lines.push(`  ${role.padEnd(14)}${String(r.runs).padStart(3)} run(s)  ${usd(r.costUsd).padStart(7)} (${share}%)  avg ${usd(r.avgCostUsd)}, ${fmtDuration(r.avgDurationMs)}, ${r.avgTurns.toFixed(0)} turns${r.unknownCostRuns ? `  [${r.unknownCostRuns} with unknown cost]` : ''}`);
  }
  lines.push('', 'Cost by model');
  for (const [model, m] of Object.entries(s.byModel).sort((a, b) => b[1].costUsd - a[1].costUsd)) lines.push(`  ${model.padEnd(22)}${String(m.runs).padStart(3)} run(s)  ${usd(m.costUsd).padStart(7)}`);

  if (s.time) {
    const t = s.time;
    lines.push('', `Where the time goes (median over ${t.tickets} verified ticket(s); a ticket takes ${fmtDuration(t.totalMs)} at the median)`);
    lines.push(`  agents ${fmtDuration(t.modelMs)}, verification ${fmtDuration(t.verifyMs)}, other ${fmtDuration(t.otherMs)}`);
    lines.push('  "other" is publishing, review and any time the ticket waited on a person, worked out for each ticket before taking the median; the medians need not add to the total');
    if (t.leftOut > 0) lines.push(`  ${t.leftOut} handoff ticket(s), where a person or another session did the agent work, are left out: they carry no agent timing`);
  }

  lines.push('', 'How tickets ended', `  ${list(s.phases)}`, `  gates: ${list(s.gates)}`);
  if (s.stopReasons.length > 0) {
    lines.push('', 'Why tickets stopped');
    for (const r of s.stopReasons.slice(0, 8)) lines.push(`  ${String(r.count).padStart(2)}  ${r.reason}`);
  }
  if (s.flagKinds.length > 0) {
    lines.push('', 'Flags that recur (tickets whose last evidence carried the flag)');
    for (const k of s.flagKinds.slice(0, 8)) lines.push(`  ${String(k.tickets).padStart(2)}  ${k.kind}`);
  }
  if (s.spendByDay.length > 0) {
    lines.push('', 'Spend by day (the day a ticket started)');
    for (const d of s.spendByDay) lines.push(`  ${d.day}  ${usd(d.costUsd)}`);
  }
  return lines;
}

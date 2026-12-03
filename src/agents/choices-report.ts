import type { EventLog } from '../log/eventlog.js';
import { rebuild } from '../log/state.js';
import { CHOICE_EVENT, type PlaybookChoiceRecord } from './playbook-choice.js';

/**
 * `factory playbooks --choices`: for every ticket that has a recorded choice, what the agent named, what the engine's old rule would
 * have used, which was used, and how the ticket ended. Ticket ids only, never ticket text. The point is to see where the agent and the
 * old rule differ and whether the agent chose well.
 */
export interface ChoiceRow {
  ticket: string;
  agent: string | null;
  engineRule: string | null;
  engineSource: string;
  used: string | null;
  source: string;
  designed: boolean;
  gate: string;
  verdict: string;
}

export function choiceRows(log: EventLog): ChoiceRow[] {
  const states = rebuild(log);
  const rows: ChoiceRow[] = [];
  for (const [ticket, s] of states) {
    const events = log.all(ticket).filter((e) => e.type === CHOICE_EVENT);
    const last = events[events.length - 1];
    if (!last) continue;
    const c = last.payload as PlaybookChoiceRecord;
    const review = log.get<{ review?: { verdict?: string } | null }>(`review:${ticket}:r${s.round}`)?.payload;
    rows.push({
      ticket,
      agent: c.agentChoice,
      engineRule: c.engineRule,
      engineSource: c.engineSource,
      used: c.used,
      source: c.source,
      designed: c.designed,
      gate: s.gate ?? s.phase,
      verdict: review?.review?.verdict ?? '-',
    });
  }
  return rows.sort((a, b) => a.ticket.localeCompare(b.ticket, undefined, { numeric: true }));
}

/** An agent choice that differs from what the engine's old rule would have used. A ticket where the agent named nothing is not a disagreement. */
export const disagrees = (r: ChoiceRow): boolean => r.agent !== null && r.agent !== r.engineRule;

export function renderChoices(rows: ChoiceRow[]): string[] {
  if (rows.length === 0) return ['No ticket has a recorded playbook choice yet.'];
  const cell = (s: string | null, w: number): string => (s ?? '-').padEnd(w);
  const lines = [`${'ticket'.padEnd(12)} ${'agent named'.padEnd(18)} ${'old rule'.padEnd(26)} ${'used'.padEnd(26)} ${'gate'.padEnd(12)} review`];
  for (const r of rows) {
    lines.push(`${cell(r.ticket, 12)} ${cell(r.agent, 18)} ${cell(`${r.engineRule ?? '-'} (${r.engineSource})`, 26)} ${cell(`${r.used ?? '-'} (${r.source}${r.designed ? ', own procedure' : ''})`, 26)} ${cell(r.gate, 12)} ${r.verdict}`);
  }
  const differ = rows.filter(disagrees);
  const designed = rows.filter((r) => r.designed).length;
  lines.push('', `${rows.length} ticket(s); the agent named a different playbook from the old rule on ${differ.length}${differ.length > 0 ? ` (${differ.map((r) => r.ticket).join(', ')})` : ''}; it designed its own procedure on ${designed}.`);
  return lines;
}

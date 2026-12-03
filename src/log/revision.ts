import type { EventLog } from './eventlog.js';

/**
 * A ticket that ended in `needs-info` is planned again once the owner answers. Each answer is a new revision: the base
 * commits, the plan and the question are keyed by revision, so the old plan stays in the log and the new one is made
 * against the default branch as it is now, with the answers added to the ticket text.
 */
export interface Answer {
  text: string;
  at: string;
  /** The tracker's own ids for the comments this answer came from (a Jira comment id), so one comment is recorded once. */
  ids?: string[];
}

export function answersFor(log: EventLog, id: string): Answer[] {
  const out: Answer[] = [];
  for (let n = 1; ; n++) {
    const e = log.get<Answer>(`answer:${id}:${n}`);
    if (!e) return out;
    out.push(e.payload);
  }
}

export const revision = (log: EventLog, id: string): number => answersFor(log, id).length;

/** `plan:T-1` for the first revision, `plan:T-1:a2` for the second answer's. */
export const revKey = (prefix: string, id: string, rev: number): string => (rev === 0 ? `${prefix}:${id}` : `${prefix}:${id}:a${rev}`);

/** Ids of the tracker comments already recorded as answers. */
export const recordedAnswerIds = (log: EventLog, id: string): Set<string> => new Set(answersFor(log, id).flatMap((a) => a.ids ?? []));

export function recordAnswer(log: EventLog, id: string, text: string, ids?: string[]): number {
  const n = answersFor(log, id).length + 1;
  log.append({ key: `answer:${id}:${n}`, type: 'answer', ticket: id, payload: { text, at: new Date().toISOString(), ...(ids ? { ids } : {}) } });
  return n;
}

export function withAnswers<T extends { description: string }>(ticket: T, answers: Answer[]): T {
  if (answers.length === 0) return ticket;
  return { ...ticket, description: `${ticket.description}\n\n## Answers from the owner (to the questions the factory asked)\n\n${answers.map((a, i) => `${i + 1}. ${a.text}`).join('\n')}` };
}

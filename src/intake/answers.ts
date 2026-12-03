import { createHash } from 'node:crypto';
import type { EventLog } from '../log/eventlog.js';
import { recordAnswer, recordedAnswerIds } from '../log/revision.js';
import type { Tracker, TrackerAnswer } from './tracker.js';

/** The owner's answers on a ticket since `since`, with the tracker's own id for each. A tracker that cannot be read gives none. */
export async function readAnswers(tracker: Tracker, id: string, since: string): Promise<TrackerAnswer[]> {
  try {
    if (tracker.answersWithIds) return await tracker.answersWithIds(id, since);
    return ((await tracker.answers?.(id, since)) ?? []).map((text) => ({ id: createHash('sha256').update(text).digest('hex').slice(0, 16), text }));
  } catch {
    return [];
  }
}

/**
 * Records each answer once, by the tracker's id for it. The service and `factory run` / `resume` both use this, so a ticket that
 * is answered on the tracker is picked up whichever of them runs next, and an answer is never recorded twice.
 * Returns how many answers were found (recorded now or earlier) and how many were new.
 */
export async function recordNewAnswers(log: EventLog, tracker: Tracker, id: string, since: string): Promise<{ found: number; recorded: number }> {
  const answers = await readAnswers(tracker, id, since);
  if (answers.length === 0) return { found: 0, recorded: 0 };
  const known = recordedAnswerIds(log, id);
  const fresh = answers.filter((a) => !known.has(a.id));
  if (fresh.length > 0) recordAnswer(log, id, fresh.map((a) => a.text).join('\n\n'), fresh.map((a) => a.id));
  return { found: answers.length, recorded: fresh.length };
}

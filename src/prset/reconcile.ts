import type { CodeHost, MergeIntent } from './codehost.js';
import type { PrSetMember } from './render.js';

export interface SetReconciliation {
  /** Members the host says are merged, and that match what the factory wrote down it intended: the factory's own merges. */
  merged: { repo: string; number: number; mergedSha: string }[];
  /** Members it says are not (open, or closed without a merge). */
  unmerged: { repo: string; number: number; state: 'open' | 'closed' }[];
  /**
   * Members that are merged but do not match: no recorded intent, or a different head, a different destination, or a merge
   * commit that is not in the destination's history. Probably a person's merge. They are never adopted as the factory's and
   * nothing is reverted for them: the factory cannot tell what they are.
   */
  anomalies: { repo: string; number: number; why: string }[];
  /** Some of the factory's own merges are done and some members are not: the integration branches are in a state no one verified. */
  half: boolean;
}

/**
 * Compares a PR set with what the code host really holds. The event log and the host cannot be written together, so after a
 * crash they can disagree: a PR may be merged that the log never recorded. This reads the host (one call per PR, no writes).
 *
 * A merge is the factory's only if it matches the intent the factory logged BEFORE it asked for the merge (PR, head commit and
 * destination) and its merge commit is really in the destination. A PR a person retargeted and merged does not match, so it is
 * reported as an anomaly rather than adopted, and no revert is opened for it.
 */
export async function reconcileSet(codehost: Pick<CodeHost, 'mergeState'>, members: PrSetMember[], intents: Map<string, MergeIntent>): Promise<SetReconciliation> {
  const out: SetReconciliation = { merged: [], unmerged: [], anomalies: [], half: false };
  for (const m of members) {
    const s = await codehost.mergeState(m.repo, m.number);
    if (s.state === 'merged' && s.mergedSha) {
      const intent = intents.get(m.repo);
      const problems: string[] = [];
      if (!intent) problems.push('the factory never recorded an intent to merge it');
      else {
        if (intent.number !== m.number) problems.push(`the recorded intent was for PR #${intent.number}`);
        if (s.headSha !== intent.headSha) problems.push(`it merged head ${s.headSha?.slice(0, 8) ?? '(unknown)'}, not the recorded ${intent.headSha.slice(0, 8)}`);
        if (s.base !== intent.base) problems.push(`it merged into ${s.base ?? '(unknown)'}, not the recorded ${intent.base}`);
        if (s.onBase !== true) problems.push('the merge commit is not in the destination branch history');
      }
      if (problems.length > 0) out.anomalies.push({ repo: m.repo, number: m.number, why: problems.join('; ') });
      else out.merged.push({ repo: m.repo, number: m.number, mergedSha: s.mergedSha });
    } else out.unmerged.push({ repo: m.repo, number: m.number, state: s.state === 'closed' ? 'closed' : 'open' });
  }
  out.half = out.merged.length > 0 && out.unmerged.length > 0;
  return out;
}

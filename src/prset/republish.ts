import { latestChoice } from '../agents/playbook-choice.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceLinksFromLog } from './evidence-links.js';
import { revision } from '../log/revision.js';
import { requestNotes } from '../mcp/requests.js';
import type { Tracker } from '../intake/tracker.js';
import type { EventLog } from '../log/eventlog.js';
import { rebuild } from '../log/state.js';
import type { Context } from '../config.js';
import { checkReview, type CheckedReview } from '../review/reviewer.js';
import { sha256 } from '../verify/cache.js';
import type { AgentNote, EvidenceManifest } from '../verify/evidence.js';
import { requestFromLog, verifyInputFrom } from '../verify/request.js';
import { writeEvidenceFiles } from '../verify/report.js';
import type { Verifier } from '../verify/verifier.js';
import { VERIFICATION_CHECK, type CodeHost } from './codehost.js';
import { fileChanges, prTitle, renderPrBody, statusNote, type PrSetMember, type RenderInput } from './render.js';
import type { Staging } from './staging.js';

/**
 * Brings a ticket's PRs up to date after a commit was added to a PR branch by hand (a correction to a document, a fix to a nit),
 * or after the format of the PR description changed. It looks at where each branch is now, has the plane verify those exact
 * commits, and rewrites each PR's title, description and `factory/verification` status from the new evidence. The reviewer is
 * not run again, so its findings are kept and the description says which commit they were written for.
 *
 * Nothing is pushed: the commit is whatever a person put on the branch. A failed gate is shown as failed.
 */

export interface RepublishDeps {
  ctx: Context;
  log: EventLog;
  tracker: Pick<Tracker, 'get'>;
  codehost: CodeHost;
  staging: Staging;
  verifier: Verifier;
  /** Where to put the evidence of this run. */
  outDir: (id: string) => string;
}

export interface RepublishResult {
  id: string;
  /** Nothing to do: every branch is where the last verification left it. */
  nothing: boolean;
  changed: { repo: string; number: number; from: string; to: string }[];
  evidence?: EvidenceManifest;
  evidenceDir?: string;
}

interface Republished {
  round: number;
  gate: string;
  reached: string;
  repro: string;
  heads: Record<string, string>;
}

const short = (sha: string): string => sha.slice(0, 7);

/** The commits the last verification (the run's own, or the latest republish) vouches for, by repo. */
function recordedHeads(log: EventLog, id: string, members: PrSetMember[]): Record<string, string> {
  const last = log.all(id).filter((e) => e.type === 'republish').pop()?.payload as Republished | undefined;
  return Object.fromEntries(members.map((m) => [m.repo, last?.heads[m.repo] ?? m.headSha]));
}

export async function republish(d: RepublishDeps, id: string, opts: { force?: boolean } = {}): Promise<RepublishResult> {
  const { ctx, log } = d;
  const state = rebuild(log).get(id);
  if (!state || state.prs.length === 0) throw new Error(`${id} has no PR set to republish`);

  const members: PrSetMember[] = state.prs.map((p) => {
    const ev = log.get<PrSetMember>(`pr:${p.repo}:${id}`)?.payload;
    if (!ev) throw new Error(`${id}: the log has no record of the PR for ${p.repo}`);
    return ev;
  });
  const recorded = recordedHeads(log, id, members);

  const current: Record<string, string> = {};
  // A branch tip that is the recorded commit plus the factory's evidence commit is not a change to what was verified.
  const evidenceTip: Record<string, string> = {};
  for (const m of members) {
    const head = await d.codehost.findBranch(m.repo, m.branch);
    if (!head) throw new Error(`${m.repo}: branch ${m.branch} is gone`);
    if (head !== recorded[m.repo] && d.codehost.headIsVerified && (await d.codehost.headIsVerified(m.repo, recorded[m.repo]!, head)).ok) {
      current[m.repo] = recorded[m.repo]!;
      evidenceTip[m.repo] = head;
    } else current[m.repo] = head;
  }
  const changed = members.filter((m) => current[m.repo] !== recorded[m.repo]).map((m) => ({ repo: m.repo, number: m.number, from: recorded[m.repo]!, to: current[m.repo]! }));
  if (changed.length === 0 && !opts.force) return { id, nothing: true, changed: [] };

  // Make every commit available to the plane: staging mirrors the real host's branches.
  for (const m of members) await d.staging.prepare(m.repo);

  const ticket = await d.tracker.get(id);
  const base = requestFromLog(log, id, ticket);
  const req = { ...base, repos: base.repos.map((r) => ({ ...r, headSha: current[r.name] ?? r.headSha })) };
  const evidenceDir = d.outDir(id);
  mkdirSync(evidenceDir, { recursive: true });
  const input = verifyInputFrom(ctx, req, evidenceDir, {});
  const evidence = await d.verifier.verify(input);
  writeEvidenceFiles(evidenceDir, evidence);

  // The reviewer's findings are kept; whether they are still backed by passing evidence is checked again.
  const reviewed = log.get<CheckedReview & { round: number }>(`review:${id}:r${state.round}`)?.payload;
  const review: CheckedReview = reviewed?.review
    ? checkReview(reviewed.review, evidence)
    : { valid: false, review: null, problems: ['there is no review in the log for this ticket'] };
  const claims: Record<string, AgentNote | null> = Object.fromEntries(
    base.repos.map((r) => [r.name, log.get<{ claims?: AgentNote | null }>(`patch:${r.name}:${id}:r${state.round}`)?.payload.claims ?? null]),
  );
  const changes: Record<string, ReturnType<typeof fileChanges>> = {};
  for (const r of req.repos) changes[r.name] = fileChanges(await d.staging.diff(r.name, r.baseSha, r.headSha));

  const updated: PrSetMember[] = members.map((m) => ({ ...m, headSha: current[m.repo]!, ...(evidenceTip[m.repo] ? { evidenceSha: evidenceTip[m.repo]! } : {}) }));
  // The evidence the factory put in the branches stays in the PR text, read back from the log.
  const evidenceFolder = Object.fromEntries(updated.flatMap((m) => { const l = evidenceLinksFromLog(log, d.codehost, m.repo, id, ctx.config.evidence.dir); return l && m.evidenceSha ? [[m.repo, l] as const] : []; }));
  const moved = changed.map((c) => `${c.repo} ${short(c.from)} to ${short(c.to)}`).join(', ');
  const reviewNote = changed.length > 0 ? `This review was written for the commits the factory opened the PR with. Commits added since: ${moved}. The reviewer was not run again.` : undefined;
  const playbookChoice = latestChoice(log.all(id));
  const agentRequests = requestNotes(d.log, id, revision(d.log, id));
  const input2: RenderInput = { ticket, plan: base.plan, evidence, review, members: updated, mergeOrder: base.plan.repos.map((r) => r.name), claims, changes, ...(playbookChoice ? { playbookChoice } : {}), ...(reviewNote ? { reviewNote } : {}), ...(Object.keys(evidenceFolder).length > 0 ? { evidenceFolder } : {}), ...(agentRequests.length > 0 ? { agentRequests } : {}) };
  for (const m of updated) {
    await d.codehost.updatePr(m.repo, m.number, { body: renderPrBody(input2, m.repo), headSha: m.evidenceSha ?? m.headSha, title: prTitle(ticket, m.repo, evidence) });
    await d.codehost.recordCheck(m.repo, m.headSha, VERIFICATION_CHECK, evidence.gate, statusNote(review, evidence));
    if (m.evidenceSha) await d.codehost.recordCheck(m.repo, m.evidenceSha, VERIFICATION_CHECK, evidence.gate, statusNote(review, evidence));
  }

  const payload: Republished & { from: Record<string, string>; evidenceDir: string } = {
    round: state.round,
    gate: evidence.gate,
    reached: evidence.reached,
    repro: evidence.repro.grade,
    heads: current,
    from: recorded,
    evidenceDir: join(evidenceDir),
  };
  log.append({ key: `republish:${id}:${sha256(JSON.stringify(current)).slice(0, 12)}`, type: 'republish', ticket: id, payload });
  return { id, nothing: false, changed, evidence, evidenceDir };
}

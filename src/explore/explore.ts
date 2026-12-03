import { createHash } from 'node:crypto';
import type { AgentRunner, ExploreInput } from '../agents/runner.js';
import type { Limits } from '../budget/limits.js';
import type { Context } from '../config.js';
import type { Ticket, Tracker } from '../intake/tracker.js';
import type { EventLog } from '../log/eventlog.js';
import { plain } from '../service/triggers.js';
import { run } from '../util/exec.js';
import { gitEnv, revParse } from '../util/git.js';
import { redactEmails } from '../util/pii.js';
import { ExplorationBatchSchema, type Exploration } from './schema.js';

export interface CheckedEvidence {
  claim: string;
  repo: string;
  file: string;
  line?: number;
  held: boolean;
  /** The file exists at the commit the explorer read, and the line (when given) is inside it. The factory looked, not the agent. */
  verified: boolean;
}

export interface Explored {
  ticket: string;
  /** The tag after the factory's own checks. It can be lower than the explorer's (an `easy-call` it could not back up). */
  tag: Exploration['tag'];
  asked: Exploration['tag'];
  reason: string;
  duplicateOf?: string;
  oneWayDoor: boolean;
  evidence: CheckedEvidence[];
  blastRadius: string[];
  openQuestions: string[];
  /** What the factory changed or dropped, in plain words, so the owner can see it. */
  notes: string[];
}

export interface ExploreOutcome {
  results: Explored[];
  problems: string[];
  costUsd: number;
  /** Tickets whose result was already recorded for the current text of the ticket, so no agent ran for them. */
  reused: string[];
}

export interface ExploreDeps {
  ctx: Context;
  log: EventLog;
  tracker: Tracker;
  runner: AgentRunner;
  limits: Limits;
}

const MAX_TICKETS = 40;
const ticketNumber = (id: string): { prefix: string; n: number } => {
  const m = /^(.*)-(\d+)$/.exec(id)!;
  return { prefix: m[1]!, n: Number(m[2]) };
};

/** Changes whenever the ticket's words change, so a ticket that was edited is explored again and one that was not is not. */
export const revisionOf = (t: Ticket): string => createHash('sha256').update(`${t.title}\n${t.description}\n${t.kind}`).digest('hex').slice(0, 12);

export const keyOf = (id: string, t: Ticket): string => `explore:${id}:${revisionOf(t)}`;

/** True when `file` is a plain relative path inside the repo. It is only ever handed to `git show <sha>:<file>`. */
const safePath = (file: string): boolean => !file.startsWith('/') && !file.split('/').includes('..') && !file.includes('\0') && !file.includes('\n');

async function checkEvidence(ctx: Context, shas: Record<string, string>, e: Exploration['evidence'][number]): Promise<CheckedEvidence> {
  const base: CheckedEvidence = { claim: plain(e.claim, 300), repo: plain(e.repo, 80), file: plain(e.file, 300), line: e.line, held: e.held, verified: false };
  const cfg = ctx.serviceMap.repos[e.repo];
  const sha = shas[e.repo];
  if (!cfg || !sha || !safePath(e.file)) return base;
  const r = await run('git', ['show', `${sha}:${e.file}`], { cwd: cfg.path, env: gitEnv(), timeoutMs: 15_000 });
  if (r.code !== 0) return base;
  if (e.line !== undefined) {
    const lines = r.stdout.endsWith('\n') ? r.stdout.split('\n').length - 1 : r.stdout.split('\n').length;
    if (e.line > lines) return base;
  }
  return { ...base, verified: true };
}

/**
 * Judges one exploration. The explorer's tag is a claim. `easy-call` means a pull request could land without the owner
 * deciding anything, so it is kept only when every check below holds, and otherwise lowered to `needs-a-human` with the
 * reason written down. Nothing here can raise a tag, close a ticket or start work.
 */
export function judge(raw: Exploration, evidence: CheckedEvidence[], batch: string[]): Explored {
  const notes: string[] = [];
  let duplicateOf: string | undefined;
  if (raw.duplicateOf) {
    const me = ticketNumber(raw.ticket);
    const other = batch.includes(raw.duplicateOf) && raw.duplicateOf !== raw.ticket ? ticketNumber(raw.duplicateOf) : null;
    if (other && other.prefix === me.prefix && other.n < me.n) duplicateOf = raw.duplicateOf;
    else notes.push(`The explorer called this a duplicate of ${plain(raw.duplicateOf, 40)}, which is not an older ticket in the same batch. The claim was dropped.`);
  }

  let tag = raw.tag;
  const lower = (why: string): void => {
    if (tag === 'easy-call') tag = 'needs-a-human';
    notes.push(`Lowered from easy-call: ${why}`);
  };
  if (raw.tag === 'easy-call') {
    if (evidence.length === 0) lower('no evidence was given.');
    else if (evidence.some((e) => !e.verified)) lower(`${evidence.filter((e) => !e.verified).length} piece(s) of evidence point at a file or line the factory could not find.`);
    if (evidence.some((e) => !e.held)) lower('the code disagrees with something the ticket says.');
    if (raw.openQuestions.length > 0) lower('there are open questions for a person.');
    if (raw.blastRadius.length === 0) lower('it does not say what the change would touch.');
    if (raw.oneWayDoor) lower('it is a one-way door.');
    if (duplicateOf) lower(`it duplicates ${duplicateOf}.`);
  }

  return {
    ticket: raw.ticket,
    tag,
    asked: raw.tag,
    reason: plain(raw.reason, 400),
    duplicateOf,
    oneWayDoor: raw.oneWayDoor,
    evidence,
    blastRadius: raw.blastRadius.map((s) => plain(s, 300)),
    openQuestions: raw.openQuestions.map((s) => plain(s, 300)),
    notes,
  };
}

export function renderExploration(x: Explored): string {
  const lines: string[] = [];
  lines.push(`Factory triage: **${x.tag}**. ${x.reason}`);
  if (x.duplicateOf) lines.push('', `Looks like a duplicate of ${x.duplicateOf} (the older ticket). Nothing was closed; that is yours to do.`);
  lines.push('', x.oneWayDoor ? 'This is a **one-way door**: a revert would not undo it.' : 'This looks like a two-way door: a revert would undo it.');
  if (x.evidence.length > 0) {
    lines.push('', 'Checked against the code:');
    for (const e of x.evidence) lines.push(`- ${e.held ? 'holds' : 'DOES NOT HOLD'}${e.verified ? '' : ' (place not found)'}: ${e.claim} (${e.repo}: ${e.file}${e.line ? `:${e.line}` : ''})`);
  }
  if (x.blastRadius.length > 0) {
    lines.push('', 'What a change would touch:');
    for (const b of x.blastRadius) lines.push(`- ${b}`);
  }
  lines.push('', 'Open questions:');
  if (x.openQuestions.length === 0) lines.push('- none listed');
  for (const q of x.openQuestions) lines.push(`- ${q}`);
  for (const n of x.notes) lines.push('', `Note: ${n}`);
  lines.push('', 'This is a read-only look. Nothing was changed, closed or started.');
  return redactEmails(lines.join('\n'));
}

/**
 * Looks at tickets before anything is built: groups duplicates, checks the tickets' claims against the code, and sorts them.
 * One agent run reads the whole batch, so a duplicate is found by comparing tickets side by side. The result is posted to each
 * ticket as one comment. A ticket is explored again only when its words change.
 */
export async function exploreTickets(deps: ExploreDeps, ids: string[]): Promise<ExploreOutcome> {
  const { ctx, log, tracker, runner, limits } = deps;
  const unique = [...new Set(ids)];
  if (unique.length === 0) throw new Error('usage: factory explore <TICKET-ID...>');
  if (unique.length > MAX_TICKETS) throw new Error(`explore reads at most ${MAX_TICKETS} tickets at once`);
  const outcome: ExploreOutcome = { results: [], problems: [], costUsd: 0, reused: [] };

  const tickets: Ticket[] = [];
  for (const id of unique) tickets.push(await tracker.get(id));
  const todo = tickets.filter((t) => !log.get(keyOf(t.id, t)));
  for (const t of tickets) if (!todo.includes(t)) outcome.reused.push(t.id);

  if (todo.length > 0) {
    const repos: ExploreInput['repos'] = [];
    const shas: Record<string, string> = {};
    for (const [name, cfg] of Object.entries(ctx.serviceMap.repos)) {
      const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
      if (!sha) {
        outcome.problems.push(`${name}: branch ${cfg.defaultBranch} not found, so it was left out`);
        continue;
      }
      shas[name] = sha;
      repos.push({ name, source: cfg.path, sha });
    }
    const out = await limits.agentRun(todo[0]!.id, (maxCostUsd) =>
      runner.explore({ tickets: todo, repos, model: ctx.config.models.investigator, maxCostUsd }),
    );
    outcome.costUsd = out.receipt.costUsd;
    const parsed = ExplorationBatchSchema.safeParse(out.exploration);
    if (!parsed.success) {
      outcome.problems.push(out.receipt.ok ? 'the explorer wrote no usable explore.json' : `the explorer run failed: ${out.receipt.error ?? 'unknown'}`);
      return outcome;
    }
    const asked = new Set(todo.map((t) => t.id));
    const batch = unique;
    for (const t of todo) {
      const raw = parsed.data.explorations.find((x) => x.ticket === t.id);
      if (!raw) {
        outcome.problems.push(`${t.id}: the explorer did not report on this ticket`);
        continue;
      }
      if (!asked.has(raw.ticket)) continue;
      const evidence = await Promise.all(raw.evidence.map((e) => checkEvidence(ctx, shas, e)));
      const result = judge(raw, evidence, batch);
      await tracker.comment(t.id, keyOf(t.id, t), renderExploration(result));
      await log.once(keyOf(t.id, t), 'explore', t.id, () => result);
    }
  }

  for (const t of tickets) {
    const rec = log.get<Explored>(keyOf(t.id, t));
    if (rec) outcome.results.push(rec.payload);
  }
  return outcome;
}

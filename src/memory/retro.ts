import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EventLog } from '../log/eventlog.js';
import { actionsFromStream, fmtDuration, oneLine, type AgentAction } from '../trace.js';
import { redactEmails } from '../util/pii.js';
import { scrub } from './scrub.js';

/**
 * A retro looks at what the factory recorded about one finished ticket and proposes changes to the environment the agents
 * work in: a check that would have caught a mistake earlier, a rule worth writing down, a step that cost too much. It reads
 * only what the factory already wrote (the event log, the agents' transcripts, each round's evidence) and uses fixed rules, so
 * it costs nothing to run and cannot invent a finding.
 *
 * Nothing here reaches an agent. The output is a file for the owner, like `factory learn`'s. The owner promotes a line with
 * `factory remember`; the factory never writes a lesson into a brief on its own.
 */

export interface Finding {
  category: 'missing-check' | 'reviewer-found' | 'unwritten-rule' | 'flag' | 'navigation' | 'cost';
  /**
   * `mechanical`: a fixed pattern a check could catch (a test, a lint rule, a hook), so the default is to build the check.
   * `judgement`: a call no check could make, so the place for it is a written standard.
   * The sort is a keyword heuristic, and the owner is the one who decides.
   */
  kind: 'mechanical' | 'judgement';
  title: string;
  detail: string;
}

export interface RetroNumbers {
  ticket: string;
  events: number;
  duration: string;
  rounds: number;
  costUsd: number;
  byRole: Record<string, { runs: number; costUsd: number }>;
  finalGate: string;
  finalReached: string;
}

export interface Retro {
  numbers: RetroNumbers;
  findings: Finding[];
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const MECHANICAL = /\b(tests?|lint\w*|types?|typecheck\w*|format\w*|imports?|unused|dead code|naming|rename\w*|assert\w*|style|whitespace|missing guard)\b/i;
export const classify = (text: string): Finding['kind'] => (MECHANICAL.test(text) ? 'mechanical' : 'judgement');

interface Round {
  name: string;
  evidence: Record<string, unknown>;
}

function readRounds(runDir: string): Round[] {
  if (!existsSync(runDir)) return [];
  return readdirSync(runDir)
    .filter((d) => /^r\d+$/.test(d))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .flatMap((name) => {
      const file = join(runDir, name, 'evidence.json');
      return existsSync(file) ? [{ name, evidence: obj(parse(readFileSync(file, 'utf8'))) }] : [];
    });
}

function readAgents(runDir: string): { role: string; actions: AgentAction[] }[] {
  const dir = join(runDir, 'agents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const file = join(dir, name, 'stream.jsonl');
      if (!existsSync(file)) return [];
      return [{ role: name.split('-')[0] ?? name, actions: actionsFromStream(readFileSync(file, 'utf8')) }];
    });
}

const WRITES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const READS = new Set(['Read']);

/** Findings about how an agent found its way: a long search before the first edit, and files it read over and over. */
export function navigationFindings(role: string, actions: AgentAction[]): Finding[] {
  const out: Finding[] = [];
  const firstWrite = actions.findIndex((a) => WRITES.has(a.tool));
  if (firstWrite >= 25) {
    out.push({
      category: 'navigation',
      kind: 'judgement',
      title: `The ${role} took ${firstWrite} actions before its first edit`,
      detail: 'A pointer in the repo\'s notes to where this kind of change lives (the module, the test folder, the command that runs one test) would shorten that.',
    });
  }
  const reads = new Map<string, number>();
  for (const a of actions) if (READS.has(a.tool) && a.detail) reads.set(a.detail, (reads.get(a.detail) ?? 0) + 1);
  const again = [...reads.entries()].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (again.length > 0) {
    out.push({
      category: 'navigation',
      kind: 'judgement',
      title: `The ${role} read the same file three or more times`,
      detail: again.map(([f, n]) => `${oneLine(f, 120)} (${n} times)`).join('; '),
    });
  }
  return out;
}

export function analyse(input: { ticket: string; log: EventLog; stateDir: string }): Retro {
  const { ticket, log, stateDir } = input;
  const events = log.all(ticket);
  const runDir = join(stateDir, 'runs', ticket);
  const rounds = readRounds(runDir);
  const findings: Finding[] = [];

  // Numbers: spend per role, from the receipts the budget recorded.
  const byRole: RetroNumbers['byRole'] = {};
  let costUsd = 0;
  const cacheShares: number[] = [];
  for (const e of events.filter((x) => x.type === 'receipt')) {
    const p = obj(e.payload);
    const r = obj(p.receipt ?? p);
    const role = str(r.role) || 'agent';
    const cost = num(r.costUsd) ?? 0;
    costUsd += cost;
    byRole[role] = { runs: (byRole[role]?.runs ?? 0) + 1, costUsd: (byRole[role]?.costUsd ?? 0) + cost };
    const share = num(r.cacheReadShare);
    // A run that cost nothing read no input, so it says nothing about the cache.
    if (share !== undefined && cost > 0) cacheShares.push(share);
  }
  const t0 = events.length ? Date.parse(events[0]!.at) : 0;
  const t1 = events.length ? Date.parse(events[events.length - 1]!.at) : 0;
  const last = rounds[rounds.length - 1]?.evidence ?? {};
  const numbers: RetroNumbers = { ticket, events: events.length, duration: fmtDuration(t1 - t0), rounds: rounds.length, costUsd, byRole, finalGate: str(last.gate) || 'unknown', finalReached: str(last.reached) || 'none' };

  // A round the gate failed: the coder handed in work that these checks then rejected.
  for (const r of rounds) {
    if (str(r.evidence.gate) !== 'fail') continue;
    const failing = arr(r.evidence.levels)
      .flatMap((l) => arr(obj(l).checks))
      .map(obj)
      .filter((c) => c.passed === false && c.baselineRed !== true)
      .map((c) => str(c.id))
      .filter(Boolean);
    const reasons = arr(r.evidence.reasons).map(str).filter(Boolean);
    findings.push({
      category: 'missing-check',
      kind: 'mechanical',
      title: `Round ${Number(r.name.slice(1)) + 1} failed the gate: ${failing.slice(0, 4).join(', ') || 'see the reasons'}`,
      detail: `${reasons.slice(0, 3).map((x) => oneLine(x, 200)).join(' | ')}. The coder handed this in without seeing it fail. If it can run those commands, the repo's notes should say how; if it can already, a pre-commit hook would catch it before the plane does.`,
    });
  }

  // What the reviewer found after the plane passed the candidate: the plane had no check for it.
  for (const e of events.filter((x) => x.type === 'review')) {
    const p = obj(e.payload);
    const review = obj(p.review);
    const round = num(p.round) ?? 0;
    for (const f of arr(review.fixable).map(str).filter(Boolean)) {
      const kind = classify(f);
      findings.push({
        category: 'reviewer-found',
        kind,
        title: `The reviewer asked for a fix in round ${round + 1} that no check caught`,
        detail: `${oneLine(f, 300)}. ${kind === 'mechanical' ? 'This looks like a fixed pattern: a lint rule, a test or a hook could catch it.' : 'This looks like a judgement call: a line in the repo\'s written standards is the place for it.'}`,
      });
    }
    for (const f of arr(review.followUps).map(str).filter((x) => /no documented rule|no rule|undocumented/i.test(x))) {
      findings.push({ category: 'unwritten-rule', kind: 'judgement', title: 'The reviewer wanted a rule the repo does not have', detail: oneLine(f, 300) });
    }
  }

  // Flags on the final candidate: proof the plane could not give, one line per kind.
  const seen = new Set<string>();
  for (const f of arr(last.flags).map(obj)) {
    const key = str(f.kind);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    findings.push({ category: 'flag', kind: 'judgement', title: `The final candidate was flagged: ${key}`, detail: oneLine(str(f.detail), 300) });
  }

  // How the agents found their way.
  for (const a of readAgents(runDir)) if (a.role === 'coder' || a.role === 'investigator') findings.push(...navigationFindings(a.role, a.actions));

  // Cost: a repeated coder is where a ticket's money goes; a cold prompt cache is money for nothing.
  const coder = byRole.coder;
  if (coder && coder.runs >= 4 && costUsd > 0 && coder.costUsd / costUsd >= 0.6) {
    findings.push({ category: 'cost', kind: 'judgement', title: `The coder ran ${coder.runs} times and was ${Math.round((100 * coder.costUsd) / costUsd)}% of the spend`, detail: `$${coder.costUsd.toFixed(2)} of $${costUsd.toFixed(2)}. Each extra round is a full run of the coder and the plane; see which check failed first (above).` });
  }
  if (cacheShares.length >= 2) {
    const avg = cacheShares.reduce((a, b) => a + b, 0) / cacheShares.length;
    if (avg < 0.3) findings.push({ category: 'cost', kind: 'mechanical', title: `The prompt cache served only ${Math.round(avg * 100)}% of the input`, detail: 'The stable part of a brief should come first so the cache can serve it. Something early in the brief may change from run to run.' });
  }
  return { numbers, findings };
}

export function renderRetro(r: Retro): string {
  const n = r.numbers;
  const lines = [
    `# Retro: ${n.ticket}`,
    '',
    'Proposed by `factory retro` from what the factory recorded. Agents never read this file. Promote a line you agree with using `factory remember <repo> "<text>"`, or turn a mechanical one into a check. The sort into mechanical and judgement is a keyword guess; you decide.',
    '',
    `${n.events} events over ${n.duration}. ${n.rounds} round${n.rounds === 1 ? '' : 's'}, final gate ${n.finalGate}, reached ${n.finalReached}. Agent spend $${n.costUsd.toFixed(2)}: ${Object.entries(n.byRole).map(([role, v]) => `${role} ${v.runs}x $${v.costUsd.toFixed(2)}`).join(', ') || 'none recorded'}.`,
  ];
  const group = (kind: Finding['kind'], heading: string): void => {
    const fs = r.findings.filter((f) => f.kind === kind);
    if (fs.length === 0) return;
    lines.push('', `## ${heading}`, '');
    for (const f of fs) lines.push(`- **${f.title}.** ${f.detail}`);
  };
  group('mechanical', 'Mechanical: build a check');
  group('judgement', 'Judgement: write it down');
  if (r.findings.length === 0) lines.push('', 'Nothing to propose. The ticket ran without a failed round, a reviewer fix, a flag or an unusual cost.');
  return redactEmails(scrub(`${lines.join('\n')}\n`));
}

/** Writes the retro to `<workspace>/memory/proposed/retro-<ticket>.md` and returns the path. */
export function writeRetro(workspaceDir: string, retro: Retro): string {
  const dir = join(workspaceDir, 'memory', 'proposed');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `retro-${retro.numbers.ticket}.md`);
  writeFileSync(file, renderRetro(retro));
  return file;
}

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { stepAsserts } from '../acceptance.js';
import type { AgentRunner, RepoAt } from '../agents/runner.js';
import type { Context } from '../config.js';
import { loadProfile } from '../profile/load.js';
import { JourneySchema } from '../plan/schema.js';
import { findSecrets } from '../sandbox/secret-screen.js';
import { containsEmail } from '../util/pii.js';
import { revParse } from '../util/git.js';
import { checkoutAt, journeysAt, type Probes } from '../verify/standalone.js';
import { assertQuarantineApart, proposedDir } from './paths.js';

/**
 * Drafting hidden cases.
 *
 * An agent drafts cases for a repo, the engine screens each one, runs each on the BASE commit in a throwaway stack, and writes the
 * survivors only to the quarantine folder (`proposedDir`). Nothing here can make a case live: only `factory sealed approve` does.
 *
 * What a caller must know:
 *  - The agent's output is untrusted. A case is kept only if it is a readable journey, asserts something, names a service the
 *    workspace runs, holds no email address or credential-shaped text and is small. Anything else is left out with a reason code.
 *  - The base run says whether a case passes on the code as it stands. It reports counts and case numbers. The run's own folder
 *    (stack log, screenshots, failure text) is deleted when it ends, so no case text reaches a log or the event log.
 *  - `sawRunning` is the engine's record of whether the agent had a browser on the running app. The agent's word never counts.
 *  - Drafting again replaces the earlier drafts of that repo. It never touches a live case.
 */

export const MAX_CASES = 10;
const MAX_CASE_BYTES = 20_000;
const WHY_WITHHELD = '(description withheld: it contained text that looked sensitive)';

export type BaseState = 'passes' | 'did-not-pass' | 'did-not-run';

export interface DraftCaseInfo {
  /** Two digits, in the order the drafter wrote them. */
  id: string;
  slug: string;
  /** The file under the quarantine folder. */
  file: string;
  why: string;
  base: BaseState;
  /** Why a case could not be checked or did not pass, as a code: `failed-on-base`, `needs-other-repos`, `no-stack`, `run-problem`. */
  reason?: string;
}

export interface Drafts {
  repo: string;
  sha: string;
  draftedAt: string;
  sawRunning: boolean;
  cases: DraftCaseInfo[];
  leftOut: { slug: string; reason: string }[];
  unsure: string[];
}

export interface DraftResult {
  ok: boolean;
  repo: string;
  dir: string;
  problems: string[];
  drafted: number;
  passing: number;
  notPassing: number;
  notRun: number;
  leftOut: number;
  sawRunning: boolean;
  costUsd: number;
}

/** Runs a folder of cases on the base commit in a throwaway stack. Returns pass or fail per case file, and never any text from the run. */
export type BaseRun = (ctx: Context, repo: string, sha: string, casesDir: string, scratch: string) => Promise<{ problem?: string; results?: { file: string; passed: boolean }[] }>;

export const runOnBase: BaseRun = async (ctx, repo, sha, casesDir, scratch) => {
  const probes: Probes = {};
  try {
    for (const [n, p] of Object.entries(loadProfile(ctx.paths.workspace, repo).profile.probes)) probes[n] = { service: p.service, sql: p.sql };
  } catch {
    // No profile: a case that uses a probe then fails to run, which is reported as such.
  }
  const checkout = await checkoutAt(ctx, repo, sha, scratch);
  const ran = await journeysAt(ctx, repo, checkout, casesDir, scratch, probes);
  if (ran.problem || !ran.journeys) return { problem: ran.problem ? 'the stack did not run the cases' : 'the stack returned no result' };
  return { results: ran.journeys.map((j) => ({ file: j.file, passed: j.passed })) };
};

const EntrySchema = z.object({ slug: z.string(), why: z.string(), case: z.unknown() });
const DraftSchema = z.object({ cases: z.array(z.unknown()).max(50), unsure: z.array(z.string()).default([]) });
const SLUG = /^[a-z][a-z0-9-]{2,39}$/;

const oneLine = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);
const sensitive = (s: string): boolean => containsEmail(s) || findSecrets(s).length > 0;

/** The services a case may name: every repo's own service and journey targets. */
function knownServices(ctx: Context): Set<string> {
  return new Set(Object.values(ctx.serviceMap.repos).flatMap((r) => [r.service, ...r.targets]));
}

function describeKnown(ctx: Context, repo: string): string {
  const own = ctx.serviceMap.repos[repo]!;
  const all = [...knownServices(ctx)].sort().join(', ');
  return [
    `This repo's service is \`${own.service}\`${own.targets.length ? ` (journey targets: ${own.targets.map((t) => `\`${t}\``).join(', ')})` : ''}.`,
    `Services a case may name as \`target\`: ${all}. A case is checked on the base commit of THIS repo's own stack only, so a case that needs another repo's service is listed as not checked.`,
    `Install: \`${own.commands.install}\`. Unit tests: \`${own.commands.l1}\`.`,
  ].join('\n');
}

export async function draftSealed(ctx: Context, runner: AgentRunner, repo: string, opts: { baseRun?: BaseRun; now?: () => Date } = {}): Promise<DraftResult> {
  const cfg = ctx.serviceMap.repos[repo];
  if (!cfg) throw new Error(`unknown repo: ${repo}`);
  const dir = proposedDir(ctx, repo);
  assertQuarantineApart(ctx, repo);
  const result: DraftResult = { ok: false, repo, dir, problems: [], drafted: 0, passing: 0, notPassing: 0, notRun: 0, leftOut: 0, sawRunning: false, costUsd: 0 };
  // The plane runs the full-stack level, and with it the hidden cases, for every repo that has a stack. `stack.l4` only overrides the defaults.
  if (!cfg.stack) {
    result.problems.push(`${repo} has no stack in the service map, so there is nothing to run hidden cases against`);
    return result;
  }
  const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
  if (!sha) {
    result.problems.push(`${repo}: branch ${cfg.defaultBranch} not found`);
    return result;
  }
  const baseRepos: RepoAt[] = [];
  for (const [name, r] of Object.entries(ctx.serviceMap.repos)) {
    if (!r.stack) continue;
    const s = name === repo ? sha : await revParse(r.path, `refs/heads/${r.defaultBranch}`);
    if (s) baseRepos.push({ name, source: r.path, sha: s });
  }

  const out = await runner.draftSealed({ repo: { name: repo, source: cfg.path, sha }, baseRepos, model: ctx.config.models.investigator, known: describeKnown(ctx, repo), maxCostUsd: ctx.config.budgets.perTicketUsd });
  result.costUsd = out.receipt.costUsd;
  result.sawRunning = out.sawRunning;
  const parsed = DraftSchema.safeParse(out.draft);
  if (!parsed.success) {
    result.problems.push(out.receipt.ok ? 'the drafter wrote no usable draft.json' : `the drafter run failed: ${out.receipt.error ?? 'unknown'}`);
    return result;
  }

  // 1. Screen each entry. A bad entry is left out with a code; the others go on.
  const services = knownServices(ctx);
  const own = new Set([cfg.service, ...cfg.targets]);
  const kept: { slug: string; why: string; text: string; needsOthers: boolean }[] = [];
  const leftOut: Drafts['leftOut'] = [];
  const seen = new Set<string>();
  for (const raw of parsed.data.cases) {
    const entry = EntrySchema.safeParse(raw);
    const slug = entry.success && typeof entry.data.slug === 'string' ? oneLine(entry.data.slug, 40) : '(no slug)';
    const drop = (reason: string): void => void leftOut.push({ slug: SLUG.test(slug) ? slug : '(unnamed)', reason });
    if (!entry.success) { drop('not-a-case'); continue; }
    if (!SLUG.test(entry.data.slug)) { drop('bad-slug'); continue; }
    if (seen.has(entry.data.slug)) { drop('duplicate-slug'); continue; }
    if (kept.length >= MAX_CASES) { drop('too-many'); continue; }
    const text = JSON.stringify(entry.data.case);
    if (text === undefined || Buffer.byteLength(text) > MAX_CASE_BYTES) { drop(text === undefined ? 'not-a-case' : 'too-large'); continue; }
    if (sensitive(text)) { drop(containsEmail(text) ? 'email' : 'secret'); continue; }
    const journey = JourneySchema.safeParse(entry.data.case);
    if (!journey.success) { drop('not-a-case'); continue; }
    if (!journey.data.steps.map(stepAsserts).some((a) => a.any)) { drop('asserts-nothing'); continue; }
    const targets = journey.data.steps.flatMap((s) => ('target' in s ? [s.target] : []));
    if (targets.some((t) => !services.has(t))) { drop('unknown-service'); continue; }
    seen.add(entry.data.slug);
    kept.push({ slug: entry.data.slug, why: sensitive(entry.data.why) ? WHY_WITHHELD : oneLine(entry.data.why, 200), text: JSON.stringify(journey.data, null, 2) + '\n', needsOthers: targets.some((t) => !own.has(t)) });
  }

  // 2. Run the survivors on the base commit, in a scratch folder under the state directory that is deleted afterwards.
  const scratch = join(ctx.paths.state, 'sealed-draft', repo);
  rmSync(scratch, { recursive: true, force: true });
  const casesDir = join(scratch, 'cases');
  mkdirSync(casesDir, { recursive: true });
  const checkable = kept.map((k, i) => ({ k, id: String(i + 1).padStart(2, '0') })).filter((x) => !x.k.needsOthers);
  for (const { k, id } of checkable) writeFileSync(join(casesDir, `${id}-${k.slug}.json`), k.text);
  let base: { problem?: string; results?: { file: string; passed: boolean }[] } = { problem: 'nothing to run' };
  if (checkable.length > 0) {
    try {
      base = await (opts.baseRun ?? runOnBase)(ctx, repo, sha, casesDir, scratch);
    } catch {
      base = { problem: 'the base run threw' };
    } finally {
      // The run's stack log, screenshots and failure text may hold case text. Delete the lot.
      rmSync(scratch, { recursive: true, force: true });
    }
  } else {
    rmSync(scratch, { recursive: true, force: true });
  }

  // 3. Write the quarantine folder: replace the earlier drafts of this repo, never touch a live case.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cases: DraftCaseInfo[] = kept.map((k, i) => {
    const id = String(i + 1).padStart(2, '0');
    const file = `${id}-${k.slug}.json`;
    writeFileSync(join(dir, file), k.text);
    if (k.needsOthers) return { id, slug: k.slug, file, why: k.why, base: 'did-not-run', reason: 'needs-other-repos' };
    if (!base.results) return { id, slug: k.slug, file, why: k.why, base: 'did-not-run', reason: 'run-problem' };
    const r = base.results.find((x) => x.file === file) ?? (base.results.length === checkable.length ? base.results[checkable.findIndex((c) => c.id === id)] : undefined);
    if (!r) return { id, slug: k.slug, file, why: k.why, base: 'did-not-run', reason: 'run-problem' };
    return r.passed ? { id, slug: k.slug, file, why: k.why, base: 'passes' } : { id, slug: k.slug, file, why: k.why, base: 'did-not-pass', reason: 'failed-on-base' };
  });
  const drafts: Drafts = { repo, sha, draftedAt: (opts.now?.() ?? new Date()).toISOString(), sawRunning: out.sawRunning, cases, leftOut, unsure: parsed.data.unsure.map((u) => oneLine(u, 200)).filter((u) => !sensitive(u)).slice(0, 10) };
  writeFileSync(join(dir, 'drafts.json'), JSON.stringify(drafts, null, 2) + '\n');
  writeFileSync(join(dir, 'INDEX.md'), renderIndex(drafts));

  result.drafted = cases.length;
  result.passing = cases.filter((c) => c.base === 'passes').length;
  result.notPassing = cases.filter((c) => c.base === 'did-not-pass').length;
  result.notRun = cases.filter((c) => c.base === 'did-not-run').length;
  result.leftOut = leftOut.length;
  result.ok = cases.length > 0;
  if (cases.length === 0) result.problems.push('the drafter produced no case that passed the screen');
  return result;
}

/** The page the owner reads. One line per case: what it checks and why it matters. No selectors, no case text, no secrets. */
export function renderIndex(d: Drafts): string {
  const lines: string[] = [];
  const by = (state: BaseState): DraftCaseInfo[] => d.cases.filter((c) => c.base === state);
  lines.push(`# Drafted hidden cases for ${d.repo}`, '');
  lines.push(`Drafted ${d.draftedAt.slice(0, 10)} against the base commit ${d.sha.slice(0, 8)}. ${d.sawRunning ? 'The drafter used the agent browser on the running app.' : 'Drafted from code only (not seen running).'}`, '');
  lines.push(`Nothing here runs or counts until you approve it. Read the cases with \`factory sealed show ${d.repo}\`, then \`factory sealed approve ${d.repo}\` or \`factory sealed reject ${d.repo}\`.`, '');
  const section = (title: string, items: DraftCaseInfo[], note?: string): void => {
    if (items.length === 0) return;
    lines.push(`## ${title} (${items.length})`, '');
    if (note) lines.push(note, '');
    for (const c of items) lines.push(`- ${c.id} ${c.slug}: ${c.why}${c.reason ? ` [${c.reason}]` : ''}`);
    lines.push('');
  };
  section('Passes on the current code', by('passes'));
  section('Did not pass on the current code', by('did-not-pass'), 'These are held back from `approve` unless you pass `--force`. A case that fails on the code as it stands is a wrong case or a real bug: read it before you decide.');
  section('Could not be checked', by('did-not-run'), 'These ran nowhere, so nothing says whether they hold. You can approve them, but they are unproven.');
  if (d.leftOut.length > 0) {
    lines.push(`## Left out (${d.leftOut.length})`, '', 'The engine dropped these before you saw them.', '');
    for (const l of d.leftOut) lines.push(`- ${l.slug}: ${l.reason}`);
    lines.push('');
  }
  if (d.unsure.length > 0) {
    lines.push('## The drafter was unsure about', '');
    for (const u of d.unsure) lines.push(`- ${u}`);
    lines.push('');
  }
  return lines.join('\n');
}

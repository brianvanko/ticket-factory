import { toolchainImage } from '../verify/toolchain.js';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { AgentRunner } from '../agents/runner.js';
import type { Receipt } from '../budget/limits.js';
import { loadContext, type Context } from '../config.js';
import { TicketSchema } from '../intake/tracker.js';
import { runTicket, type RunResult } from '../orchestrator.js';
import { changedFiles, cloneAt, git, revParse } from '../util/git.js';
import { matchesAny } from '../util/glob.js';
import { Workbench } from '../verify/docker.js';
import { wire } from '../wiring.js';
import { summariseHumanTests, type HumanTestSummary } from './human-tests.js';

export type { HumanTestSummary } from './human-tests.js';

const CasesSchema = z.object({
  cases: z.array(
    z.object({
      id: z.string(),
      ticket: z.string(),
      /** Per repo: the commit just before the human fix, and the commit with it. */
      repos: z.record(z.object({ base: z.string(), fix: z.string() })),
    }),
  ),
});
export type BacktestCase = z.infer<typeof CasesSchema>['cases'][number];

export interface CaseReport {
  id: string;
  outcome: RunResult['outcome'] | 'error';
  reason?: string;
  gate?: string;
  reached?: string;
  repro?: string;
  rounds: number;
  seconds: number;
  agentRuns: number;
  spendUsd: number;
  cacheReadShare: number;
  /** Share of files the factory and the human both changed, over all files either changed. */
  fileOverlap: number | null;
  /** Do the human fix's own tests pass on the factory's candidate? True only when every one does; a signal, not a verdict. */
  humanTestsPass: boolean | null;
  /**
   * Kept for older reports. True when the gate passed and a human test fails on the candidate. It is NOT a finding of a false green:
   * the first real backtest found that such tests can pin something the ticket never asked for. Read `humanTests` instead.
   */
  suspectedFalseGreen: boolean;
  /** Which human tests failed on the candidate, how many passed and failed, and whether the ticket names what each one is about. */
  humanTests?: HumanTestSummary;
}

export function loadCases(root: string, file = join(root, 'backtest', 'cases.yaml')): BacktestCase[] {
  return CasesSchema.parse(parse(readFileSync(file, 'utf8'))).cases;
}

/**
 * Replays a closed bug: resets each repo to its pre-fix commit, feeds the
 * original ticket to the loop, and compares the result with the human fix.
 * The agents' copy of each repo holds the pre-fix history only.
 */
/**
 * The context one case runs in: the same workspace as the run (so its settings, patch rules, budgets and stack files are the
 * workspace's, not the demo's), a private state folder, and no real code host or tracker. A backtest replays history on private
 * copies. It must never push to a real code host or comment on a real ticket.
 */
export function caseContext(root: Context, state: string): Context {
  const ctx = loadContext({ workspace: root.paths.workspace, state, cache: root.paths.cache });
  Object.assign(ctx.config.adapters, { tracker: 'file', codehost: 'local' });
  ctx.serviceMap = structuredClone(root.serviceMap);
  return ctx;
}

export async function runCase(root: Context, c: BacktestCase, makeRunner: (ctx: Context, c: BacktestCase) => AgentRunner, onProgress: (l: string) => void = () => {}): Promise<CaseReport> {
  const started = Date.now();
  const state = join(root.paths.state, 'backtest', c.id);
  rmSync(state, { recursive: true, force: true });
  const ctx = caseContext(root, state);

  const original: Record<string, { path: string; base: string; fix: string | null }> = {};
  for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) {
    const refs = c.repos[name];
    const base = await revParse(repo.path, refs?.base ?? repo.defaultBranch);
    if (!base) throw new Error(`${c.id}: ${name} has no ref ${refs?.base ?? repo.defaultBranch}`);
    original[name] = { path: repo.path, base, fix: refs ? await revParse(repo.path, refs.fix) : null };
    // The factory works against a copy whose default branch ends at the pre-fix commit.
    const copy = join(state, 'repos', name);
    await cloneAt(repo.path, base, copy);
    await git(copy, ['checkout', '-q', '-b', repo.defaultBranch]);
    await git(copy, ['remote', 'remove', 'origin']);
    repo.path = copy;
  }

  const ticketFile = resolve(root.paths.root, c.ticket);
  const ticket = TicketSchema.parse(JSON.parse(readFileSync(ticketFile, 'utf8')));
  const ticketsDir = join(state, 'tickets');
  mkdirSync(ticketsDir, { recursive: true });
  writeFileSync(join(ticketsDir, `${ticket.id}.json`), JSON.stringify(ticket));

  const wired = wire(ctx, makeRunner(ctx, c), { ticketsDir, plane: { onProgress: (l) => onProgress(`   ${l}`) } });
  const report: CaseReport = { id: c.id, outcome: 'error', rounds: 0, seconds: 0, agentRuns: 0, spendUsd: 0, cacheReadShare: 0, fileOverlap: null, humanTestsPass: null, suspectedFalseGreen: false };
  try {
    const result = await runTicket(wired, ticket.id);
    Object.assign(report, { outcome: result.outcome, reason: result.reason, gate: result.evidence?.gate, reached: result.evidence?.reached, repro: result.evidence?.repro.grade, rounds: result.rounds });

    const receipts = wired.log.all(ticket.id).filter((e) => e.type === 'receipt').map((e) => e.payload as Receipt);
    report.agentRuns = receipts.length;
    report.spendUsd = receipts.reduce((s, r) => s + r.costUsd, 0);
    const input = receipts.reduce((s, r) => s + r.inputTokens + r.cacheReadTokens + r.cacheCreationTokens, 0);
    report.cacheReadShare = input ? receipts.reduce((s, r) => s + r.cacheReadTokens, 0) / input : 0;

    // Compare with the human fix: which files, and do the human's tests pass on our candidate?
    const ours = new Set<string>();
    const theirs = new Set<string>();
    let testsRan = false;
    let testsPass = true;
    let humanOutput = '';
    for (const [name, o] of Object.entries(original)) {
      if (!o.fix) continue;
      const human = await changedFiles(o.path, o.base, o.fix);
      for (const f of human) theirs.add(`${name}/${f.path}`);
      const head = await wired.codehost.findBranch(name, `factory/${ticket.id}`);
      if (!head) continue;
      for (const f of await changedFiles(ctx.serviceMap.repos[name]!.path, o.base, head)) ours.add(`${name}/${f.path}`);
      const cfg = ctx.serviceMap.repos[name]!;
      const humanTests = human.filter((f) => f.status !== 'D' && matchesAny(f.path, cfg.testGlobs)).map((f) => f.path);
      if (humanTests.length === 0) continue;
      onProgress(`   ${name}: running the human fix's tests on the factory candidate`);
      const cand = join(state, 'compare', name, 'cand');
      const fix = join(state, 'compare', name, 'fix');
      await cloneAt(cfg.path, head, cand);
      await cloneAt(o.path, o.fix, fix);
      const bench = new Workbench(await toolchainImage(ctx, cfg.toolchain), cand, ctx.config.agent.memory);
      try {
        const installed = await bench.exec(cfg.commands.install, { timeoutMs: 15 * 60_000 });
        if (installed.code !== 0) continue;
        for (const t of humanTests) await bench.copyIn(join(fix, t), t);
        const res = await bench.exec(`${cfg.commands.testFiles} ${humanTests.map((t) => `'${t.replace(/'/g, `'\\''`)}'`).join(' ')}`, { timeoutMs: 15 * 60_000 });
        testsRan = true;
        humanOutput += `${res.stdout}\n${res.stderr}\n`;
        if (res.code !== 0) testsPass = false;
      } finally {
        await bench.stop();
        rmSync(join(state, 'compare', name), { recursive: true, force: true });
      }
    }
    if (theirs.size > 0 && ours.size > 0) {
      const both = [...ours].filter((f) => theirs.has(f)).length;
      report.fileOverlap = both / new Set([...ours, ...theirs]).size;
    }
    report.humanTestsPass = testsRan ? testsPass : null;
    report.suspectedFalseGreen = report.gate === 'pass' && report.humanTestsPass === false;
    if (testsRan) report.humanTests = summariseHumanTests(humanOutput, `${ticket.title}\n${ticket.description}`);
  } catch (err) {
    report.reason = err instanceof Error ? err.message : String(err);
  } finally {
    wired.log.close();
    report.seconds = Math.round((Date.now() - started) / 1000);
  }
  return report;
}

const pct = (n: number, d: number): string => (d === 0 ? 'n/a' : `${Math.round((100 * n) / d)}%`);

/** Scores a backtest against the week-8 go/no-go table. Two rows need a person. */
export function renderReport(reports: CaseReport[]): string {
  const n = reports.length;
  const reproduced = reports.filter((r) => r.repro === 'R1' || r.repro === 'R2').length;
  const l4 = reports.filter((r) => r.reached === 'L4').length;
  const falseGreen = reports.filter((r) => r.suspectedFalseGreen).length;
  const spend = reports.reduce((s, r) => s + r.spendUsd, 0);
  const lines = [
    '# Backtest report',
    '',
    `${n} case(s). Generated ${new Date().toISOString()}.`,
    '',
    '| Metric | Target to continue | Measured |',
    '|---|---|---|',
    `| Bugs reproduced (R1 or R2) before any fix | at least 60% | ${pct(reproduced, n)} (${reproduced}/${n}) |`,
    `| PR sets reaching L4 evidence | at least 50% | ${pct(l4, n)} (${l4}/${n}) |`,
    `| Fixes a reviewer would merge with minor edits or none | at least 40% | needs a human reviewer |`,
    `| Human tests that fail on a passing candidate (read each: a real false green, or a test that pins something the ticket did not ask for) | each read and explained | ${falseGreen} case(s) to read |`,
    `| Reviewer minutes per PR | below time to write the fix by hand | needs a human reviewer |`,
    `| Model spend per ticket | under your budget | $${n ? (spend / n).toFixed(2) : '0.00'} mean, $${spend.toFixed(2)} total |`,
    '',
    '| Case | Outcome | Gate | Evidence | Repro | Rounds | Human tests pass | File overlap | Agent runs | Spend | Cache-read share | Time |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...reports.map(
      (r) =>
        `| ${r.id} | ${r.outcome} | ${r.gate ?? '-'} | ${r.reached ?? '-'} | ${r.repro ?? '-'} | ${r.rounds} | ${r.humanTestsPass === null ? 'not run' : r.humanTestsPass ? 'yes' : 'NO'} | ${r.fileOverlap === null ? '-' : `${Math.round(r.fileOverlap * 100)}%`} | ${r.agentRuns} | $${r.spendUsd.toFixed(2)} | ${Math.round(r.cacheReadShare * 100)}% | ${r.seconds}s |`,
    ),
  ];
  const toRead = reports.filter((r) => r.suspectedFalseGreen);
  if (toRead.length > 0) {
    lines.push('', '## Human tests that fail on a passing candidate', '', 'The gate passed, and some of the human fix\'s own tests fail on the factory\'s code. That is not a finding by itself. A test can fail because the fix is wrong, or because the test pins something the ticket never asked for. The hint says only whether the ticket uses the words of the test\'s name.', '');
    for (const r of toRead) {
      const t = r.humanTests;
      lines.push(`- ${r.id}: ${t?.passed ?? '?'} passed, ${t?.failed ?? '?'} failed`);
      for (const f of t?.failing ?? []) lines.push(`  - \`${f.id}\` (${f.hint})`);
      if (!t || t.failing.length === 0) lines.push('  - the failing tests could not be named from the runner output; open the log');
    }
  }
  const notes = [
    ...reports.filter((r) => r.reason).map((r) => `- ${r.id}: ${r.reason}`),
    ...toRead.map((r) => `- ${r.id}: a person must read these failures`),
  ];
  if (notes.length) lines.push('', '## Notes', '', ...notes);
  return lines.join('\n') + '\n';
}

export function writeReport(ctx: Context, reports: CaseReport[]): string {
  const dir = join(ctx.paths.state, 'backtest');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), JSON.stringify(reports, null, 2));
  const file = join(dir, 'report.md');
  writeFileSync(file, renderReport(reports));
  return file;
}

export const casesFileExists = (root: string): boolean => existsSync(join(root, 'backtest', 'cases.yaml'));

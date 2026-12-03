import { plain } from '../service/triggers.js';
import { scrub } from '../memory/scrub.js';
import { redactEmails } from '../util/pii.js';
import type { Flag } from './evidence.js';

/**
 * Static analysis of the code itself (SAST), as the plane uses it. A repo opts in by giving `commands.sast`: a command that scans the
 * checkout and writes Semgrep's JSON report (or the same shape from another tool) to the file named in `FACTORY_SAST_OUT`. Semgrep
 * OSS needs no account and no login (the rules download needs the network in the toolchain container):
 *
 *     semgrep scan --config p/default --json --quiet --metrics=off . > "$FACTORY_SAST_OUT"
 *
 * The plane runs it on the base commits and on the candidate (`FACTORY_SAST_SIDE` is `base` or `cand`) and flags only what the change
 * INTRODUCED, never what was already there. It is advisory: it can flag a pull request, never fail it. Findings are matched on the
 * rule, the file and the rule's own message, never on a line number, so code that only moved is not new.
 *
 * Without a login Semgrep leaves the matched source out of its report (`extra.lines` is "requires login"), and this module never
 * copies one anyway: a finding is shown as rule, severity, file and line, and nothing else from the code.
 */
export const SAST_OUT = '/tmp/factory-sast.json';

export type SastSeverity = 'high' | 'medium' | 'low';

export interface SastFinding {
  rule: string;
  severity: SastSeverity;
  file: string;
  line: number;
  /** The rule's own message, normalised, used only to tell two findings of one rule apart. */
  message: string;
}

export interface SastReport {
  findings: SastFinding[];
  /** Files the tool reported it could not scan. A count only. */
  errors: number;
  /** Files the tool scanned, when it says. */
  scanned?: number;
}

export interface SastRun {
  exitCode: number;
  timedOut: boolean;
  tail: string;
  /** The text of the file the command wrote, or null when it wrote none. */
  collected: string | null;
}

const clean = (s: string, max: number): string => redactEmails(scrub(plain(s, max)));
const norm = (p: unknown): string => String(p ?? '').replace(/^\.\//, '').replace(/\\/g, '/');
const message = (m: unknown): string => String(m ?? '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 200);

/** Semgrep's ERROR, WARNING and INFO; a tool that says high, medium or low in words is read the same way. */
function severityOf(v: unknown): SastSeverity {
  const s = String(v ?? '').toLowerCase();
  if (s === 'error' || s === 'high' || s === 'critical') return 'high';
  if (s === 'warning' || s === 'medium' || s === 'moderate') return 'medium';
  return 'low';
}

const RANK: Record<SastSeverity, number> = { high: 0, medium: 1, low: 2 };

/**
 * Reads Semgrep's JSON report. A text that is not an object with a `results` list is not a report: that is a problem, never an empty
 * list, because "no findings" and "no report" must not look alike. When the tool says how many files it scanned and it is none, that
 * is a problem too (a wrong folder reads as clean otherwise).
 */
export function parseSast(text: string | null): { report?: SastReport; problem?: string } {
  if (text === null || text.trim() === '') return { problem: 'the SAST command wrote no result file' };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: 'the SAST command wrote no readable result file' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { problem: 'the SAST result is not a report object' };
  const o = json as { results?: unknown; errors?: unknown; paths?: { scanned?: unknown } };
  if (!Array.isArray(o.results)) return { problem: 'the SAST result has no `results` list, so it is not a semgrep report' };
  const scanned = Array.isArray(o.paths?.scanned) ? (o.paths!.scanned as unknown[]).length : undefined;
  if (scanned === 0) return { problem: 'the SAST tool scanned no files' };
  const findings: SastFinding[] = [];
  for (const r of o.results as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') continue;
    const extra = (r.extra ?? {}) as { message?: unknown; severity?: unknown; is_ignored?: unknown };
    if (extra.is_ignored === true) continue;
    const start = (r.start ?? {}) as { line?: unknown };
    findings.push({
      rule: String(r.check_id ?? 'unknown-rule'),
      severity: severityOf(extra.severity),
      file: norm(r.path),
      line: typeof start.line === 'number' ? start.line : 0,
      message: message(extra.message),
    });
  }
  return { report: { findings, errors: Array.isArray(o.errors) ? o.errors.length : 0, ...(scanned === undefined ? {} : { scanned }) } };
}

const keyOf = (f: SastFinding): string => `${f.rule}::${f.file}::${f.message}`;

/**
 * The findings the candidate has more of than the base, by rule, file and message. Counted, so a second eval() of the same kind in
 * the same file is new even though its rule and file are not. Findings that are on the base are never returned.
 */
export function introduced(base: SastReport, cand: SastReport): SastFinding[] {
  const had = new Map<string, number>();
  for (const f of base.findings) had.set(keyOf(f), (had.get(keyOf(f)) ?? 0) + 1);
  const out: SastFinding[] = [];
  for (const f of cand.findings) {
    const k = keyOf(f);
    const n = had.get(k) ?? 0;
    if (n > 0) had.set(k, n - 1);
    else out.push(f);
  }
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
}

/** One-line counts for the log. Counts only, never a rule or a path. */
export const sastCounts = (r: SastReport): string => {
  const by = { high: 0, medium: 0, low: 0 };
  for (const f of r.findings) by[f.severity]++;
  return `${r.findings.length} finding(s) (${by.high} high, ${by.medium} medium, ${by.low} low)${r.errors > 0 ? `, ${r.errors} file(s) the tool could not scan` : ''}`;
};

const failureOf = (run: SastRun, side: string, timeoutMinutes: number): string | undefined => {
  if (run.timedOut) return `the SAST command did not finish on the ${side} commits in ${timeoutMinutes} minutes`;
  if (run.exitCode !== 0) return `the SAST command failed on the ${side} commits (exit ${run.exitCode}): ${clean(run.tail, 200)}`;
  return undefined;
};

const SHOWN = 5;

/**
 * Turns the base and candidate runs into flags for what the change introduced. Never throws and never fails anything: a run that
 * could not finish or be read is `sast-not-run` (never "clean"), because without both reports an old finding cannot be told from a
 * new one.
 */
export function sastFlags(repo: string, base: SastRun, cand: SastRun, limits: { timeoutMinutes: number }): { flags: Flag[]; base?: SastReport; cand?: SastReport } {
  const notRun = (detail: string): { flags: Flag[] } => ({ flags: [{ kind: 'sast-not-run', repo, detail }] });
  const candFail = failureOf(cand, 'candidate', limits.timeoutMinutes);
  if (candFail) return notRun(candFail);
  const baseFail = failureOf(base, 'base', limits.timeoutMinutes);
  if (baseFail) return notRun(`${baseFail}, so what this change introduced cannot be told from what was already there`);
  const c = parseSast(cand.collected);
  if (!c.report) return notRun(`${c.problem} (candidate)`);
  const b = parseSast(base.collected);
  if (!b.report) return notRun(`${b.problem} (base), so what this change introduced cannot be told from what was already there`);

  const added = introduced(b.report, c.report);
  const flags: Flag[] = [];
  if (added.length > 0) {
    const shown = added.slice(0, SHOWN).map((f) => `${clean(f.rule, 100)} (${f.severity}) in ${clean(f.file, 100)}${f.line > 0 ? `:${f.line}` : ''}`);
    const worst = added[0]!.severity;
    flags.push({
      kind: 'sast-finding-added',
      repo,
      detail: `this change introduces ${added.length} finding(s) from the static analysis, the worst ${worst}: ${shown.join('; ')}${added.length > SHOWN ? `; and ${added.length - SHOWN} more` : ''}. Findings that were already on the base are not counted.${c.report.errors > 0 ? ` The tool could not scan ${c.report.errors} file(s).` : ''}`,
    });
  }
  return { flags, base: b.report, cand: c.report };
}

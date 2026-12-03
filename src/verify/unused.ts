import { plain } from '../service/triggers.js';
import { scrub } from '../memory/scrub.js';
import { redactEmails } from '../util/pii.js';
import type { Advisory } from '../security/scan.js';
import type { Flag } from './evidence.js';

/**
 * Unused code and dependencies, as the plane uses them. A repo opts in by giving `commands.unused`: a command that finds code and
 * packages nothing uses and writes knip's JSON report (or the same shape from another tool) to the file named in
 * `FACTORY_UNUSED_OUT`. For a JavaScript or TypeScript repo that is
 *
 *     npx --yes knip --no-exit-code --no-progress --reporter json > "$FACTORY_UNUSED_OUT"
 *
 * The plane runs it on the base commits and on the candidate (`FACTORY_UNUSED_SIDE` is `base` or `cand`) and flags only what the
 * change INTRODUCED, never what was already there. It is advisory: it can flag a pull request, never fail it. Why it matters for
 * security: a package that nothing imports is attack surface and a supply-chain risk that costs nothing to remove, and a guard
 * (an auth, token or validation function) that is written and never called protects nothing.
 *
 * Dead-code counts are logged as counts only. Names are shown, capped, in the flags; no value or file content is.
 */
export const UNUSED_OUT = '/tmp/factory-unused.json';

/** Names of exports that look like a guard. An unused one written by this change is a lead for the reviewer. */
export const GUARD_NAME = /auth|token|session|permission|role|admin|csrf|cors|sanitize|escape|validate/i;

/** `path::name` for everything that is keyed by a file and a name, so the same name in two files stays two findings. */
export interface UnusedReport {
  files: string[];
  /** Dependencies and devDependencies that nothing imports, keyed `package.json::name`. */
  dependencies: string[];
  /** Packages that are imported but not listed in package.json, keyed `importing file::name`. */
  unlisted: string[];
  /** Exported values that nothing imports, keyed `file::name` (types are counted, not named). */
  exports: string[];
  typeExports: number;
  duplicates: number;
}

export interface UnusedRun {
  exitCode: number;
  timedOut: boolean;
  tail: string;
  /** The text of the file the command wrote, or null when it wrote none. */
  collected: string | null;
}

const clean = (s: string, max: number): string => redactEmails(scrub(plain(s, max)));
const norm = (p: unknown): string => String(p ?? '').replace(/^\.\//, '').replace(/\\/g, '/');
const names = (list: unknown): string[] =>
  (Array.isArray(list) ? list : []).flatMap((x) => {
    if (typeof x === 'string') return [x];
    if (x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string') return [(x as { name: string }).name];
    // knip reports one duplicate group as an array of { name }.
    if (Array.isArray(x)) return names(x);
    return [];
  });

/**
 * Reads knip's JSON report. Tolerant on purpose: older versions list `files` at the top level, newer ones put them inside each
 * issue; a field that is missing is empty. A text that is not an object with `issues` or `files` is not a report.
 */
export function parseUnused(text: string | null): { report?: UnusedReport; problem?: string } {
  if (text === null || text.trim() === '') return { problem: 'the unused-code command wrote no result file' };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { problem: 'the unused-code command wrote no readable result file' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { problem: 'the unused-code result is not a report object' };
  const o = json as { files?: unknown; issues?: unknown };
  if (!Array.isArray(o.issues) && !Array.isArray(o.files)) return { problem: 'the unused-code result has neither `issues` nor `files`, so it is not a knip report' };
  const files = new Set<string>(names(o.files).map(norm));
  const dependencies = new Set<string>();
  const unlisted = new Set<string>();
  const exports = new Set<string>();
  let typeExports = 0;
  let duplicates = 0;
  for (const issue of Array.isArray(o.issues) ? (o.issues as Record<string, unknown>[]) : []) {
    if (!issue || typeof issue !== 'object') continue;
    const file = norm(issue.file);
    for (const f of names(issue.files)) files.add(norm(f || file));
    for (const n of [...names(issue.dependencies), ...names(issue.devDependencies)]) dependencies.add(`${file}::${n}`);
    for (const n of names(issue.unlisted)) unlisted.add(`${file}::${n}`);
    for (const n of names(issue.exports)) exports.add(`${file}::${n}`);
    typeExports += names(issue.types).length;
    duplicates += names(issue.duplicates).length;
  }
  return { report: { files: [...files].sort(), dependencies: [...dependencies].sort(), unlisted: [...unlisted].sort(), exports: [...exports].sort(), typeExports, duplicates } };
}

const added = (base: string[], cand: string[]): string[] => {
  const had = new Set(base);
  return cand.filter((k) => !had.has(k));
};
const nameOf = (key: string): string => key.slice(key.indexOf('::') + 2);
const fileOf = (key: string): string => key.slice(0, key.indexOf('::'));

const list = (keys: string[], shown = 8): string => {
  const items = keys.slice(0, shown).map((k) => `${clean(nameOf(k), 80)} (${clean(fileOf(k), 80)})`);
  return items.join(', ') + (keys.length > shown ? `, and ${keys.length - shown} more` : '');
};

/** One-line counts for the log. Counts only, never a name. */
export const unusedCounts = (r: UnusedReport): string =>
  `${r.files.length} unused file(s), ${r.dependencies.length} unused package(s), ${r.unlisted.length} unlisted import(s), ${r.exports.length} unused export(s), ${r.typeExports} unused type(s)`;

const failureOf = (run: UnusedRun, side: string, timeoutMinutes: number): string | undefined => {
  if (run.timedOut) return `the unused-code command did not finish on the ${side} commits in ${timeoutMinutes} minutes`;
  if (run.exitCode !== 0) return `the unused-code command failed on the ${side} commits (exit ${run.exitCode}): ${clean(run.tail, 200)}`;
  return undefined;
};

/**
 * Turns the base and candidate runs into flags for what the change introduced. Never throws and never fails anything: a run that
 * could not finish or be read is `unused-not-run` (never "clean"), because without both reports an old finding cannot be told from a
 * new one.
 */
export function unusedFlags(repo: string, base: UnusedRun, cand: UnusedRun, limits: { timeoutMinutes: number }): { flags: Flag[]; base?: UnusedReport; cand?: UnusedReport } {
  const notRun = (detail: string): { flags: Flag[] } => ({ flags: [{ kind: 'unused-not-run', repo, detail }] });
  const candFail = failureOf(cand, 'candidate', limits.timeoutMinutes);
  if (candFail) return notRun(candFail);
  const baseFail = failureOf(base, 'base', limits.timeoutMinutes);
  if (baseFail) return notRun(`${baseFail}, so what this change introduced cannot be told from what was already there`);
  const c = parseUnused(cand.collected);
  if (!c.report) return notRun(`${c.problem} (candidate)`);
  const b = parseUnused(base.collected);
  if (!b.report) return notRun(`${b.problem} (base), so what this change introduced cannot be told from what was already there`);

  const flags: Flag[] = [];
  const deps = added(b.report.dependencies, c.report.dependencies);
  if (deps.length > 0) {
    flags.push({ kind: 'unused-dependency-added', repo, detail: `${deps.length} package(s) nothing imports were added or left behind by this change: ${list(deps)}. A package that nothing uses is attack surface and costs nothing to remove` });
  }
  const unlisted = added(b.report.unlisted, c.report.unlisted);
  if (unlisted.length > 0) {
    flags.push({ kind: 'unlisted-dependency', repo, detail: `this change imports ${unlisted.length} package(s) that package.json does not list: ${list(unlisted)}. It works only because something else happens to install them` });
  }
  const guards = added(b.report.exports, c.report.exports).filter((k) => GUARD_NAME.test(nameOf(k)));
  if (guards.length > 0) {
    flags.push({ kind: 'auth-export-unused-added', repo, detail: `${guards.length} new export(s) that look like a guard are never called: ${list(guards)}. A check that is written and never used protects nothing; confirm each call site` });
  }
  const files = added(b.report.files, c.report.files);
  if (files.length > 0) {
    flags.push({ kind: 'unused-file-added', repo, detail: `${files.length} file(s) added by this change are imported by nothing: ${files.slice(0, 8).map((f) => clean(f, 100)).join(', ')}${files.length > 8 ? `, and ${files.length - 8} more` : ''}` });
  }
  return { flags, base: b.report, cand: c.report };
}

/**
 * For a security bump: an advisory against a package that the code never imports is fixed by removing the package, which is
 * safer than upgrading it. Says so when the base report shows the package unused and the candidate still carries it.
 */
export function removableFlags(repo: string, advisories: Advisory[], base: UnusedReport | undefined, cand: UnusedReport | undefined): Flag[] {
  if (!base || !cand) return [];
  const unusedBase = new Set(base.dependencies.map(nameOf));
  const unusedCand = new Set(cand.dependencies.map(nameOf));
  const packages = [...new Set(advisories.map((a) => a.package))].filter((p) => unusedBase.has(p) && unusedCand.has(p));
  if (packages.length === 0) return [];
  return [
    {
      kind: 'unused-dependency-removable',
      repo,
      detail: `${packages.slice(0, 8).map((p) => clean(p, 80)).join(', ')}${packages.length > 8 ? `, and ${packages.length - 8} more` : ''}: this package is not imported by the code, so removing it fixes the advisory without an upgrade. This change keeps it`,
    },
  ];
}

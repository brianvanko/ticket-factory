import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, RepoConfig } from '../config.js';
import type { SealedResult } from './evidence.js';
import { Workbench } from './docker.js';
import { isConfigured } from './ladder.js';
import { jestFileState, printedPath } from './test-match.js';
import { toolchainImage } from './toolchain.js';

/**
 * Acceptance tests a person wrote for a ticket live in `<workspace>/acceptance/<TICKET>/overlay/<repo>/`: ordinary test files
 * laid over the repo's own layout. The plane copies them onto a fresh copy of the candidate, runs the repo's test command, and
 * counts the whole overlay as one hidden case. The coder never sees them: they exist only in the workspace and in this container.
 */
export function overlayDirs(acceptanceDir: string, repos: string[]): { repo: string; dir: string }[] {
  return repos.map((repo) => ({ repo, dir: join(acceptanceDir, 'overlay', repo) })).filter((o) => existsSync(o.dir) && statSync(o.dir).isDirectory() && readdirSync(o.dir).length > 0);
}

/** Every file under `dir`, as paths relative to it. */
function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(dir, join(prefix, e.name)) : e.isFile() ? [join(prefix, e.name)] : []));
}
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Did the runner say it ran this file, with at least one test, and none of them skipped? "No test files found for hidden.test.ts"
 * names the file too, so the name alone proves nothing: this looks for the runner's own per-file result line.
 */
export function reportedAsRun(rawOutput: string, file: string, runner: ReturnType<typeof detectRunner>, source?: string): boolean {
  const out = rawOutput.replace(ANSI, '');
  // The path the runner printed for this file, matched on a path boundary: a file with the same name in another folder, or one whose
  // name only ends the same way, is not this file.
  const printed = printedPath(out, file);
  const name = printed === null ? null : escapeRe(printed);
  if (runner === 'vitest') {
    if (name === null) return false;
    // "✓ src/hidden.test.ts (3 tests) 4ms" or "❯ ... (3 tests | 1 failed)"
    const m = new RegExp(`^\\s*[✓❯×✗↓]\\s+${name}\\s+\\((\\d+) tests?([^)]*)\\)`, 'm').exec(out);
    return Boolean(m && Number(m[1]) > 0 && !/skipped/.test(m[2] ?? ''));
  }
  if (runner === 'jest') {
    if (name === null || /no tests found/i.test(out)) return false;
    const j = jestFileState(out, printed);
    if (!j.listed) return false;
    // Verbose output lists the file's tests, so a skip is placed in its file. Without it only the whole run's summary is known, and any
    // skipped test in it keeps the file from counting as run: the summary cannot say which file the skip was in.
    if (j.verbose) return !j.skipped;
    return (j.runSkipped ?? 0) === 0;
  }
  if (runner === 'pytest') {
    if (name === null) return false;
    // Verbose output (what the overlay asks for): "tests/test_hidden.py::test_x PASSED". `-q` prints no file names at all, so
    // the repo's own quiet command cannot be matched; the overlay adds `-v -v`. Every result for the file must be a pass.
    const verbose = [...out.matchAll(new RegExp(`^${name}::\\S.*?\\s(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\\b`, 'gm'))].map((x) => x[1]);
    if (verbose.length > 0) return verbose.every((x) => x === 'PASSED');
    // Default output: "tests/test_hidden.py ..   [100%]", one character per test. A skipped (s) or expected-to-fail (x) test is not a pass.
    const m = new RegExp(`${name}\\s+([.FEsxX]+)`).exec(out);
    return Boolean(m && /\./.test(m[1]!) && !/[sxX]/.test(m[1]!) && !/no tests ran/i.test(out));
  }
  if (runner === 'gotest') {
    // `go test -v` prints "--- PASS: TestName (0.00s)" for each test. Every Test function in the hidden file must have one.
    const names = [...(source ?? '').matchAll(/^func (Test\w+)\(/gm)].map((x) => x[1]!);
    return names.length > 0 && names.every((n) => new RegExp(`^\\s*--- PASS: ${n} `, 'm').test(out) && !new RegExp(`^\\s*--- SKIP: ${n} `, 'm').test(out));
  }
  if (runner === 'cargotest') {
    // `cargo test --test name` prints "Running tests/name.rs (...)" and then one "test result: ok. N passed; 0 failed; 0 ignored" block.
    const block = cargoBlock(out, file);
    return block !== null && block.ok && block.passed > 0 && block.failed === 0 && block.ignored === 0;
  }
  return printed !== null && !/no tests? (found|ran)/i.test(out);
}

/**
 * What `cargo test` printed for one integration test file (a file under `tests/`), or null when it has no block in the output.
 *
 * Cargo prints the "Running tests/name.rs (...)" header on stderr and the "test result: ..." line on stdout. The plane may join the
 * two streams one after the other, so a header cannot be matched to the text that follows it. What holds either way is the order:
 * each target prints one header and then one result line, targets run one after another, and cargo stops at the first target that
 * fails. So the Nth header belongs to the Nth result line. A header with no result line (the target did not build or its binary
 * died) is reported as not ok.
 */
export function cargoBlock(out: string, file: string): { ok: boolean; passed: number; failed: number; ignored: number } | null {
  const rel = cargoIntegrationPath(file);
  if (rel === null) return null;
  const headers = [...out.matchAll(/^\s*(?:Running|Doc-tests)\s+(\S+)/gm)].map((m) => m[1]!);
  const index = headers.indexOf(rel);
  if (index === -1) return null;
  const results = [...out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored/g)];
  const result = results[index];
  if (!result) return { ok: false, passed: 0, failed: 0, ignored: 0 };
  return { ok: result[1] === 'ok', passed: Number(result[2]), failed: Number(result[3]), ignored: Number(result[4]) };
}

/**
 * The path cargo prints for an integration test target, or null for a file that is not one. Cargo makes a test target of each
 * `tests/name.rs` and each `tests/name/main.rs` in the crate root. A source file with inline `#[cfg(test)]` tests is not a target:
 * cargo reports those per crate, not per file.
 */
export function cargoIntegrationPath(file: string): string | null {
  const f = file.replace(/\\/g, '/');
  return /^tests\/[^/]+\.rs$/.test(f) || /^tests\/[^/]+\/main\.rs$/.test(f) ? f : null;
}

/** Which test runner a repo uses, from its test commands and, for Node, its package.json. */
export function detectRunner(cfg: { commands: { l1: string; testFiles: string } }, candDir: string): 'vitest' | 'jest' | 'pytest' | 'node-test' | 'gotest' | 'cargotest' | null {
  const text = `${cfg.commands.testFiles} ${cfg.commands.l1}`;
  if (/\bgo test\b/.test(text)) return 'gotest';
  // Only when the file-targeted command really targets test files (`--test name`, as `factory onboard` writes it). A plain `cargo test`
  // given file paths would treat them as name filters and run nothing, so that older config keeps the whole-suite behaviour.
  if (/\bcargo test\b/.test(text) && /--test\b/.test(cfg.commands.testFiles)) return 'cargotest';
  if (/\bvitest\b/.test(text)) return 'vitest';
  if (/\bjest\b/.test(text)) return 'jest';
  if (/\bpytest\b/.test(text)) return 'pytest';
  if (/node\s+--test/.test(text)) return 'node-test';
  try {
    const pkg = JSON.parse(readFileSync(join(candDir, 'package.json'), 'utf8')) as { scripts?: { test?: string }; dependencies?: object; devDependencies?: object };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, unknown>;
    const script = pkg.scripts?.test ?? '';
    if (/\bvitest\b/.test(script) || 'vitest' in deps) return 'vitest';
    if (/\bjest\b/.test(script) || 'jest' in deps) return 'jest';
    if (/node\s+--test/.test(script)) return 'node-test';
  } catch {
    // not a Node repo
  }
  return null;
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Runs the owner's hidden tests against the candidate. The candidate is untrusted code, so:
 *  - install runs first, with no hidden test in the container, so an install hook cannot read them;
 *  - then the container is taken off the network, and only then are the tests copied in, so nothing can send them out;
 *  - where the runner takes file names (vitest, jest, node --test, pytest) the tests are run by those names, not by the
 *    candidate's whole-suite command, so a test configuration that leaves them out fails ("no test files") instead of
 *    passing, and the run only counts if the runner's own output names every hidden test file.
 * A candidate's own test configuration can still read the hidden tests while they run (they are in the same container). The
 * network cut means it cannot get them out, and what comes back to the plane is a pass or fail, never their content.
 */
export async function runOverlay(ctx: Context, cfg: RepoConfig, candDir: string, overlay: string): Promise<{ passed: boolean | null; detail: string }> {
  // `passed: null` means the tests did not run: a fault in the plane or its environment says nothing about the change, so it is never a failure.
  if (!isConfigured(cfg.commands.testFiles) && !isConfigured(cfg.commands.l1)) return { passed: null, detail: 'the repo has no test command, so the hidden tests could not be run' };
  const image = await toolchainImage(ctx, cfg.toolchain);
  // A scratch copy of the candidate alone; the overlay is added later, inside the container.
  const scratch = mkdtempSync(join(tmpdir(), 'factory-overlay-'));
  cpSync(candDir, scratch, { recursive: true });
  // Its own package store, not the shared cache volume: the hidden tests run in this container, and nothing that runs beside
  // them may leave data where a later online bench could read it.
  const bench = new Workbench(image, scratch, ctx.config.agent.memory, true);
  try {
    const timeoutMs = ctx.config.verification.commandTimeoutMinutes * 60_000;
    const install = await bench.exec(cfg.commands.install, { timeoutMs });
    if (install.code !== 0) return { passed: null, detail: install.timedOut ? 'the install command timed out, so the acceptance tests could not run' : 'the install command failed, so the acceptance tests could not run' };
    if (!(await bench.cutNetwork())) return { passed: null, detail: 'could not take the test container off the network, so the hidden tests were not run' };
    const files = listFiles(overlay);
    for (const f of files) await bench.copyIn(join(overlay, f), f);
    // vitest, jest, node --test and pytest take test files as arguments and print their names. Go works by package, so its
    // file-targeted command runs each file's package and the result is matched by test function name. Rust's file-targeted command
    // turns each `tests/name.rs` into `cargo test --test name`, and the result is read from that file's own "Running" and "test result" lines.
    const runner = detectRunner(cfg, candDir);
    const byFile = runner !== null;
    // pytest's quiet flag (-q) hides file names; two -v raise it back to a level that prints one result line per test.
    const verbosity = runner === 'pytest' ? ' -v -v' : '';
    const run = await bench.exec(byFile ? `${cfg.commands.testFiles}${verbosity} ${files.map(shq).join(' ')}` : cfg.commands.l1, { timeoutMs });
    if (run.timedOut) return { passed: null, detail: 'the acceptance tests timed out, so they say nothing about the change' };
    if (run.code !== 0) return { passed: false, detail: `exit ${run.code}` };
    if (byFile) {
      const output = `${run.stdout}\n${run.stderr}`;
      const unseen = files.filter((f) => !reportedAsRun(output, f, runner, readFileSync(join(overlay, f), 'utf8')));
      if (unseen.length > 0) return { passed: false, detail: `the test runner exited 0 but did not report running ${unseen.length} of ${files.length} hidden test file(s)` };
    }
    return { passed: true, detail: 'passed' };
  } finally {
    await bench.stop();
  }
}

/**
 * Combines the journey part of the acceptance result (from the full stack) with the overlay cases (one per repo). Overlay
 * cases are numbered after the journeys. A failure anywhere fails it; anything that did not run keeps it from passing.
 */
export function mergeAcceptance(journeys: SealedResult | undefined, overlays: { repo: string; passed: boolean | null; detail: string }[]): SealedResult | undefined {
  if (!journeys && overlays.length === 0) return undefined;
  const base = journeys ?? { status: 'passed' as const, total: 0, passed: 0, failedCases: [] };
  const total = base.total + overlays.length;
  const failedCases = [...base.failedCases, ...overlays.flatMap((o, i) => (o.passed === false ? [base.total + i + 1] : []))];
  const notRun = base.status === 'did_not_run' || overlays.some((o) => o.passed === null);
  const passed = base.passed + overlays.filter((o) => o.passed === true).length;
  const status = failedCases.length > 0 ? 'failed' : notRun ? 'did_not_run' : 'passed';
  const reason = status === 'did_not_run' ? [base.status === 'did_not_run' ? base.reason : undefined, ...overlays.filter((o) => o.passed === null).map((o) => `${o.repo}: ${o.detail}`)].filter(Boolean).join('; ') : undefined;
  return { status, total, passed, failedCases, ...(reason ? { reason } : {}) };
}

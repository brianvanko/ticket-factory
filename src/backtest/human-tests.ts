import { failingTests } from '../verify/baseline.js';

/**
 * What a backtest can say about the human fix's own tests when they are run on the factory's candidate. It reads the runner's
 * output and names the tests that fail, with a count of passes and failures, and gives one cheap hint for each failing test:
 * whether the ticket's text names what the test is about. It decides nothing. A failing human test may mean the candidate did not
 * fix the bug, or it may mean the test pins something the ticket never asked for (an exception contract, how a backend is
 * detected, a change in another file). Only a person reading the failure can tell which.
 */
export interface HumanTestFailure {
  id: string;
  hint: TicketHint;
}

export interface HumanTestSummary {
  passed: number | null;
  failed: number | null;
  failing: HumanTestFailure[];
}

export type TicketHint = 'named in the ticket' | 'not named in the ticket';

/** The names of the tests that failed, from pytest, vitest, jest, go test or cargo test output. Unreadable output gives none. */
export function failingHumanTests(output: string): string[] {
  const ids = new Set<string>(failingTests(output));
  for (const line of output.split('\n')) {
    // go test: "--- FAIL: TestName (0.00s)". A subtest line has a slash in its name; its parent is listed on its own line.
    const go = /^\s*--- FAIL: ([A-Za-z_]\w*)(?:\s|$)/.exec(line);
    if (go) ids.add(go[1]!);
    // cargo test: "test name ... FAILED"
    const cargo = /^test (\S+) \.\.\. FAILED\s*$/.exec(line);
    if (cargo) ids.add(cargo[1]!);
  }
  return [...ids];
}

/** How many tests passed and failed, when the output says. `null` means the output did not say, never zero. */
export function humanTestCounts(output: string): { passed: number | null; failed: number | null } {
  // pytest: "=== 2 failed, 19 passed in 3.2s ===" (either part may be missing)
  const py = /^=+ (.*?) in [\d.]+s/m.exec(output);
  if (py && /\b(passed|failed)\b/.test(py[1]!)) {
    return { passed: Number(/(\d+) passed/.exec(py[1]!)?.[1] ?? 0), failed: Number(/(\d+) failed/.exec(py[1]!)?.[1] ?? 0) };
  }
  // vitest and jest: "Tests  1 failed | 5 passed (6)"
  const js = /^\s*Tests:?\s+(.*?)\s*\(?\d*\)?\s*$/m.exec(output);
  if (js && /\b(passed|failed)\b/.test(js[1]!)) {
    return { passed: Number(/(\d+) passed/.exec(js[1]!)?.[1] ?? 0), failed: Number(/(\d+) failed/.exec(js[1]!)?.[1] ?? 0) };
  }
  // cargo: "test result: FAILED. 2 passed; 1 failed; ..."
  const cargo = /test result: \w+\. (\d+) passed; (\d+) failed/.exec(output);
  if (cargo) return { passed: Number(cargo[1]), failed: Number(cargo[2]) };
  // go: count the top-level result lines
  const goPass = [...output.matchAll(/^--- PASS: ([A-Za-z_]\w*)\s/gm)].length;
  const goFail = [...output.matchAll(/^--- FAIL: ([A-Za-z_]\w*)\s/gm)].length;
  if (goPass + goFail > 0) return { passed: goPass, failed: goFail };
  return { passed: null, failed: null };
}

const FILLER = new Set(['test', 'tests', 'should', 'when', 'then', 'with', 'that', 'this', 'from', 'into', 'does', 'uses', 'returns', 'case', 'path', 'name', 'only', 'each', 'every', 'and', 'the', 'for', 'not', 'are', 'was']);

/** The words of a test's own name: the last part of its id, split on underscores, dots, spaces and camel case. */
function nameWords(id: string): string[] {
  const last = id.split(/::|\s>\s/).pop() ?? id;
  const spaced = last.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return [...new Set(spaced.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !FILLER.has(w)))];
}

/**
 * Whether the ticket's text uses the words of the failing test's name. Only the test's own name counts, never its file path. Half or
 * more of its significant words must appear in the ticket. This is a hint for the person reading the failure and never a verdict.
 */
export function ticketHint(testId: string, ticketText: string): TicketHint {
  const words = nameWords(testId);
  if (words.length === 0) return 'not named in the ticket';
  const text = ticketText.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  const tokens = new Set(text.split(/[^a-z0-9]+/).filter(Boolean));
  const found = words.filter((w) => tokens.has(w) || tokens.has(w.replace(/s$/, '')) || tokens.has(`${w}s`)).length;
  return found > 0 && found / words.length >= 0.5 ? 'named in the ticket' : 'not named in the ticket';
}

/** Builds the per-case summary from the runner's output and the ticket's text. */
export function summariseHumanTests(output: string, ticketText: string): HumanTestSummary {
  const counts = humanTestCounts(output);
  return { ...counts, failing: failingHumanTests(output).map((id) => ({ id, hint: ticketHint(id, ticketText) })) };
}

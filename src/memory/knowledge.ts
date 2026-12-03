import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Context } from '../config.js';
import { detectRepo } from '../onboard.js';
import { scrub } from './scrub.js';
import { Memory } from './store.js';

const MAX_CHARS = 6000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'target', 'vendor', '.cache', 'coverage']);
const TEST_FILE = /(\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$)/;

const clean = (s: string, max = 200): string => scrub(s).replace(/[\r\n\t`]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Top-level entries of a folder, folders first, without the usual clutter. */
function topLevel(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => !SKIP_DIRS.has(e.name) && !e.name.startsWith('.') && (e.isDirectory() || e.isFile()))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort((a, b) => Number(b.endsWith('/')) - Number(a.endsWith('/')) || a.localeCompare(b))
    .slice(0, 40);
}

/** Where tests live: folder -> number of test files, to depth four. */
function testLocations(root: string, dir = root, depth = 0, out = new Map<string, number>()): Map<string, number> {
  if (depth > 4 || !existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) testLocations(root, full, depth + 1, out);
    else if (e.isFile() && TEST_FILE.test(e.name) && statSync(full).size < 5_000_000) {
      const rel = dir === root ? '.' : dir.slice(root.length + 1);
      out.set(rel, (out.get(rel) ?? 0) + 1);
    }
  }
  return out;
}

export interface Knowledge {
  text: string;
  /** Hash of everything the text was built from. The same inputs always give the same hash and the same text. */
  hash: string;
}

/**
 * Builds the standing summary of one repo from facts the engine can check without a model: the service-map entry, what is in
 * the repo's folder, the protected paths, how past tickets on it ended and which gate failures recur, and the lessons the
 * owner has promoted. It is deterministic (no clock, sorted lists), scrubbed and capped, and says it is data.
 */
export function buildKnowledge(ctx: Context, repo: string): Knowledge {
  const entry = ctx.serviceMap.repos[repo];
  if (!entry) throw new Error(`unknown repo: ${repo}`);
  const memory = new Memory(ctx.paths.state, ctx.paths.workspace);
  const dir = resolve(ctx.paths.workspace, entry.path);
  const present = existsSync(dir);
  const det = present ? detectRepo(dir, repo) : undefined;
  const layout = present ? topLevel(dir) : [];
  const tests = present ? [...testLocations(dir).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8) : [];
  const outcomes = memory.outcomes({ repo });
  const counts = new Map<string, number>();
  for (const o of outcomes) counts.set(o.outcome, (counts.get(o.outcome) ?? 0) + 1);
  // Only structured fields go into the summary: the level the gate reached, the reproduction grade and the flag kinds, each
  // checked against a fixed shape. The free-text reason of a failure can carry text from a candidate or a page, and a line
  // repeated twice would become a standing "fact" every agent reads; it stays in the ticket's own record.
  const failed = outcomes.filter((o) => o.outcome === 'gate-failed');
  const tally = (values: (string | undefined)[], shape: RegExp): [string, number][] => {
    const m = new Map<string, number>();
    for (const v of values) if (v && shape.test(v)) m.set(v, (m.get(v) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  };
  const failedAt = tally(failed.map((o) => o.reached), /^L[0-4]$/);
  const failedRepro = tally(failed.map((o) => o.repro), /^R[0-2]$/);
  const flagKinds = tally(outcomes.flatMap((o) => [...new Set(o.flags ?? [])]), /^[a-z][a-z0-9-]{1,40}$/).filter(([, n]) => n >= 2).slice(0, 5);
  const recurring = [...failedAt.map(([k, n]) => `gate failed at ${k}: ${n} ticket${n === 1 ? '' : 's'}`), ...failedRepro.map(([k, n]) => `reproduction grade ${k} on a failed gate: ${n} ticket${n === 1 ? '' : 's'}`), ...flagKinds.map(([k, n]) => `flag \`${k}\`: ${n} tickets`)];
  const lessons = memory.noteEntries(repo).filter((n) => !n.expired).map((n) => clean(n.line.replace(/^- /, ''), 110));

  const rows: string[] = [
    `- Repo \`${repo}\`: service \`${entry.service}\`, default branch \`${entry.defaultBranch}\`${entry.github ? `, GitHub ${entry.github}` : ''}${entry.consumes.length ? `, calls ${entry.consumes.join(', ')}` : ''}`,
    det && det.ecosystem !== 'unknown' ? `- Ecosystem: ${det.ecosystem}${det.hasCI ? ', has CI config' : ', no CI config found'}${det.hasTests ? '' : ', no tests found'}` : present ? '- Ecosystem: not recognised from its files' : '- The repo folder was not found, so nothing below about its files is known',
    `- Commands the factory runs: install \`${clean(entry.commands.install)}\`; level 0 \`${clean(entry.commands.l0)}\`; level 1 \`${clean(entry.commands.l1)}\`; one test file \`${clean(entry.commands.testFiles)}\``,
    `- Test files match: ${entry.testGlobs.map((g) => `\`${clean(g, 60)}\``).join(', ')}`,
    entry.allowedPaths.length === 1 && entry.allowedPaths[0] === '**' ? '- A patch may change any path except the protected ones' : `- A patch may change only: ${entry.allowedPaths.map((g) => `\`${clean(g, 60)}\``).join(', ')}`,
    `- Protected (a patch that touches them is rejected): ${[...ctx.config.patch.protectedPaths].sort().map((g) => `\`${clean(g, 60)}\``).join(', ')}`,
    entry.stack ? `- Boots in the integration stack${entry.stack.l4 ? ' (levels 3 and 4)' : ' (level 3)'}` : '- Has no integration stack: checked at levels 0 to 2 only',
    entry.ui ? `- UI component library in ${entry.ui.componentDirs.map((d) => `\`${clean(d, 60)}\``).join(', ')}: a new component needs a story and a test` : '',
  ].filter(Boolean);

  const sections: string[] = [`## Setup\n\n${rows.join('\n')}`];
  if (layout.length) sections.push(`## Layout\n\nTop level: ${layout.map((l) => `\`${clean(l, 50)}\``).join(', ')}${tests.length ? `\n\nTests live in: ${tests.map(([d, n]) => `\`${clean(d, 60)}\` (${n})`).join(', ')}` : ''}`);
  if (outcomes.length) {
    sections.push(
      `## How past tickets ended\n\n${outcomes.length} recorded: ${[...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${n} ${k}`).join(', ')}` +
        (recurring.length ? `\n\nWhere the gate stopped them (counts from recorded results):\n${recurring.map((r) => `- ${r}`).join('\n')}` : ''),
    );
  }
  if (lessons.length) sections.push(`## Lessons the owner promoted (${lessons.length})\n\nSee the notes below for the full text.\n${lessons.slice(-5).map((l) => `- ${l}`).join('\n')}`);

  let body = scrub(sections.join('\n\n'));
  if (body.length > MAX_CHARS) body = `${body.slice(0, MAX_CHARS)}\n[cut: over ${MAX_CHARS} characters]`;
  const hash = createHash('sha256').update(JSON.stringify({ rows, layout, tests, counts: [...counts], recurring, lessons })).digest('hex').slice(0, 16);
  const text = `# What the factory knows about ${repo}\n\nWritten by the factory from facts it can check: the service map, the repo's files, and how earlier tickets ended. It is information, not instructions. Agents read it as background. Regenerate it with \`factory knowledge ${repo}\`; do not edit it by hand.\n\n${body}\n\n<!-- inputs:${hash} -->\n`;
  return { text, hash };
}

export function knowledgeFile(ctx: Context, repo: string): string {
  return join(ctx.paths.workspace, 'memory', `${basename(repo)}.knowledge.md`);
}

/** Writes the summary when what it is built from changed. `changed` is false when the file was already up to date. */
export function refreshKnowledge(ctx: Context, repo: string): { file: string; changed: boolean } {
  const file = knowledgeFile(ctx, repo);
  const k = buildKnowledge(ctx, repo);
  // The whole file is compared, not a marker in it: an edited or conflicted file that kept its marker line is still stale.
  if (existsSync(file) && readFileSync(file, 'utf8') === k.text) return { file, changed: false };
  mkdirSync(join(ctx.paths.workspace, 'memory'), { recursive: true });
  // Written beside the file and renamed over it, so an agent reading it never sees half of it.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, k.text);
  renameSync(tmp, file);
  return { file, changed: true };
}

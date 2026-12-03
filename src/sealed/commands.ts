import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Context } from '../config.js';
import { renderIndex, type DraftCaseInfo, type Drafts } from './draft.js';
import { assertQuarantineApart, liveCaseFiles, liveSealedDir, proposedDir } from './paths.js';

/**
 * What the owner does with drafted cases: list them, read them, approve them or reject them.
 *
 * These four functions are the only code that moves a file between the quarantine and a live sealed folder, or deletes a draft.
 * Nothing runs them by itself. `list` returns counts only. `show` is for the owner's terminal and prints the cases, so it is never
 * called from anything that logs.
 */

export interface RepoCounts {
  repo: string;
  live: number;
  drafts: { total: number; passes: number; didNotPass: number; didNotRun: number } | null;
}

function readDrafts(ctx: Context, repo: string): Drafts | null {
  const file = join(proposedDir(ctx, repo), 'drafts.json');
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Drafts;
  } catch {
    throw new Error(`${file} is not readable; reject the drafts for ${repo} and draft again`);
  }
}

const counts = (d: Drafts): NonNullable<RepoCounts['drafts']> => ({
  total: d.cases.length,
  passes: d.cases.filter((c) => c.base === 'passes').length,
  didNotPass: d.cases.filter((c) => c.base === 'did-not-pass').length,
  didNotRun: d.cases.filter((c) => c.base === 'did-not-run').length,
});

/** Counts only: how many live cases and how many drafts each repo has. A repo with neither is left out. */
export function listSealed(ctx: Context, repo?: string): RepoCounts[] {
  const names = repo ? [repo] : Object.keys(ctx.serviceMap.repos);
  if (repo && !ctx.serviceMap.repos[repo]) throw new Error(`unknown repo: ${repo}`);
  const rows = names.map((name): RepoCounts => {
    const d = readDrafts(ctx, name);
    return { repo: name, live: ctx.serviceMap.repos[name]!.stack ? (liveCaseFiles(liveSealedDir(ctx, name))?.length ?? 0) : 0, drafts: d ? counts(d) : null };
  });
  return repo ? rows : rows.filter((r) => r.live > 0 || r.drafts !== null);
}

const LABEL: Record<DraftCaseInfo['base'], string> = {
  passes: 'passes on the current code',
  'did-not-pass': 'did not pass on the current code',
  'did-not-run': 'did not run',
};

/** The index and each drafted case, marked with what the base run said. For the owner to read before approving. */
export function showSealed(ctx: Context, repo: string): string {
  const d = readDrafts(ctx, repo);
  if (!d) throw new Error(`no drafts for ${repo}. Draft some with: factory discover ${repo}`);
  const dir = proposedDir(ctx, repo);
  const parts = [readFileSync(join(dir, 'INDEX.md'), 'utf8').trimEnd()];
  for (const c of d.cases) parts.push(`\n===== ${c.id} ${c.slug}: ${LABEL[c.base]}${c.reason ? ` [${c.reason}]` : ''}\n${readFileSync(join(dir, c.file), 'utf8').trimEnd()}`);
  return parts.join('\n') + '\n';
}

/** `--case 1,02` or repeated `--case`. Returns two-digit ids, or null for "all". Throws on an id the drafts do not have. */
function pick(d: Drafts, wanted: string[] | undefined): DraftCaseInfo[] {
  if (!wanted || wanted.length === 0) return d.cases;
  const ids = wanted.flatMap((w) => w.split(',')).map((w) => w.trim()).filter(Boolean).map((w) => w.padStart(2, '0'));
  const missing = ids.filter((id) => !d.cases.some((c) => c.id === id));
  if (missing.length > 0) throw new Error(`no draft numbered ${missing.join(', ')} (have ${d.cases.map((c) => c.id).join(', ') || 'none'})`);
  return d.cases.filter((c) => ids.includes(c.id));
}

/** Writes what is left of the drafts back, or removes the repo's quarantine folder when nothing is left. */
function save(ctx: Context, repo: string, d: Drafts): void {
  const dir = proposedDir(ctx, repo);
  if (d.cases.length === 0) {
    rmSync(dir, { recursive: true, force: true });
    return;
  }
  writeFileSync(join(dir, 'drafts.json'), JSON.stringify(d, null, 2) + '\n');
  writeFileSync(join(dir, 'INDEX.md'), renderIndex(d));
}

export interface ApproveResult {
  moved: { id: string; file: string; base: DraftCaseInfo['base']; forced: boolean }[];
  refused: { id: string; reason: string }[];
}

export function approveSealed(ctx: Context, repo: string, o: { cases?: string[]; force?: boolean; who?: string; now?: () => Date } = {}): ApproveResult {
  assertQuarantineApart(ctx, repo);
  const d = readDrafts(ctx, repo);
  if (!d) throw new Error(`no drafts for ${repo}`);
  const chosen = pick(d, o.cases);
  const live = liveSealedDir(ctx, repo);
  const dir = proposedDir(ctx, repo);
  const out: ApproveResult = { moved: [], refused: [] };
  const who = o.who ?? userInfo().username;
  for (const c of chosen) {
    if (c.base === 'did-not-pass' && !o.force) {
      out.refused.push({ id: c.id, reason: 'it did not pass on the current code; pass --force to approve it anyway' });
      continue;
    }
    if (existsSync(join(live, c.file))) {
      out.refused.push({ id: c.id, reason: `a live case named ${c.file} already exists; nothing was overwritten` });
      continue;
    }
    mkdirSync(live, { recursive: true });
    renameSync(join(dir, c.file), join(live, c.file));
    const forced = c.base === 'did-not-pass';
    out.moved.push({ id: c.id, file: c.file, base: c.base, forced });
    // Who approved what and when, one line each. Only the file name and the base result: never the case text.
    // The file sits beside the quarantine folder, so it is neither a live case folder nor inside the quarantine.
    mkdirSync(dirname(ctx.paths.sealedProposed), { recursive: true });
    appendFileSync(join(dirname(ctx.paths.sealedProposed), 'approvals.jsonl'), JSON.stringify({ at: (o.now?.() ?? new Date()).toISOString(), by: who, repo, file: c.file, base: c.base, forced }) + '\n');
  }
  const gone = new Set(out.moved.map((m) => m.id));
  save(ctx, repo, { ...d, cases: d.cases.filter((c) => !gone.has(c.id)) });
  return out;
}

export function rejectSealed(ctx: Context, repo: string, o: { cases?: string[] } = {}): { removed: string[] } {
  const d = readDrafts(ctx, repo);
  if (!d) throw new Error(`no drafts for ${repo}`);
  const chosen = pick(d, o.cases);
  const dir = proposedDir(ctx, repo);
  for (const c of chosen) rmSync(join(dir, c.file), { force: true });
  const gone = new Set(chosen.map((c) => c.id));
  save(ctx, repo, { ...d, cases: d.cases.filter((c) => !gone.has(c.id)) });
  return { removed: chosen.map((c) => c.id) };
}

/** Repos that have drafts waiting, with how many. Used by `factory doctor`. */
export function draftsWaiting(ctx: Context): { repo: string; count: number }[] {
  if (!existsSync(ctx.paths.sealedProposed)) return [];
  return readdirSync(ctx.paths.sealedProposed)
    .filter((n) => ctx.serviceMap.repos[n])
    .flatMap((repo) => {
      try {
        const d = readDrafts(ctx, repo);
        return d && d.cases.length > 0 ? [{ repo, count: d.cases.length }] : [];
      } catch {
        return [{ repo, count: 0 }];
      }
    });
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../config.js';
import type { EventLog } from '../log/eventlog.js';
import { rebuild } from '../log/state.js';
import { git } from '../util/git.js';
import type { OutcomePayload } from '../outcomes.js';
import type { CodeHost } from './codehost.js';
import { normaliseEvidenceDir } from './evidence-integrity.js';
import { safeTicketFolder } from './evidence-push.js';

const DAY_MS = 86_400_000;

export interface PruneCandidate {
  repo: string;
  ticket: string;
  /** The folder to delete, for example `factory-evidence/BUG-1`. */
  folder: string;
  /** When the last of the ticket's PRs in this repo was recorded as merged or closed. */
  endedAt: string;
}

export interface PrunePlan {
  candidates: PruneCandidate[];
  /** Folders that stay, and why (still open, too recent, not a ticket this workspace opened). For `--dry-run`. */
  kept: { repo: string; ticket: string; why: string }[];
}

export interface PruneDeps {
  ctx: Pick<Context, 'config' | 'serviceMap'>;
  log: EventLog;
  codehost: Pick<CodeHost, 'headSha' | 'source' | 'pushBranch' | 'findPr' | 'openPr'>;
  now?: () => number;
}

const DONE = new Set(['merged', 'merged-edited', 'closed']);

/** The ticket folders under the evidence folder at one commit, read from a shallow fetch. */
export async function listEvidenceFolders(source: string, sha: string, dir: string): Promise<string[]> {
  const d = normaliseEvidenceDir(dir);
  const work = mkdtempSync(join(tmpdir(), 'factory-prune-list-'));
  try {
    await git(work, ['init', '-q']);
    await git(work, ['remote', 'add', 'origin', source]);
    await git(work, ['-c', 'uploadpack.allowAnySHA1InWant=true', 'fetch', '-q', '--no-tags', '--depth=1', 'origin', sha]);
    const out = await git(work, ['ls-tree', '-d', '--name-only', sha, `${d}/`]);
    return out
      .split('\n')
      .map((l) => l.trim().slice(d.length + 1))
      .filter((n) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(n) && !n.includes('..'));
  } catch {
    return [];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Which evidence folders can go: those of tickets this workspace opened, whose PRs in that repo are all merged or closed, the last
 * of them recorded at least `evidence.keepDays` ago. A folder of a ticket the log does not know, or one with a PR still open (or not
 * yet recorded by `factory outcomes`), is kept. Read-only.
 */
export async function planPrune(d: PruneDeps): Promise<PrunePlan> {
  const { config, serviceMap } = d.ctx;
  const now = (d.now ?? Date.now)();
  const plan: PrunePlan = { candidates: [], kept: [] };
  const states = rebuild(d.log);
  const outcomes = d.log.all().filter((e) => e.type === 'pr-outcome');
  for (const [repo, cfg] of Object.entries(serviceMap.repos)) {
    const branch = config.autonomy.integrationBranch ?? cfg.defaultBranch;
    let tip: string;
    try {
      tip = await d.codehost.headSha(repo, branch);
    } catch {
      continue;
    }
    for (const ticket of await listEvidenceFolders(d.codehost.source(repo), tip, config.evidence.dir)) {
      const folder = `${normaliseEvidenceDir(config.evidence.dir)}/${ticket}`;
      const prs = (states.get(ticket)?.prs ?? []).filter((p) => p.repo === repo);
      if (prs.length === 0) {
        plan.kept.push({ repo, ticket, why: 'not a ticket this workspace opened a PR for in this repo' });
        continue;
      }
      let ended = 0;
      let why: string | undefined;
      for (const pr of prs) {
        const last = outcomes.filter((e) => e.ticket === ticket && (e.payload as OutcomePayload).repo === repo && (e.payload as OutcomePayload).number === pr.number).pop();
        const state = (last?.payload as OutcomePayload | undefined)?.state;
        if (!last || !state || !DONE.has(state)) {
          why = `PR #${pr.number} is ${state ?? 'not recorded as merged or closed yet'}`;
          break;
        }
        ended = Math.max(ended, Date.parse(last.at));
      }
      if (!why && now - ended < config.evidence.keepDays * DAY_MS) why = `ended less than ${config.evidence.keepDays} day(s) ago`;
      if (why) plan.kept.push({ repo, ticket, why });
      else plan.candidates.push({ repo, ticket, folder, endedAt: new Date(ended).toISOString() });
    }
  }
  return plan;
}

export interface PruneResult {
  opened: { repo: string; number: number; branch: string; tickets: string[] }[];
  skipped: string[];
}

/**
 * Opens ONE draft PR per repo that deletes the candidates' folders from the integration branch. A normal factory branch
 * (`factory/evidence-prune-<date>`), pushed without force, never merged by the factory. A repo that already has such a PR open
 * for the day is left alone.
 */
export async function openPrunePrs(d: PruneDeps, plan: PrunePlan): Promise<PruneResult> {
  const now = new Date((d.now ?? Date.now)());
  const stamp = now.toISOString().slice(0, 10);
  const result: PruneResult = { opened: [], skipped: [] };
  const byRepo = new Map<string, PruneCandidate[]>();
  for (const c of plan.candidates) byRepo.set(c.repo, [...(byRepo.get(c.repo) ?? []), c]);
  for (const [repo, list] of byRepo) {
    for (const c of list) safeTicketFolder(c.ticket);
    const cfg = d.ctx.serviceMap.repos[repo]!;
    const base = d.ctx.config.autonomy.integrationBranch ?? cfg.defaultBranch;
    const branch = `factory/evidence-prune-${stamp}`;
    if (await d.codehost.findPr(repo, branch)) {
      result.skipped.push(`${repo}: a prune PR for ${stamp} already exists`);
      continue;
    }
    const baseSha = await d.codehost.headSha(repo, base);
    const work = mkdtempSync(join(tmpdir(), 'factory-prune-'));
    try {
      await git(work, ['init', '-q']);
      await git(work, ['remote', 'add', 'origin', d.codehost.source(repo)]);
      await git(work, ['-c', 'uploadpack.allowAnySHA1InWant=true', 'fetch', '-q', '--no-tags', '--depth=1', 'origin', baseSha]);
      await git(work, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
      for (const c of list) await git(work, ['rm', '-r', '-q', '--', c.folder]);
      const patch = await git(work, ['diff', '--cached', '--binary', '--no-color', '--full-index']);
      if (!patch.trim()) {
        result.skipped.push(`${repo}: nothing to delete`);
        continue;
      }
      const tickets = list.map((c) => c.ticket).sort();
      const headSha = await d.codehost.pushBranch({
        repo,
        branch,
        baseSha,
        patch: patch.endsWith('\n') ? patch : `${patch}\n`,
        message: `Prune old factory evidence (${tickets.length} ticket${tickets.length === 1 ? '' : 's'})\n\nRemoves ${tickets.map((t) => `${d.ctx.config.evidence.dir}/${t}`).join(', ')}. Their PRs ended at least ${d.ctx.config.evidence.keepDays} days ago.`,
        date: now.toISOString(),
        expectPrevious: null,
      });
      const pr = await d.codehost.openPr({
        repo,
        branch,
        base,
        title: `Prune old factory evidence (${tickets.length} ticket${tickets.length === 1 ? '' : 's'})`,
        body: [
          `Deletes the browser evidence the factory added to ${base} for finished tickets: ${tickets.join(', ')}.`,
          '',
          `Each ticket's PRs in this repo were merged or closed at least ${d.ctx.config.evidence.keepDays} days ago. Only files under \`${d.ctx.config.evidence.dir}/\` are removed.`,
          '',
          'Removing the files from the tree does not remove them from git history. Merge it when you no longer need to look at that evidence.',
          '',
          '---',
          'Opened by the factory as a draft. A person merges it; the factory never does.',
        ].join('\n'),
        headSha,
      });
      result.opened.push({ repo, number: pr.number, branch, tickets });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return result;
}

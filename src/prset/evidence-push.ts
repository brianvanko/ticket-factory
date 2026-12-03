import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../util/git.js';
import { redactEmails } from '../util/pii.js';
import { FACTORY_BRANCH_PREFIX } from './codehost.js';
import { evidenceOnlyProblems, normaliseEvidenceDir, parseRaw, verifiedOrEvidenceOnly } from './evidence-integrity.js';

const BOT = { name: 'factory-bot', email: 'factory-bot@example.invalid' };

export interface EvidenceFile {
  /** Path under the ticket's evidence folder, for example `index.md` or `gifs/001-catalogue.gif`. */
  path: string;
  data: Buffer;
}

export interface EvidencePush {
  repo: string;
  branch: string;
  /** The commit the plane verified. The evidence commit is built on top of it and changes nothing else. */
  verifiedSha: string;
  ticket: string;
  /** The evidence folder (`evidence.dir`). */
  dir: string;
  files: EvidenceFile[];
  message: string;
  /** Fixed commit date, like the verified commit's. */
  date: string;
}

/** The ticket id as a folder name: letters, digits, dot, dash and underscore only. */
export function safeTicketFolder(ticket: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(ticket) || ticket.includes('..')) throw new Error(`${ticket} cannot be used as a folder name`);
  return ticket;
}

/**
 * Adds the evidence folder for one ticket to the PR branch as ONE commit on top of the verified commit, and pushes it without
 * force (the branch moves forward only). Nothing outside the folder can change: the commit is built from the verified tree plus
 * these files, and its difference from the verified commit is checked before it is pushed. A retried step finds the evidence
 * already on the branch and returns it. If the branch is anywhere else, nothing is pushed.
 */
export async function pushEvidence(source: string, o: EvidencePush, findBranch: () => Promise<string | null>): Promise<string> {
  if (!o.branch.startsWith(FACTORY_BRANCH_PREFIX)) throw new Error(`refusing to push ${o.branch}: the factory may only push ${FACTORY_BRANCH_PREFIX}* branches`);
  const dir = normaliseEvidenceDir(o.dir);
  const folder = `${dir}/${safeTicketFolder(o.ticket)}`;
  const tip = await findBranch();
  if (!tip) throw new Error(`${o.repo}: ${o.branch} does not exist; the verified commit must be pushed first`);
  if (tip !== o.verifiedSha) {
    // A previous attempt may have pushed the evidence and crashed before it was written down: adopt it, never push a second one.
    const v = await verifiedOrEvidenceOnly(source, o.verifiedSha, tip, dir);
    if (v.ok) return tip;
    throw new Error(`${o.repo}: ${o.branch} is at ${tip.slice(0, 12)}, which is neither the verified commit ${o.verifiedSha.slice(0, 12)} nor evidence on top of it (${v.reasons[0] ?? 'unknown'}); no evidence was pushed`);
  }
  if (o.files.length === 0) return tip;

  const work = mkdtempSync(join(tmpdir(), 'factory-evidence-'));
  try {
    await git(work, ['init', '-q']);
    await git(work, ['remote', 'add', 'origin', source]);
    await git(work, ['-c', 'uploadpack.allowAnySHA1InWant=true', 'fetch', '-q', '--no-tags', '--depth=1', 'origin', o.verifiedSha]);
    await git(work, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
    // A re-publication replaces the ticket's folder as a whole.
    rmSync(join(work, folder), { recursive: true, force: true });
    for (const f of o.files) {
      if (f.path.startsWith('/') || f.path.split('/').some((s) => s === '' || s === '.' || s === '..') || f.path.includes('\\')) throw new Error(`illegal evidence path: ${f.path}`);
      const target = join(work, folder, f.path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.data);
      chmodSync(target, 0o644);
    }
    await git(work, ['add', '-A', '--', dir]);
    const status = (await git(work, ['status', '--porcelain'])).trim();
    if (!status) return tip;
    const env = { GIT_AUTHOR_NAME: BOT.name, GIT_AUTHOR_EMAIL: BOT.email, GIT_COMMITTER_NAME: BOT.name, GIT_COMMITTER_EMAIL: BOT.email, GIT_AUTHOR_DATE: o.date, GIT_COMMITTER_DATE: o.date };
    await git(work, ['commit', '-q', '--no-verify', '-m', redactEmails(o.message)], env);
    const sha = (await git(work, ['rev-parse', 'HEAD'])).trim();
    // Checked again on the real commit, before anything is pushed: it differs from the verified commit only inside the folder.
    const problems = evidenceOnlyProblems(parseRaw(await git(work, ['diff', '--raw', '--no-renames', '-z', o.verifiedSha, sha])), dir);
    if (problems.length > 0) throw new Error(`${o.repo}: the evidence commit would change more than the evidence folder (${problems[0]}); nothing was pushed`);
    // A plain push: if the branch moved in the meantime the host refuses it, and nothing is overwritten.
    await git(work, ['push', '-q', 'origin', `${sha}:refs/heads/${o.branch}`]);
    return sha;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

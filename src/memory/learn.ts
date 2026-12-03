import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { EventLog } from '../log/eventlog.js';
import type { CodeHost } from '../prset/codehost.js';
import { scrub } from './scrub.js';

export interface LearnResult {
  /** PRs looked at. */
  checked: number;
  /** New proposed lines written. */
  proposed: number;
  /** Repos whose host cannot report feedback, or PRs that could not be read. */
  problems: string[];
  /** Where the proposals are. Agents never read this folder; only `factory remember` makes a lesson visible to them. */
  file?: string;
}

const MAX_QUOTE = 400;
const one = (s: string): string => scrub(s).replace(/\s+/g, ' ').trim();

/**
 * Reads what the owner said on the factory's own PRs and writes it, quoted, to `<workspace>/memory/proposed/<repo>.md`.
 * Nothing here reaches an agent. The owner reads the file and promotes a line with `factory remember <repo> "..."`, which is
 * the only way a lesson enters a brief. The factory does not try to summarise or guess a rule from a comment: that is a
 * judgment about the owner's intent, so the owner makes it.
 *
 * Only reviews and comments from people the code host trusts (owner, member, collaborator) are taken, never the PR's own
 * author, so a stranger's comment on a public repo cannot become a "lesson".
 */
export async function learnFromReviews(log: EventLog, codehost: CodeHost, workspaceDir: string): Promise<LearnResult> {
  const result: LearnResult = { checked: 0, proposed: 0, problems: [] };
  if (!codehost.feedback) {
    result.problems.push('this code host cannot report reviews (the local stand-in); use the github adapter');
    return result;
  }
  const dir = join(workspaceDir, 'memory', 'proposed');
  const prs = log.all().filter((e) => e.type === 'pr' && /^pr:[^:]+:/.test(e.key)).map((e) => ({ ticket: e.ticket, ...(e.payload as { repo: string; number: number }) }));
  for (const pr of prs) {
    let fb;
    try {
      fb = await codehost.feedback(pr.repo, pr.number);
    } catch (err) {
      result.problems.push(`${pr.repo}#${pr.number}: ${err instanceof Error ? err.message.slice(0, 150) : String(err)}`);
      continue;
    }
    result.checked++;
    const file = join(dir, `${pr.repo}.md`);
    const have = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const lines: string[] = [];
    const add = (id: string, text: string): void => {
      const mark = createHash('sha256').update(`${pr.repo}#${pr.number}|${id}`).digest('hex').slice(0, 10);
      if (have.includes(`<!-- ${mark} -->`)) return;
      // The second comment dates the line so `factory memory prune` can retire proposals nobody acted on.
      lines.push(`- ${text} <!-- ${mark} --> <!-- proposed:${new Date().toISOString().slice(0, 10)} -->`);
    };
    const where = `${pr.repo}#${pr.number} (${pr.ticket})`;
    if (fb.state === 'closed') add('closed', `${where}: closed WITHOUT merging. Read why before the next ticket like it.`);
    for (const [i, it] of fb.items.entries()) {
      const quote = one(it.body).slice(0, MAX_QUOTE);
      if (!quote) continue;
      add(`${i}:${quote.slice(0, 40)}`, `${where}, ${it.author} ${it.kind === 'inline' ? `on ${it.path ?? 'a file'}` : it.kind === 'review' ? `(${(it.verdict ?? 'review').toLowerCase()})` : 'commented'}: "${quote}"`);
    }
    if (lines.length === 0) continue;
    mkdirSync(dir, { recursive: true });
    const head = have ? '' : `# Proposed lessons for ${pr.repo}\n\nQuoted from the owner's reviews of factory PRs. Agents do not read this file. To make a lesson visible to them, write it as a rule and run \`factory remember ${pr.repo} "..."\`.\n\n`;
    appendFileSync(file, head + lines.join('\n') + '\n');
    result.proposed += lines.length;
    result.file = file;
  }
  return result;
}

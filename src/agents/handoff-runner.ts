import { Memory } from '../memory/store.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emptyReceipt, type Receipt } from '../budget/limits.js';
import type { Context } from '../config.js';
import { unsafeRepoConfig } from '../sandbox/capture.js';
import { git } from '../util/git.js';
import type { AgentRunner, CodeInput, CodeOutput, DiscoverInput, DraftSealedInput, ExploreInput, PlanInput, ReviewInput } from './runner.js';
import { brief, collect, prepare, type PatchSource, type Role } from './session.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Git settings for every call that reads a repo an agent wrote in: no hooks, no file system monitor, same as the container capture. */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/**
 * An agent runner that hands each agent's job to something outside the process, and waits.
 *
 * For every call it prepares a workspace folder exactly as the sandbox runner would (repos cloned at their pinned
 * commits, the same brief), writes `request.json`, and then waits for a `DONE` file in that folder. Whoever does the
 * work (a person, or a Claude Code session acting as the agent) edits the cloned repo and writes the output files the
 * brief names, then creates `DONE`. Everything after that is the real orchestrator and verification plane.
 *
 * It exists to run the whole loop without an API key. It is NOT sandboxed: the worker can read anything the account
 * can, so it does not test the sandbox's isolation, and the brief's rules are only instructions here.
 */
export class HandoffRunner implements AgentRunner {
  constructor(
    private readonly ctx: Context,
    private readonly dir: string,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  private brief(role: string, dynamic: string, ws: string): string {
    // A handoff session is a person's Claude Code on the host: there is no sandbox and no throwaway stack, so no browser command and no skills.
    // The brief names /workspace paths (the sandbox's view); point them at the real folder.
    return brief(role as Role, dynamic, {}).replaceAll('/workspace', ws);
  }

  private async exchange<T>(ticket: string, role: string, label: string, prepare: (ws: string) => Promise<string>, collect: (ws: string) => Promise<T>): Promise<T> {
    const n = readdirSync(this.dir).filter((f) => /^\d+-/.test(f)).length + 1;
    const ws = join(this.dir, `${String(n).padStart(2, '0')}-${role}${label ? `-${label}` : ''}`);
    mkdirSync(join(ws, 'out'), { recursive: true });
    mkdirSync(join(ws, 'repos'), { recursive: true });
    const dynamic = await prepare(ws);
    writeFileSync(join(ws, 'out', 'brief.md'), this.brief(role, dynamic, ws));
    writeFileSync(join(ws, 'request.json'), JSON.stringify({ role, workspace: ws, brief: join(ws, 'out', 'brief.md'), createWhenDone: join(ws, 'DONE') }, null, 2));
    const deadline = Date.now() + this.ctx.config.agent.timeoutMinutes * 60_000 * 4;
    while (!existsSync(join(ws, 'DONE'))) {
      if (Date.now() > deadline) throw new Error(`handoff ${ws}: no DONE file after waiting`);
      await sleep(2000);
    }
    const value = await collect(ws);
    // What the sealed-case drafter writes may become a sealed case, so no trajectory of it is kept for memory to recall later.
    if (role !== 'sealed-drafter') new Memory(this.ctx.paths.state, this.ctx.paths.workspace).saveTrajectory(ticket, role, label, ws);
    return value;
  }

  private receipt(role: Receipt['role'], model: string, repo?: string): Receipt {
    return { ...emptyReceipt(role, model, repo), model: `${model} (handoff, not metered)` };
  }

  async plan(input: PlanInput): Promise<{ plan: unknown; receipt: Receipt }> {
    const plan = await this.exchange(input.ticket.id, 'investigator', '', (ws) => prepare.plan(this.ctx, input, ws), (ws) => collect.plan(reader(ws)));
    return { plan, receipt: this.receipt('investigator', input.model) };
  }

  async code(input: CodeInput): Promise<CodeOutput> {
    const name = input.target.name;
    const out = await this.exchange(
      input.ticket.id,
      'coder',
      name,
      (ws) => prepare.code(this.ctx, input, ws),
      // The diff is computed here against the base commit, whatever the worker did to HEAD.
      (ws) => collect.code(reader(ws), hostPatchSource(ws, name, input.target.sha), this.ctx.config.patch.includeIgnored),
    );
    return { ...out, receipt: this.receipt('coder', input.model, name) };
  }

  async review(input: ReviewInput): Promise<{ review: unknown; receipt: Receipt }> {
    const review = await this.exchange(input.ticket.id, 'reviewer', '', (ws) => prepare.review(this.ctx, input, ws), (ws) => collect.review(reader(ws)));
    return { review, receipt: this.receipt('reviewer', input.model) };
  }

  async explore(input: ExploreInput): Promise<{ exploration: unknown; receipt: Receipt }> {
    const exploration = await this.exchange(input.tickets[0]!.id, 'explorer', '', (ws) => prepare.explore(this.ctx, input, ws), (ws) => collect.explore(reader(ws)));
    return { exploration, receipt: this.receipt('explorer', input.model) };
  }

  async draftSealed(input: DraftSealedInput): Promise<{ draft: unknown; receipt: Receipt; sawRunning: boolean }> {
    // A person's own Claude Code on the host has no agent browser, so the draft is always from code only.
    const draft = await this.exchange(`sealed-${input.repo.name}`, 'sealed-drafter', input.repo.name, (ws) => prepare.draftSealed(this.ctx, input, ws), (ws) => collect.draftSealed(reader(ws)));
    return { draft, receipt: this.receipt('sealed-drafter', input.model, input.repo.name), sawRunning: false };
  }

  async discover(input: DiscoverInput): Promise<{ proposal: unknown; receipt: Receipt }> {
    const proposal = await this.exchange(`discover-${input.repo.name}`, 'discoverer', input.repo.name, (ws) => prepare.discover(this.ctx, input, ws), (ws) => collect.discover(reader(ws)));
    return { proposal, receipt: this.receipt('discoverer', input.model, input.repo.name) };
  }
}

/** Reads a file of the finished workspace from the host's disk. */
const reader = (ws: string) => async (path: string): Promise<string | null> => {
  const file = join(ws, path);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
};

/**
 * The handoff runner's patch source: git on the host, in the cloned repo, with its own temporary index. The index starts from the
 * base tree so a tracked file that .gitignore also matches is not read as deleted. A step that fails ends the capture with no patch.
 */
function hostPatchSource(ws: string, repoName: string, baseSha: string): PatchSource {
  const repo = join(ws, 'repos', repoName);
  const env = { GIT_INDEX_FILE: join(ws, 'factory-index') };
  let broken = false;
  return {
    listIgnored: async () => {
      try {
        // The agent can write this repo's .git/config, and git runs on the host here. A setting that makes git run a program is
        // not run: the repo is not read at all and the patch is empty.
        if (unsafeRepoConfig(await git(repo, ['config', '--local', '--list'], env)).length > 0) throw new Error('the repo config runs a program');
        await git(repo, [...SAFE, 'read-tree', baseSha], env);
        await git(repo, [...SAFE, 'add', '-A'], env);
        return await git(repo, [...SAFE, '-c', 'core.quotepath=off', 'ls-files', '--others', '--ignored', '--exclude-standard'], env);
      } catch {
        broken = true;
        return null;
      }
    },
    patch: async (add) => {
      if (broken) return null;
      try {
        if (add.length) await git(repo, [...SAFE, 'add', '-f', '--', ...add], env);
        return await git(repo, [...SAFE, 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary', '--no-color', baseSha], env);
      } catch {
        return null;
      }
    },
  };
}

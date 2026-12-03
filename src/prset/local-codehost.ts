import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServiceMap } from '../config.js';
import { git, revParse } from '../util/git.js';
import { run } from '../util/exec.js';
import { VERIFICATION_CHECK, type CodeHost, type MergeState, type PrOutcomeState, type PullRequest, type PushOptions } from './codehost.js';
import { checkBase, integrationBlockers, pushRevert, restoreTagName, type CiState, type IntegrateOptions, type IntegrateResult, type RevertOptions } from './integrate.js';
import { pushPatch } from './push.js';
import { pushEvidence, type EvidencePush } from './evidence-push.js';
import { verifiedOrEvidenceOnly, type IntegrityVerdict } from './evidence-integrity.js';

/**
 * Stand-in for GitHub. Repos are local git repositories, branches are real
 * git branches in them, and PRs are JSON records in the state directory.
 */
export class LocalCodeHost implements CodeHost {
  constructor(
    private readonly serviceMap: ServiceMap,
    private readonly stateDir: string,
    private readonly evidenceDir: string = 'factory-evidence',
  ) {}

  publishEvidence(o: Omit<EvidencePush, 'dir'>): Promise<string> {
    return pushEvidence(this.source(o.repo), { ...o, dir: this.evidenceDir }, () => this.findBranch(o.repo, o.branch));
  }

  headIsVerified(repo: string, verifiedSha: string, head: string): Promise<IntegrityVerdict> {
    return verifiedOrEvidenceOnly(this.source(repo), verifiedSha, head, this.evidenceDir);
  }

  fileUrl(_repo: string, _sha: string, path: string): string {
    return path;
  }

  source(repo: string): string {
    const r = this.serviceMap.repos[repo];
    if (!r) throw new Error(`unknown repo: ${repo}`);
    return r.path;
  }

  async headSha(repo: string, ref: string): Promise<string> {
    const sha = await revParse(this.source(repo), ref);
    if (!sha) throw new Error(`${repo}: ref not found: ${ref}`);
    return sha;
  }

  findBranch(repo: string, branch: string): Promise<string | null> {
    return revParse(this.source(repo), `refs/heads/${branch}`);
  }

  pushBranch(opts: PushOptions): Promise<string> {
    return pushPatch(this.source(opts.repo), opts, () => this.findBranch(opts.repo, opts.branch));
  }

  async findPr(repo: string, branch: string): Promise<PullRequest | null> {
    return this.load(repo).find((p) => p.branch === branch) ?? null;
  }

  async openPr(pr: Pick<PullRequest, 'repo' | 'branch' | 'base' | 'title' | 'body' | 'headSha'>): Promise<PullRequest> {
    const prs = this.load(pr.repo);
    const existing = prs.find((p) => p.branch === pr.branch);
    if (existing) return existing;
    const created: PullRequest = { ...pr, number: prs.length + 1, draft: true, checks: [], approvals: [] };
    prs.push(created);
    this.save(pr.repo, prs);
    return created;
  }

  async updatePr(repo: string, number: number, patch: Partial<Pick<PullRequest, 'body' | 'headSha' | 'title'>>): Promise<PullRequest> {
    const prs = this.load(repo);
    const pr = this.pick(prs, repo, number);
    Object.assign(pr, patch);
    this.save(repo, prs);
    return pr;
  }

  async recordCheck(repo: string, sha: string, name: string, conclusion: 'pass' | 'flagged' | 'fail', _note?: string): Promise<void> {
    const prs = this.load(repo);
    for (const pr of prs.filter((p) => p.headSha === sha)) {
      pr.checks = pr.checks.filter((c) => !(c.name === name && c.sha === sha));
      pr.checks.push({ name, sha, conclusion });
    }
    this.save(repo, prs);
  }

  async approve(repo: string, number: number, sha: string, reviewer: string): Promise<void> {
    const prs = this.load(repo);
    this.pick(prs, repo, number).approvals.push({ reviewer, sha, at: new Date().toISOString() });
    this.save(repo, prs);
  }

  async mergeable(repo: string, number: number, verifiedHead?: string): Promise<{ ok: boolean; reasons: string[] }> {
    const pr = this.pick(this.load(repo), repo, number);
    const reasons: string[] = [];
    if (verifiedHead && pr.headSha !== verifiedHead) {
      // Evidence the factory added on top of the verified commit does not change what was verified; anything else does.
      const v = await this.headIsVerified(repo, verifiedHead, pr.headSha);
      if (!v.ok) reasons.push(`the PR is at ${pr.headSha.slice(0, 8)} but the verified set used ${verifiedHead.slice(0, 8)}${v.reasons[0] ? ` (${v.reasons[0]})` : ''}`);
    }
    const branchSha = await this.findBranch(repo, pr.branch);
    if (branchSha !== pr.headSha) reasons.push(`branch is at ${branchSha?.slice(0, 8)}, PR records ${pr.headSha.slice(0, 8)}`);
    const check = pr.checks.find((c) => c.name === VERIFICATION_CHECK && c.sha === pr.headSha);
    if (!check) reasons.push('no verification evidence for the head commit');
    else if (check.conclusion !== 'pass') reasons.push(`verification is "${check.conclusion}" for the head commit`);
    // Approvals of an older commit are stale and do not count.
    if (!pr.approvals.some((a) => a.sha === pr.headSha)) reasons.push('no human approval for the head commit');
    return { ok: reasons.length === 0, reasons };
  }

  async integrate(repo: string, number: number, o: IntegrateOptions): Promise<IntegrateResult> {
    const prs = this.load(repo);
    const pr = this.pick(prs, repo, number);
    if (pr.mergedSha) return { merged: true, mergedSha: pr.mergedSha, reasons: [] };
    const check = pr.checks.find((c) => c.name === VERIFICATION_CHECK && c.sha === pr.headSha);
    const headVerified = !!o.expectedHead && pr.headSha !== o.expectedHead && (await this.headIsVerified(repo, o.expectedHead, pr.headSha)).ok;
    const reasons = integrationBlockers({ base: pr.base, integrationBranch: o.integrationBranch, neverAuto: [], verification: check?.conclusion, changesRequested: false, headSha: pr.headSha, expectedHead: o.expectedHead, headVerified });
    const branchSha = await this.findBranch(repo, pr.branch);
    if (branchSha !== pr.headSha) reasons.push(`branch is at ${branchSha?.slice(0, 8)}, PR records ${pr.headSha.slice(0, 8)}`);
    const source = this.source(repo);
    const before = await revParse(source, `refs/heads/${o.integrationBranch}`);
    reasons.push(...checkBase(before, o));
    if (reasons.length > 0 || !before) return { merged: false, reasons };

    const restoreTag = restoreTagName(o.ticket, o.at);
    const existing = await revParse(source, `refs/tags/${restoreTag}`);
    if (!existing) await git(source, ['tag', restoreTag, before]);
    else if (existing !== before) return { merged: false, reasons: [`restore tag ${restoreTag} already exists at ${existing.slice(0, 8)}, not at the branch tip ${before.slice(0, 8)}`] };
    let tree: string;
    try {
      tree = (await git(source, ['merge-tree', '--write-tree', before, pr.headSha])).trim().split('\n')[0]!;
    } catch {
      return { merged: false, restoreTag, reasons: [`the pull request does not merge cleanly into ${o.integrationBranch}`] };
    }
    const env = { GIT_AUTHOR_NAME: 'factory-bot', GIT_AUTHOR_EMAIL: 'factory-bot@example.invalid', GIT_COMMITTER_NAME: 'factory-bot', GIT_COMMITTER_EMAIL: 'factory-bot@example.invalid', GIT_AUTHOR_DATE: o.at, GIT_COMMITTER_DATE: o.at };
    const merged = (await git(source, ['commit-tree', tree, '-p', before, '-p', pr.headSha, '-m', `Merge ${pr.branch} into ${o.integrationBranch}`], env)).trim();
    // The merge commit is deterministic, so what is about to be written can be recorded first. A crash between the ref move and
    // the PR record is then found by `mergeState` (the branch contains the intended commit) instead of looking like "open".
    pr.mergeIntent = { mergedSha: merged, before };
    this.save(repo, prs);
    // Compare-and-swap: fails if the integration branch moved since it was read.
    await git(source, ['update-ref', `refs/heads/${o.integrationBranch}`, merged, before]);
    pr.mergedSha = merged;
    this.save(repo, prs);
    return { merged: true, mergedSha: merged, restoreTag, reasons: [] };
  }

  async prState(repo: string, number: number): Promise<PrOutcomeState> {
    const m = await this.mergeState(repo, number);
    return m.state === 'merged' ? { state: 'merged', ...(m.headSha ? { headSha: m.headSha } : {}) } : { state: 'open' };
  }

  async mergeState(repo: string, number: number): Promise<MergeState> {
    const prs = this.load(repo);
    const pr = this.pick(prs, repo, number);
    const source = this.source(repo);
    const contains = async (sha: string): Promise<boolean> => (await run('git', ['merge-base', '--is-ancestor', sha, `refs/heads/${pr.base}`], { cwd: source })).code === 0;
    // A crash after the branch moved but before the PR record was saved: the intent says what was written; the branch says
    // whether it landed. Heal the record so the next read is consistent.
    if (!pr.mergedSha && pr.mergeIntent && (await contains(pr.mergeIntent.mergedSha))) {
      pr.mergedSha = pr.mergeIntent.mergedSha;
      this.save(repo, prs);
    }
    if (!pr.mergedSha) return { state: 'open' };
    return { state: 'merged', mergedSha: pr.mergedSha, base: pr.base, headSha: pr.headSha, onBase: await contains(pr.mergedSha) };
  }

  /** The local stand-in has no CI. */
  async ciState(_repo: string, _sha: string): Promise<CiState> {
    return 'none';
  }

  async openRevert(o: RevertOptions): Promise<PullRequest> {
    const { branch, headSha } = await pushRevert(this.source(o.repo), o);
    return this.openPr({ repo: o.repo, branch, base: o.integrationBranch, title: `Revert ${o.ticket}`, body: `Reverts the factory's merge ${o.mergedSha.slice(0, 8)} because a check failed after it.`, headSha });
  }

  all(repo: string): PullRequest[] {
    return this.load(repo);
  }

  private pick(prs: PullRequest[], repo: string, number: number): PullRequest {
    const pr = prs.find((p) => p.number === number);
    if (!pr) throw new Error(`${repo}: no PR #${number}`);
    return pr;
  }

  private file(repo: string): string {
    return join(this.stateDir, 'codehost', `${repo}.prs.json`);
  }

  private load(repo: string): PullRequest[] {
    const f = this.file(repo);
    return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as PullRequest[]) : [];
  }

  private save(repo: string, prs: PullRequest[]): void {
    mkdirSync(join(this.stateDir, 'codehost'), { recursive: true });
    writeFileSync(this.file(repo), JSON.stringify(prs, null, 2));
  }
}

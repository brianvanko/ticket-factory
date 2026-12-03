import { setGitAuth } from '../util/git.js';
import { HttpError, JsonApi, type Fetch } from '../util/http.js';
import { NEEDS_LOOK, VERIFICATION_CHECK, type CodeHost, type MergeState, type PrFeedback, type PrOutcomeState, type PullRequest, type PushOptions } from './codehost.js';
import { checkBase, integrationBlockers, pushRevert, restoreTagName, type CiState, type IntegrateOptions, type IntegrateResult, type RevertOptions } from './integrate.js';
import { pushPatch } from './push.js';
import { pushEvidence, type EvidencePush } from './evidence-push.js';
import { verifiedOrEvidenceOnly, type IntegrityVerdict } from './evidence-integrity.js';
import { redactEmails } from '../util/pii.js';
import { scrub } from '../memory/scrub.js';

/** Text the agent or a ticket wrote that is about to be posted: no email address and nothing shaped like a credential. */
const outbound = (text: string): string => scrub(redactEmails(text));

export interface GitHubOptions {
  /** Token of the factory's GitHub App installation or a fine-grained PAT. Needs Contents, Pull requests and Commit statuses read/write on the target repos. */
  token: string;
  /** Factory repo name to `owner/name` on GitHub. */
  repos: Record<string, string>;
  /** Override for GitHub Enterprise Server, for example `https://ghe.example.com/api/v3`. */
  apiUrl?: string;
  /** Override for GitHub Enterprise Server, for example `https://ghe.example.com`. */
  gitUrl?: string;
  /** Reads whether a head is the verified commit plus evidence. Defaults to asking the host through git; tests give a fake so nothing leaves the machine. */
  verifyHead?: (source: string, verified: string, head: string, dir: string) => Promise<IntegrityVerdict>;
  /** The folder the factory adds evidence to (`evidence.dir`). The only change allowed between the verified commit and a PR head. */
  evidenceDir?: string;
  /** The commit status state for a flagged gate. Default `pending` (yellow). See `prset.flaggedStatus` in the config. */
  flaggedStatus?: 'pending' | 'failure' | 'success';
  /**
   * Logins whose approval counts. When it is not set, an approval counts only from the repo's owner, a member
   * or a collaborator. In both cases the pull request's own author never counts as its approver.
   */
  approvers?: string[];
  fetch?: Fetch;
  retryDelayMs?: number;
}

interface GhPull {
  number: number;
  title: string;
  body: string | null;
  draft: boolean;
  node_id?: string;
  merged?: boolean;
  merge_commit_sha?: string | null;
  user?: { login: string } | null;
  head: { ref: string; sha: string };
  base: { ref: string };
}

interface GhReview {
  user: { login: string } | null;
  state: string;
  commit_id: string;
  author_association?: string;
}

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * GitHub as the code host. Written against the REST API and covered by unit
 * tests with a fake HTTP layer; it has not been run against github.com.
 *
 * The two keys on GitHub:
 * - Verification is a commit status named `factory/verification` on the exact
 *   head commit. This adapter sets it from the orchestrator's credential. For a
 *   stricter split, let `verification/verify.yml` set it with its own token and
 *   make it a required status check, then remove the Commit statuses permission
 *   from the factory's credential.
 * - Approval is a human review on GitHub. The factory never approves. Turn on
 *   "dismiss stale approvals when new commits are pushed"; `mergeable` also
 *   checks that the approval is for the current head commit.
 *
 * Add a ruleset that restricts the factory's credential to `factory/*`
 * branches. The same rule is enforced here, but the server is the one that counts.
 */
export class GitHubCodeHost implements CodeHost {
  private readonly api: JsonApi;
  private readonly gitUrl: string;

  constructor(private readonly opts: GitHubOptions) {
    this.gitUrl = (opts.gitUrl ?? 'https://github.com').replace(/\/$/, '');
    this.api = new JsonApi(
      'GitHub',
      (opts.apiUrl ?? 'https://api.github.com').replace(/\/$/, ''),
      { authorization: `Bearer ${opts.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'software-factory' },
      opts.fetch,
      opts.retryDelayMs,
    );
    setGitAuth(`${this.gitUrl}/`, 'x-access-token', opts.token);
  }

  private slug(repo: string): string {
    const slug = this.opts.repos[repo];
    if (!slug) throw new Error(`repo ${repo} has no \`github: owner/name\` entry in the service map`);
    return slug;
  }

  source(repo: string): string {
    return `${this.gitUrl}/${this.slug(repo)}.git`;
  }

  async headSha(repo: string, ref: string): Promise<string> {
    const commit = await this.api.find<{ sha: string }>(`/repos/${this.slug(repo)}/commits/${encodeURIComponent(ref)}`);
    if (!commit) throw new Error(`${repo}: ref not found: ${ref}`);
    return commit.sha;
  }

  async findBranch(repo: string, branch: string): Promise<string | null> {
    const ref = await this.api.find<{ object: { sha: string } }>(`/repos/${this.slug(repo)}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`);
    return ref?.object.sha ?? null;
  }

  pushBranch(opts: PushOptions): Promise<string> {
    return pushPatch(this.source(opts.repo), opts, () => this.findBranch(opts.repo, opts.branch));
  }

  private get evidenceDir(): string {
    return this.opts.evidenceDir ?? 'factory-evidence';
  }

  publishEvidence(o: Omit<EvidencePush, 'dir'>): Promise<string> {
    return pushEvidence(this.source(o.repo), { ...o, dir: this.evidenceDir }, () => this.findBranch(o.repo, o.branch));
  }

  headIsVerified(repo: string, verifiedSha: string, head: string): Promise<IntegrityVerdict> {
    return (this.opts.verifyHead ?? verifiedOrEvidenceOnly)(this.source(repo), verifiedSha, head, this.evidenceDir);
  }

  /**
   * A blob link pinned to a commit. An image or GIF gets `?raw=true` so it renders in the PR for anyone who can read the repo. A video
   * gets the plain blob link, which opens in the repository's own file viewer (a raw link would only download or hand the file to the browser).
   */
  fileUrl(repo: string, sha: string, path: string): string {
    const raw = /\.(mp4|webm|mov)$/i.test(path) ? '' : '?raw=true';
    return `${this.gitUrl}/${this.slug(repo)}/blob/${sha}/${path.split('/').map(encodeURIComponent).join('/')}${raw}`;
  }

  private toPr(repo: string, p: GhPull): PullRequest {
    // Checks and approvals are read live by `mergeable`; they are not cached on the PR.
    return { repo, number: p.number, branch: p.head.ref, base: p.base.ref, title: p.title, body: p.body ?? '', draft: p.draft, headSha: p.head.sha, checks: [], approvals: [] };
  }

  async findPr(repo: string, branch: string): Promise<PullRequest | null> {
    const slug = this.slug(repo);
    const owner = slug.split('/')[0]!;
    const found = await this.api.request<GhPull[]>('GET', `/repos/${slug}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    return found[0] ? this.toPr(repo, found[0]) : null;
  }

  async openPr(pr: Pick<PullRequest, 'repo' | 'branch' | 'base' | 'title' | 'body' | 'headSha'>): Promise<PullRequest> {
    // Check before create, here as well as in the orchestrator: a PR is the one thing a retry must never duplicate.
    const existing = await this.findPr(pr.repo, pr.branch);
    if (existing) return existing;
    try {
      const created = await this.api.request<GhPull>('POST', `/repos/${this.slug(pr.repo)}/pulls`, { title: outbound(pr.title), head: pr.branch, base: pr.base, body: outbound(pr.body), draft: true });
      return this.toPr(pr.repo, created);
    } catch (err) {
      // A retry after a lost answer finds that GitHub already made it: adopt that pull request instead of failing.
      if (err instanceof HttpError && err.status === 422 && /already exists/i.test(err.message)) {
        const again = await this.findPr(pr.repo, pr.branch);
        if (again) return again;
      }
      throw err;
    }
  }

  async updatePr(repo: string, number: number, patch: Partial<Pick<PullRequest, 'body' | 'headSha' | 'title'>>): Promise<PullRequest> {
    // The head commit follows the branch on GitHub; only the text can be edited.
    const edit: Record<string, string> = {};
    if (patch.title !== undefined) edit.title = outbound(patch.title);
    if (patch.body !== undefined) edit.body = outbound(patch.body);
    const path = `/repos/${this.slug(repo)}/pulls/${number}`;
    return this.toPr(repo, Object.keys(edit).length ? await this.api.request<GhPull>('PATCH', path, edit) : await this.api.request<GhPull>('GET', path));
  }

  async recordCheck(repo: string, sha: string, name: string, conclusion: 'pass' | 'flagged' | 'fail', note?: string): Promise<void> {
    // GitHub keeps 140 characters of a status description.
    let description: string;
    if (conclusion === 'flagged') description = note ? (note.startsWith(NEEDS_LOOK) ? note : `${NEEDS_LOOK}: ${note}`) : `${NEEDS_LOOK}; see the PR body`;
    else {
      const base = conclusion === 'pass' ? 'Verification passed for this commit' : 'Verification failed for this commit';
      description = note ? `${base}; ${note}` : base;
    }
    // "Flagged" means the proof is incomplete, not that anything failed: yellow by default. Red is for a gate that failed.
    const state = conclusion === 'pass' ? 'success' : conclusion === 'flagged' ? (this.opts.flaggedStatus ?? 'pending') : 'failure';
    await this.api.request('POST', `/repos/${this.slug(repo)}/statuses/${sha}`, { state, context: name, description: outbound(description).slice(0, 140) });
  }

  approve(): Promise<void> {
    throw new Error('the factory never approves on GitHub; a person approves the pull request there');
  }

  async mergeable(repo: string, number: number, verifiedHead?: string): Promise<{ ok: boolean; reasons: string[] }> {
    const slug = this.slug(repo);
    const pr = await this.api.request<GhPull>('GET', `/repos/${slug}/pulls/${number}`);
    const head = pr.head.sha;
    const reasons: string[] = [];
    if (verifiedHead && head !== verifiedHead) {
      // Evidence the factory added on top of the verified commit does not change what was verified; anything else does.
      const v = await this.headIsVerified(repo, verifiedHead, head);
      if (!v.ok) reasons.push(`the PR is at ${head.slice(0, 8)} but the verified set used ${verifiedHead.slice(0, 8)}${v.reasons[0] ? ` (${v.reasons[0]})` : ''}`);
    }

    // Every page of both lists is read. A list that cannot be read in full means "not mergeable", never a guess.
    let statuses: { context: string; state: string; description?: string | null }[];
    let reviews: GhReview[];
    try {
      // Statuses come newest first, so the first match for a context is its current state on this exact commit.
      statuses = await this.api.paginate(`/repos/${slug}/commits/${head}/statuses`);
      reviews = await this.api.paginate(`/repos/${slug}/pulls/${number}/reviews`);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return { ok: false, reasons: [`could not read the complete status or review history: ${err.message}`] };
    }

    const status = statuses.find((s) => s.context === VERIFICATION_CHECK);
    if (!status) reasons.push('no verification evidence for the head commit');
    else if (status.state !== 'success') reasons.push(`verification is "${status.state}" for the head commit`);
    // A flagged commit is never "passed", whatever colour the setting gives its status.
    else if (status.description?.startsWith(NEEDS_LOOK)) reasons.push('verification flagged the head commit: it needs a human look');

    // Latest review per person wins; an approval of an older commit does not count.
    const latest = new Map<string, GhReview>();
    for (const r of reviews) if (r.user && r.state !== 'COMMENTED') latest.set(r.user.login, r);
    const states = [...latest.values()];
    // Anyone's request for changes blocks, but only a trusted person's approval counts, and never the author's own.
    if (states.some((r) => r.state === 'CHANGES_REQUESTED')) reasons.push('a reviewer has requested changes');
    const approvals = states.filter((r) => r.state === 'APPROVED' && r.commit_id === head);
    const trusted = approvals.filter((r) => this.isTrustedApprover(r, pr.user?.login));
    if (trusted.length === 0) {
      reasons.push('no human approval for the head commit');
      const ignored = approvals.filter((r) => !trusted.includes(r)).map((r) => r.user!.login);
      if (ignored.length > 0) reasons.push(`approval from ${ignored.join(', ')} does not count: not a trusted approver`);
    }
    if (pr.draft) reasons.push('the pull request is still a draft');
    return { ok: reasons.length === 0, reasons };
  }

  /**
   * Autonomous merge into the integration branch. The server also has to agree: the merge call carries the head
   * SHA, so GitHub refuses if the branch moved, and branch protection on the integration branch still applies.
   */
  async integrate(repo: string, number: number, o: IntegrateOptions): Promise<IntegrateResult> {
    const slug = this.slug(repo);
    const pr = await this.api.request<GhPull>('GET', `/repos/${slug}/pulls/${number}`);
    if (pr.merged) {
      // Already merged: by an earlier attempt of ours, or by a person. It counts as ours only if it went where we meant it to.
      const landed = pr.merge_commit_sha ? await this.landedOn(slug, pr.merge_commit_sha, o.integrationBranch) : null;
      if (pr.base.ref !== o.integrationBranch) return { merged: false, reasons: [`${repo}#${number} is already merged, but into ${pr.base.ref}, not ${o.integrationBranch}; the factory will not treat it as its own`] };
      if (landed !== true) return { merged: false, reasons: [`${repo}#${number} is already merged, but GitHub could not confirm the merge commit is on ${o.integrationBranch}; the factory will not treat it as its own until it can`] };
      return { merged: true, mergedSha: pr.merge_commit_sha ?? undefined, reasons: [] };
    }
    let statuses: { context: string; state: string; description?: string | null }[];
    let reviews: GhReview[];
    try {
      statuses = await this.api.paginate(`/repos/${slug}/commits/${pr.head.sha}/statuses`);
      reviews = await this.api.paginate(`/repos/${slug}/pulls/${number}/reviews`);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return { merged: false, reasons: [`could not read the complete status or review history: ${err.message}`] };
    }
    const latest = new Map<string, GhReview>();
    for (const r of reviews) if (r.user && r.state !== 'COMMENTED') latest.set(r.user.login, r);
    const verificationStatus = statuses.find((s) => s.context === VERIFICATION_CHECK);
    const state = verificationStatus?.state;
    const headVerified = !!o.expectedHead && pr.head.sha !== o.expectedHead && (await this.headIsVerified(repo, o.expectedHead, pr.head.sha)).ok;
    const reasons = integrationBlockers({
      base: pr.base.ref,
      integrationBranch: o.integrationBranch,
      neverAuto: [],
      // A flagged commit is never "pass", whatever colour the setting gives its status.
      verification: state === undefined ? undefined : state === 'success' ? (verificationStatus?.description?.startsWith(NEEDS_LOOK) ? 'flagged' : 'pass') : state,
      changesRequested: [...latest.values()].some((r) => r.state === 'CHANGES_REQUESTED'),
      headSha: pr.head.sha,
      expectedHead: o.expectedHead,
      headVerified,
    });
    if (reasons.length > 0) return { merged: false, reasons };

    // The restore point: the integration branch as it is right now, before this merge.
    const before = await this.findBranch(repo, o.integrationBranch);
    const moved = checkBase(before, o);
    if (moved.length > 0 || !before) return { merged: false, reasons: moved };
    const restoreTag = restoreTagName(o.ticket, o.at);
    try {
      await this.api.request('POST', `/repos/${slug}/git/refs`, { ref: `refs/tags/${restoreTag}`, sha: before });
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 422) throw err;
      // 422 can mean "already exists" or a validation failure. Read the tag back: it is a restore point only if it
      // points at the branch tip this merge starts from.
      const tag = await this.api.find<{ object: { sha: string } }>(`/repos/${slug}/git/ref/tags/${restoreTag.split('/').map(encodeURIComponent).join('/')}`);
      if (tag?.object.sha !== before) return { merged: false, reasons: [`could not create the restore tag ${restoreTag}: ${err.message}`] };
    }
    if (pr.draft) {
      try {
        await this.markReady(pr);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
        return { merged: false, restoreTag, reasons: [`could not take the pull request out of draft: ${err.message}`] };
      }
    }
    // GitHub's merge call guards the head commit but not the target branch, so someone could retarget the PR between the
    // checks above and the merge. Look again as late as possible. Only branch protection on the integration branch closes
    // the gap completely; this narrows it and the check after the merge says so if it happened anyway.
    const fresh = await this.api.request<GhPull>('GET', `/repos/${slug}/pulls/${number}`);
    if (fresh.base.ref !== o.integrationBranch || fresh.head.sha !== pr.head.sha) {
      return { merged: false, restoreTag, reasons: [`the pull request changed just before the merge (base ${fresh.base.ref}, head ${fresh.head.sha.slice(0, 8)}); nothing was merged`] };
    }
    try {
      const done = await this.api.request<{ merged: boolean; sha: string }>('PUT', `/repos/${slug}/pulls/${number}/merge`, { sha: pr.head.sha, merge_method: 'merge' });
      if (!done.merged) return { merged: false, restoreTag, reasons: ['GitHub did not merge the pull request'] };
      const landed = await this.landedOn(slug, done.sha, o.integrationBranch);
      if (landed === false) return { merged: false, restoreTag, reasons: [`WARNING: ${repo}#${number} was merged (${done.sha.slice(0, 8)}) but that commit is not on ${o.integrationBranch}. It was probably retargeted. A person must check which branch it went to; nothing was reverted automatically`] };
      return { merged: true, mergedSha: done.sha, restoreTag, reasons: [] };
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      // The write may have gone through before a lost answer. Look again before calling it a refusal, so a merged
      // PR is never left out of a rollback.
      const now = await this.api.request<GhPull>('GET', `/repos/${slug}/pulls/${number}`).catch(() => null);
      if (now?.merged && now.merge_commit_sha) {
        // The same destination check as the normal path: a lost answer must not make a merge into the wrong branch look fine.
        const landed = await this.landedOn(slug, now.merge_commit_sha, o.integrationBranch);
        if (landed === false || now.base.ref !== o.integrationBranch) return { merged: false, restoreTag, reasons: [`WARNING: ${repo}#${number} was merged (${now.merge_commit_sha.slice(0, 8)}) but that commit is not on ${o.integrationBranch} (base ${now.base.ref}). A person must check which branch it went to; nothing was reverted automatically`] };
        return { merged: true, mergedSha: now.merge_commit_sha, restoreTag, reasons: [] };
      }
      return { merged: false, restoreTag, reasons: [`GitHub refused the merge: ${err.message}`] };
    }
  }

  async mergeState(repo: string, number: number): Promise<MergeState> {
    const slug = this.slug(repo);
    const pr = await this.api.request<GhPull & { state?: string }>('GET', `/repos/${slug}/pulls/${number}`);
    if (pr.merged && pr.merge_commit_sha) {
      return { state: 'merged', mergedSha: pr.merge_commit_sha, base: pr.base.ref, headSha: pr.head.sha, onBase: (await this.landedOn(slug, pr.merge_commit_sha, pr.base.ref)) === true };
    }
    return { state: pr.state === 'open' ? 'open' : 'closed' };
  }

  async prState(repo: string, number: number): Promise<PrOutcomeState> {
    const pr = await this.api.request<GhPull & { state?: string }>('GET', `/repos/${this.slug(repo)}/pulls/${number}`);
    if (pr.merged) return { state: 'merged', headSha: pr.head.sha };
    return { state: pr.state === 'open' ? 'open' : 'closed' };
  }

  /** Is `sha` in the history of `branch`? null when GitHub could not say. */
  private async landedOn(slug: string, sha: string, branch: string): Promise<boolean | null> {
    const cmp = await this.api.find<{ status?: string }>(`/repos/${slug}/compare/${sha}...${branch.split('/').map(encodeURIComponent).join('/')}`).catch(() => null);
    if (!cmp?.status) return null;
    return cmp.status === 'identical' || cmp.status === 'ahead';
  }

  private async markReady(pr: GhPull): Promise<void> {
    if (!pr.node_id) throw new HttpError(0, 'the pull request has no node id');
    const query = 'mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id } } }';
    const base = (this.opts.apiUrl ?? 'https://api.github.com').replace(/\/$/, '').replace(/\/v3$/, '');
    const graph = new JsonApi('GitHub', base, { authorization: `Bearer ${this.opts.token}`, 'user-agent': 'software-factory' }, this.opts.fetch, this.opts.retryDelayMs);
    const out = await graph.request<{ errors?: { message: string }[] }>('POST', '/graphql', { query, variables: { id: pr.node_id } });
    if (out.errors?.length) throw new HttpError(0, out.errors.map((e) => e.message).join('; '));
  }

  /** The repo's own CI on a commit: commit statuses and check runs, all pages. An unreadable list is "pending", never a pass. */
  async ciState(repo: string, sha: string): Promise<CiState> {
    const slug = this.slug(repo);
    try {
      const statuses = (await this.api.paginate<{ context: string; state: string }>(`/repos/${slug}/commits/${sha}/statuses`)).filter((s) => s.context !== VERIFICATION_CHECK);
      const latest = new Map<string, string>();
      for (const s of statuses) if (!latest.has(s.context)) latest.set(s.context, s.state);
      const runs: { conclusion: string | null; status: string }[] = [];
      for (let page = 1; ; page++) {
        const res = await this.api.request<{ total_count: number; check_runs: { conclusion: string | null; status: string }[] }>('GET', `/repos/${slug}/commits/${sha}/check-runs?per_page=100&page=${page}`);
        runs.push(...res.check_runs);
        if (runs.length >= res.total_count) break;
        if (page >= 30 || res.check_runs.length === 0) return 'pending';
      }
      const bad = new Set(['failure', 'error']);
      const badRun = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);
      if ([...latest.values()].some((s) => bad.has(s)) || runs.some((r) => r.conclusion && badRun.has(r.conclusion))) return 'failure';
      if ([...latest.values()].some((s) => s === 'pending') || runs.some((r) => r.status !== 'completed')) return 'pending';
      return latest.size + runs.length === 0 ? 'none' : 'success';
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      return 'pending';
    }
  }

  async openRevert(o: RevertOptions): Promise<PullRequest> {
    const { branch, headSha } = await pushRevert(this.source(o.repo), o);
    return this.openPr({ repo: o.repo, branch, base: o.integrationBranch, title: `Revert ${o.ticket}`, body: `Reverts the factory's merge ${o.mergedSha.slice(0, 8)} because a check failed after it.`, headSha });
  }

  async feedback(repo: string, number: number): Promise<PrFeedback> {
    const slug = this.slug(repo);
    const pr = await this.api.request<GhPull & { state?: string }>('GET', `/repos/${slug}/pulls/${number}`);
    const trusted = (u: { user?: { login: string } | null; author_association?: string }) => Boolean(u.user?.login) && u.user!.login !== pr.user?.login && TRUSTED_ASSOCIATIONS.has(u.author_association ?? '');
    const items: PrFeedback['items'] = [];
    const reviews = await this.api.paginate<GhReview & { body?: string; user: { login: string } | null }>(`/repos/${slug}/pulls/${number}/reviews`);
    for (const r of reviews) if (trusted(r as never) && (r.body ?? '').trim()) items.push({ kind: 'review', author: r.user!.login, verdict: r.state, body: r.body!.trim() });
    const inline = await this.api.paginate<{ user: { login: string } | null; body?: string; path?: string; author_association?: string }>(`/repos/${slug}/pulls/${number}/comments`);
    for (const c of inline) if (trusted(c) && (c.body ?? '').trim()) items.push({ kind: 'inline', author: c.user!.login, path: c.path, body: c.body!.trim() });
    const talk = await this.api.paginate<{ user: { login: string } | null; body?: string; author_association?: string }>(`/repos/${slug}/issues/${number}/comments`);
    for (const c of talk) if (trusted(c) && (c.body ?? '').trim()) items.push({ kind: 'comment', author: c.user!.login, body: c.body!.trim() });
    return { state: pr.merged ? 'merged' : pr.state === 'open' ? 'open' : 'closed', items };
  }

  private isTrustedApprover(review: GhReview, author: string | undefined): boolean {
    const login = review.user?.login.toLowerCase();
    if (!login) return false;
    if (author && login === author.toLowerCase()) return false;
    if (this.opts.approvers) return this.opts.approvers.some((a) => a.toLowerCase() === login);
    return TRUSTED_ASSOCIATIONS.has(review.author_association ?? '');
  }
}

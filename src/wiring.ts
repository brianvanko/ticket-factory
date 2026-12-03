import { join } from 'node:path';
import type { AgentRunner } from './agents/runner.js';
import { readProxyLedger } from './budget/ledger.js';
import { Limits } from './budget/limits.js';
import type { Context } from './config.js';
import { JiraTracker } from './intake/jira.js';
import { FileTracker, type Tracker } from './intake/tracker.js';
import { EventLog } from './log/eventlog.js';
import type { Deps } from './orchestrator.js';
import type { CodeHost } from './prset/codehost.js';
import type { RepublishDeps } from './prset/republish.js';
import { GitHubCodeHost } from './prset/github.js';
import { LocalCodeHost } from './prset/local-codehost.js';
import { Staging } from './prset/staging.js';
import { JsonApi } from './util/http.js';
import { DockerPlane, type PlaneOptions } from './verify/plane.js';
import type { Verifier } from './verify/verifier.js';

const need = (name: string, why: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; ${why}`);
  return value;
};

/** The code host named in `adapters.codehost`. */
export function makeCodeHost(ctx: Context): CodeHost {
  const { adapters } = ctx.config;
  if (adapters.codehost === 'local') return new LocalCodeHost(ctx.serviceMap, ctx.paths.state, ctx.config.evidence.dir);
  const repos: Record<string, string> = {};
  for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) {
    if (!repo.github) throw new Error(`repo ${name} needs a \`github: owner/name\` line in the service map when adapters.codehost is github`);
    repos[name] = repo.github;
  }
  return new GitHubCodeHost({ evidenceDir: ctx.config.evidence.dir, token: need('GITHUB_TOKEN', 'the github code host needs it'), repos, apiUrl: adapters.githubApiUrl, gitUrl: adapters.githubGitUrl, approvers: adapters.githubApprovers, flaggedStatus: ctx.config.prset.flaggedStatus });
}

/** The Jira REST client (the token comes from the environment), for the pieces that create issues. */
export function makeJiraApi(ctx: Context): JsonApi {
  const { adapters } = ctx.config;
  if (!adapters.jiraBaseUrl) throw new Error('adapters.jiraBaseUrl is missing in factory.config.yaml');
  const auth = Buffer.from(`${need('JIRA_EMAIL', 'the jira tracker needs it')}:${need('JIRA_API_TOKEN', 'the jira tracker needs it')}`).toString('base64');
  return new JsonApi('Jira', adapters.jiraBaseUrl.replace(/\/$/, ''), { authorization: `Basic ${auth}`, accept: 'application/json', 'content-type': 'application/json' });
}

/** The tracker named in `adapters.tracker`. `ticketsDir` is used by the file tracker only. */
export function makeTracker(ctx: Context, ticketsDir: string): Tracker {
  const { adapters } = ctx.config;
  if (adapters.tracker === 'file') return new FileTracker(ticketsDir, ctx.paths.state);
  if (!adapters.jiraBaseUrl) throw new Error('adapters.jiraBaseUrl is missing in factory.config.yaml');
  return new JiraTracker({ baseUrl: adapters.jiraBaseUrl, email: need('JIRA_EMAIL', 'the jira tracker needs it'), token: need('JIRA_API_TOKEN', 'the jira tracker needs it'), owners: adapters.jiraOwners });
}

/**
 * The kit: the code host, the staging repo and the verification plane, built once and built the same way for every caller.
 *
 * Module. `factory verify`, `factory republish`, the service's re-verification and `wire()` each used to make their own `Staging` and
 * `DockerPlane`, so "candidates are verified from the local staging repo, and the real code host sees one only after the gate passed"
 * was a rule four places had to remember. It is one place now (locality): a change to how the plane finds a candidate is made here.
 *
 * Interface. What a caller must know:
 * - `assembleKit(ctx, { ticketsDir, plane? })` builds the code host named in `adapters.codehost` at once, so a missing token or a
 *   repo without a `github:` line fails here and not later. It makes no network call and starts no container.
 * - `kit.verifier` verifies from `kit.staging`, never from the code host. Pass `plane` (the cache switch, a progress line) only where
 *   the caller prints progress; the service passes none.
 * - `kit.tracker()` builds the tracker on first use and returns the same one after. It is lazy because a verify run that reads its
 *   request from a file never needs Jira and must not fail for want of a Jira token.
 * - `kit.republishDeps(log)` is everything `republish` takes, with the evidence going to `runs/<ticket>/republish-<time>`.
 *
 * Seams. `CodeHost` (local, GitHub) and `Tracker` (file, Jira) are the two real seams, each with two adapters; the kit adds none.
 */
export interface Kit {
  codehost: CodeHost;
  staging: Staging;
  verifier: Verifier;
  /** The configured tracker, built on first use. */
  tracker(): Tracker;
  /** What `republish` takes: this kit's pieces plus the log and where the new evidence goes. */
  republishDeps(log: EventLog): RepublishDeps;
}

export interface KitOptions {
  /** Where the file tracker keeps its ticket files. The Jira tracker ignores it. */
  ticketsDir: string;
  plane?: PlaneOptions;
}

export function assembleKit(ctx: Context, opts: KitOptions): Kit {
  const codehost = makeCodeHost(ctx);
  const staging = new Staging(ctx.paths.state, codehost);
  // Candidates are verified from the local staging repo; the real code host gets one only after the gate passed.
  const verifier = new DockerPlane(ctx, (repo) => staging.source(repo), opts.plane);
  let tracker: Tracker | undefined;
  const getTracker = (): Tracker => (tracker ??= makeTracker(ctx, opts.ticketsDir));
  return {
    codehost,
    staging,
    verifier,
    tracker: getTracker,
    republishDeps: (log) => ({
      ctx,
      log,
      tracker: getTracker(),
      codehost,
      staging,
      verifier,
      outDir: (t) => join(ctx.paths.state, 'runs', t, `republish-${Date.now()}`),
    }),
  };
}

/** Assembles the factory: the configured tracker and code host, the Docker verification plane, the budget. */
export function wire(ctx: Context, runner: AgentRunner, opts: { ticketsDir: string; plane?: PlaneOptions }): Deps {
  const log = new EventLog(join(ctx.paths.state, 'events.db'));
  const kit = assembleKit(ctx, opts);
  return {
    ctx,
    log,
    tracker: kit.tracker(),
    codehost: kit.codehost,
    runner,
    verifier: kit.verifier,
    limits: new Limits(log, ctx.config.budgets, () => readProxyLedger(ctx.paths.state)),
  };
}

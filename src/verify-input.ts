import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Context } from './config.js';
import type { Tracker } from './intake/tracker.js';
import type { EventLog } from './log/eventlog.js';
import { PlanSchema } from './plan/schema.js';
import type { CodeHost } from './prset/codehost.js';
import { VerifyRequestSchema, requestFromLog, verifyInputFrom, type VerifyRequest } from './verify/request.js';

/**
 * What `factory verify` hands the verification plane, built from whichever of the three ways in the person used.
 *
 * Module. This was inline in cli.ts, where nothing could call or test it without a command line. It is one module with three entry
 * points and one policy: every way in builds a `VerifyRequest` and goes through `verifyInputFrom`, the same normalisation `run` applies.
 *
 * Interface. What a caller must know:
 * - `verifyInputFromFiles` takes `--request` (a whole request file, what CI passes) or `--plan` plus `--repo name=<base>..<head>`
 *   (the older explicit form, with the ticket's kind from `kind`). It pins every service-map repo that the request names no base for
 *   to the code host's current head of that repo's default branch, so it makes one `headSha` call per such repo.
 * - `verifyInputFromTicket` rebuilds the request from the durable event log and the tracker. It pins nothing, because the log already
 *   holds the base commits.
 * - Bad input throws an Error whose message names what was wrong (a `--repo` that is not `name=<sha>..<sha>`, a file that is missing or
 *   not JSON, a request or plan that fails its schema). Nothing here starts Docker or writes a file.
 */

const REPO_SPEC = /^([\w-]+)=([0-9a-f]{7,40})\.\.([0-9a-f]{7,40})$/;

export interface RepoSpec {
  name: string;
  baseSha: string;
  headSha: string;
}

/** `name=<base-sha>..<head-sha>` for each `--repo`. */
export function parseRepoSpecs(specs: string[]): RepoSpec[] {
  return specs.map((spec) => {
    const m = REPO_SPEC.exec(spec);
    if (!m) throw new Error(`--repo must look like name=<base-sha>..<head-sha>, got ${spec}`);
    return { name: m[1]!, baseSha: m[2]!, headSha: m[3]! };
  });
}

export interface FileInput {
  /** `--request <file.json>`. */
  requestFile?: string;
  /** `--plan <file.json>`; used when there is no request file. */
  planFile?: string;
  /** Every `--repo` given. */
  repoSpecs: string[];
  /** `--kind`, the ticket's kind for the plan form. */
  kind?: string;
  /** `--bump` with its `--advisory` list. */
  bump?: { advisories: string[] };
  /** `--out`; default `<state>/verify/<ticket>`. */
  out?: string;
}

/** The request a request file or a plan file plus `--repo` rows describes, checked against the request schema. */
export function requestFromFiles(f: FileInput): VerifyRequest {
  const repos = parseRepoSpecs(f.repoSpecs);
  const raw: unknown = f.requestFile
    ? JSON.parse(readFileSync(resolve(f.requestFile), 'utf8'))
    : { ticket: PlanSchema.parse(JSON.parse(readFileSync(resolve(f.planFile!), 'utf8'))).ticket, plan: JSON.parse(readFileSync(resolve(f.planFile!), 'utf8')), repos, ticketKind: f.kind, bump: f.bump };
  return VerifyRequestSchema.parse(raw);
}

/** Each service-map repo's base commit: the one the request names, else the code host's current head of its default branch. */
export async function pinBases(ctx: Context, codehost: Pick<CodeHost, 'headSha'>, req: VerifyRequest): Promise<Record<string, string>> {
  const pinned: Record<string, string> = {};
  for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) pinned[name] = req.repos.find((r) => r.name === name)?.baseSha ?? (await codehost.headSha(name, repo.defaultBranch));
  return pinned;
}

export async function verifyInputFromFiles(ctx: Context, codehost: Pick<CodeHost, 'headSha'>, f: FileInput) {
  const req = requestFromFiles(f);
  const pinned = await pinBases(ctx, codehost, req);
  return verifyInputFrom(ctx, req, resolve(f.out ?? join(ctx.paths.state, 'verify', req.ticket)), pinned);
}

export async function verifyInputFromTicket(ctx: Context, log: EventLog, tracker: Pick<Tracker, 'get'>, id: string) {
  const ticket = await tracker.get(id);
  const req = requestFromLog(log, id, ticket);
  return verifyInputFrom(ctx, req, join(ctx.paths.state, 'runs', id, `reverify-${Date.now()}`), {});
}

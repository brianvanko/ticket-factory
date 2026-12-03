import type { Receipt } from '../budget/limits.js';
import type { Ticket } from '../intake/tracker.js';
import type { ResolvedChoice } from './playbook-choice.js';
import type { Plan, PlanRepo } from '../plan/schema.js';
import type { AgentNote, EvidenceManifest, Review } from '../verify/evidence.js';

/** A repo at an exact commit, cloned fresh for each agent run. */
export interface RepoAt {
  name: string;
  source: string;
  sha: string;
}

/** Common to every agent run. */
interface RunInput {
  /** Stop the run once its estimated cost passes this. Set by the budget; absent means no mid-run limit. */
  maxCostUsd?: number;
}

export interface PlanInput extends RunInput {
  ticket: Ticket;
  repos: RepoAt[];
  model: string;
  /** Set on a second try: why the first plan was rejected, so the investigator fixes that and not something else. */
  previousError?: string;
  /** What the agent may ask the engine to look up, and the rules (built in code from the registry; empty when nothing is usable). */
  dataBrief?: string;
  /** The extra round only: the section holding what the engine fetched for the agent's first answer, and what it refused. */
  dataAnswer?: string;
}

/** The note a second planning try gets. Empty on the first try. The error is the factory's own schema message, not model text. */
export function retryNote(previousError?: string): string {
  if (!previousError) return '';
  return `\n\n## Your previous plan was rejected\n\nThe factory could not read the plan you wrote, for this reason:\n\n${previousError.slice(0, 1500)}\n\nWrite plan.json again and fix exactly that. Keep the field names and shapes the playbook shows (for a campaign: repos, goal, invariants and doneChecks as objects with name, repo and command, and steps).`;
}

export interface DiscoverInput extends RunInput {
  /** The repo to learn how to verify, at one commit, read-only. */
  repo: RepoAt;
  model: string;
  /** What the factory already knows about how the repo is run, from the service map. */
  known: string;
}

export interface DraftSealedInput extends RunInput {
  /** The repo to draft hidden cases for, at its base commit, read-only. */
  repo: RepoAt;
  /** Every repo of the workspace at its base commit. Only the agent browser reads it: a stack needs all of its repos. */
  baseRepos?: RepoAt[];
  model: string;
  /** What the factory already knows about the repo and its services, from the service map and the visible journeys. Never a sealed case. */
  known: string;
}

export interface ExploreInput extends RunInput {
  /** The tickets to look at together, so a duplicate is found by comparing them. Their text is untrusted. */
  tickets: Ticket[];
  /** Every repo in the service map at its default branch, read-only. */
  repos: RepoAt[];
  model: string;
}

export interface CodeInput extends RunInput {
  ticket: Ticket;
  plan: Plan;
  task: PlanRepo;
  /** The repo to change, at its base commit. */
  target: RepoAt;
  /** Other repos in the plan, read-only. Providers are at their candidate commit. */
  context: RepoAt[];
  /** Every repo of the workspace at its base commit. Only the agent browser reads it: a stack needs all of its repos. */
  baseRepos?: RepoAt[];
  round: number;
  /** The playbook the engine resolved from the investigator's plan (see playbook-choice.ts). Absent in older callers: the label-or-kind rule then applies. */
  playbookChoice?: ResolvedChoice;
  /** The previous round's patch, pre-applied to the working tree in a repair round. */
  priorPatch?: string;
  /** Why the last attempt was rejected. */
  feedback?: string;
  /** Images from the last verification (the reference, the render, the diff) to place in the coder's sandbox at /workspace/design/. */
  feedbackImages?: { name: string; file: string }[];
  /** See PlanInput: what the coder may ask for, and, in the one extra round, what the engine fetched. */
  dataBrief?: string;
  dataAnswer?: string;
  model: string;
}

export interface CodeOutput {
  /** Untrusted. Validated before anything else touches it. */
  patch: string;
  claims: AgentNote | null;
  /** Files the agent created that .gitignore keeps out of the patch (and `patch.includeIgnored` does not allow). For a clear message when the patch is empty. */
  skippedIgnored?: string[];
  receipt: Receipt;
}

export interface ReviewInput extends RunInput {
  ticket: Ticket;
  plan: Plan;
  diffs: { repo: string; diff: string }[];
  /** The plan's repos at their candidate commits, for reading around the diff. */
  repos: RepoAt[];
  evidence: EvidenceManifest;
  model: string;
}

/**
 * The only way the orchestrator reaches a model. The orchestrator holds no
 * model reasoning of its own.
 */
export interface AgentRunner {
  plan(input: PlanInput): Promise<{ plan: unknown; receipt: Receipt }>;
  code(input: CodeInput): Promise<CodeOutput>;
  review(input: ReviewInput): Promise<{ review: unknown; receipt: Receipt }>;
  /** Proposes a verification profile for a repo. The output is untrusted: the plane checks it before anyone relies on it. */
  discover(input: DiscoverInput): Promise<{ proposal: unknown; receipt: Receipt }>;
  /** Reads tickets against the code and sorts them. Read-only; the output is untrusted and is checked before it is used. */
  explore(input: ExploreInput): Promise<{ exploration: unknown; receipt: Receipt }>;
  /**
   * Drafts hidden acceptance cases for a repo. The output is untrusted and goes only to the quarantine folder (`src/sealed/draft.ts`).
   * `sawRunning` is the engine's own record of whether the agent had a browser on the running app; the agent's word never counts.
   */
  draftSealed(input: DraftSealedInput): Promise<{ draft: unknown; receipt: Receipt; sawRunning: boolean }>;
}

export type { Review };

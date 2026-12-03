import { emptyReceipt } from '../budget/limits.js';
import { citableChecks } from '../verify/evidence.js';
import type { ResolvedChoice } from './playbook-choice.js';
import type { AgentRunner, CodeInput, CodeOutput, DiscoverInput, DraftSealedInput, ExploreInput, PlanInput, ReviewInput } from './runner.js';

export interface FakeScript {
  /** The plan to return, as a planner would write it. */
  plan: unknown;
  /** Patch per repo. A list gives one patch per round; the last one repeats. */
  patches: Record<string, string | string[]>;
  /** Pretend each agent run cost this much, for budget tests. */
  costUsd?: number;
  /** Throw on the nth agent call (1-based), to simulate a crash. */
  crashOnCall?: number;
  /** What the coder says about its work: which story matches which image, which test or story shows each criterion. */
  claims?: { design?: { image: string; story: string }[]; criteria?: unknown[]; proofs?: { requirement: string; kind: 'test' | 'journey' | 'acceptance' | 'diff'; where: string }[]; dataRequests?: unknown[] };
  /** What the investigator returns in the one extra round (the call that is given a `dataAnswer`). Without it, the same plan again. */
  planAfterData?: unknown;
  /** What the coder claims in the one extra round. Without it, the same claims again (so a request that repeats is seen to be ignored). */
  claimsAfterData?: FakeScript['claims'];
  /** The coder's patch per repo in the extra round. Without it, the same patch. */
  patchesAfterData?: Record<string, string>;
  /** What `discover` returns: { files: { path: content } }. */
  proposal?: unknown;
  /** What `explore` returns: { explorations: [...] }. */
  exploration?: unknown;
  /** What `draftSealed` returns: { cases: [{ slug, why, case }], unsure }. */
  sealedDraft?: unknown;
  /** Whether the fake drafter "had a browser on the running app". Default false. */
  sealedDraftSawRunning?: boolean;
  /**
   * One review per `review` call, in order; the last repeats. `reliedOn: 'all'` stands for every check the plane ran and
   * passed, which a real reviewer would cite. Without this, every review is a canned approval.
   */
  reviews?: Record<string, unknown>[];
}

/**
 * Replays canned agent output. Used by the factory's own tests and by
 * `factory selftest`, so the loop and the gate can be exercised with no model spend.
 */
export class FakeRunner implements AgentRunner {
  calls: { role: string; repo?: string; round?: number; feedback?: string; previousError?: string; playbookChoice?: ResolvedChoice; dataBrief?: string; dataAnswer?: string }[] = [];

  constructor(private readonly script: FakeScript) {}

  private tick(role: string, repo?: string, round?: number): void {
    this.calls.push({ role, repo, round });
    if (this.script.crashOnCall === this.calls.length) throw new Error(`simulated crash on agent call ${this.calls.length}`);
  }

  async plan(input: PlanInput) {
    this.tick('investigator');
    const call = this.calls[this.calls.length - 1]!;
    call.previousError = input.previousError;
    call.dataBrief = input.dataBrief;
    call.dataAnswer = input.dataAnswer;
    return { plan: input.dataAnswer && this.script.planAfterData !== undefined ? this.script.planAfterData : this.script.plan, receipt: { ...emptyReceipt('investigator', input.model), costUsd: this.script.costUsd ?? 0 } };
  }

  async code(input: CodeInput): Promise<CodeOutput> {
    this.tick('coder', input.target.name, input.round);
    const call = this.calls[this.calls.length - 1]!;
    call.feedback = input.feedback;
    call.playbookChoice = input.playbookChoice;
    call.dataBrief = input.dataBrief;
    call.dataAnswer = input.dataAnswer;
    const claims = (input.dataAnswer && this.script.claimsAfterData ? this.script.claimsAfterData : this.script.claims) ?? {};
    const entry = (input.dataAnswer ? this.script.patchesAfterData?.[input.target.name] : undefined) ?? this.script.patches[input.target.name];
    if (entry === undefined) throw new Error(`fake runner has no patch for ${input.target.name}`);
    const patch = Array.isArray(entry) ? (entry[Math.min(input.round, entry.length - 1)] ?? '') : entry;
    return {
      patch,
      claims: { design: claims.design ?? [], criteria: (claims.criteria ?? []) as never, proofs: claims.proofs ?? [], dataRequests: (claims.dataRequests ?? []) as never, doneMeans: input.plan.doneMeans, shownBy: [{ command: 'pnpm test', exitCode: 0 }], notProvenYet: [] },
      receipt: { ...emptyReceipt('coder', input.model, input.target.name), costUsd: this.script.costUsd ?? 0 },
    };
  }

  async discover(input: DiscoverInput) {
    this.tick('discoverer', input.repo.name);
    return { proposal: this.script.proposal ?? null, receipt: { ...emptyReceipt('discoverer', input.model, input.repo.name), costUsd: this.script.costUsd ?? 0 } };
  }

  async draftSealed(input: DraftSealedInput) {
    this.tick('sealed-drafter', input.repo.name);
    return {
      draft: this.script.sealedDraft ?? null,
      receipt: { ...emptyReceipt('sealed-drafter', input.model, input.repo.name), costUsd: this.script.costUsd ?? 0 },
      sawRunning: this.script.sealedDraftSawRunning ?? false,
    };
  }

  async explore(input: ExploreInput) {
    this.tick('explorer');
    return { exploration: this.script.exploration ?? null, receipt: { ...emptyReceipt('explorer', input.model), costUsd: this.script.costUsd ?? 0 } };
  }

  private reviewCalls = 0;

  async review(input: ReviewInput) {
    this.tick('reviewer');
    // The reviewer is never given outside data or a way to ask for it; a test reads these to prove the engine never passed any.
    this.calls[this.calls.length - 1]!.dataBrief = (input as { dataBrief?: string }).dataBrief;
    this.calls[this.calls.length - 1]!.dataAnswer = (input as { dataAnswer?: string }).dataAnswer;
    const scripted = this.script.reviews?.[Math.min(this.reviewCalls++, this.script.reviews.length - 1)];
    if (scripted) {
      const reliedOn = scripted.reliedOn === 'all' ? [...citableChecks(input.evidence)] : scripted.reliedOn;
      return { review: { ...scripted, reliedOn }, receipt: { ...emptyReceipt('reviewer', input.model), costUsd: this.script.costUsd ?? 0 } };
    }
    return {
      review: { verdict: 'approve', reliedOn: [...citableChecks(input.evidence)], comments: ['Canned review from the fake runner.'] },
      receipt: { ...emptyReceipt('reviewer', input.model), costUsd: this.script.costUsd ?? 0 },
    };
  }
}

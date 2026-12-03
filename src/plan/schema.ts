import { z } from 'zod';
import { InvariantSchema, StepSchema } from '../campaign/model.js';
import { dataRequests } from './data-request.js';
import { RequirementSchema } from './requirements.js';
import { PlaybookFields, refinePlaybookFields } from './playbook-fields.js';

export const LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;
export const LevelSchema = z.enum(LEVELS);
export type Level = z.infer<typeof LevelSchema>;

/**
 * A journey is data, not code: a list of steps against named services with
 * expectations. The verification plane runs it; agents only describe it.
 * An HTTP step fetches a path. A browser step drives a real headless browser
 * (Playwright); the browser steps of one journey share one page, in order.
 */
const target = z.string().regex(/^[a-z][a-z0-9-]*$/);

export const HttpStepSchema = z
  .object({
    /** Compose service name, for example `api` or `web`. */
    target,
    /** Defaults to GET. Request bodies are JSON. */
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
    path: z.string().startsWith('/'),
    /** Synthetic values only; the plane refuses anything credential-shaped in the stack's environment. */
    headers: z.record(z.string()).optional(),
    body: z.unknown().optional(),
    expect: z.object({
      status: z.number().int().optional(),
      bodyContains: z.array(z.string()).optional(),
      bodyNotContains: z.array(z.string()).optional(),
      /** Dotted path into the JSON body mapped to the exact expected value. */
      json: z.record(z.unknown()).optional(),
      /** Dotted paths that must NOT be present in the JSON body (a field that must not leak, a removed element). */
      jsonAbsent: z.array(z.string()).optional(),
    }),
  })
  .strict();

/**
 * A side-effect check. It names a probe from the repo's verification profile (a fixed, read-only SELECT);
 * the journey never holds SQL. `rows` is the exact result as arrays of column values, in column order.
 */
export const ProbeStepSchema = z
  .object({
    probe: z.string().regex(/^[a-z][a-z0-9-]*$/),
    expect: z.object({ rows: z.array(z.array(z.unknown())).optional(), count: z.number().int().min(0).optional() }).strict(),
  })
  .strict()
  .refine((s) => s.expect.rows !== undefined || s.expect.count !== undefined, 'a probe step needs rows or count');

/** How a browser step finds an element. Exactly one way per locator. */
const by = {
  role: z.string().optional(),
  /** Accessible name; only with `role`. */
  name: z.string().optional(),
  label: z.string().optional(),
  testId: z.string().optional(),
  text: z.string().optional(),
  css: z.string().optional(),
};
const oneWay = (l: { role?: string; name?: string; label?: string; testId?: string; text?: string; css?: string }): boolean =>
  [l.role, l.label, l.testId, l.text, l.css].filter((v) => v !== undefined).length === 1 && (l.name === undefined || l.role !== undefined);
const LocatorSchema = z.object(by).strict().refine(oneWay, 'a locator needs exactly one of role, label, testId, text, css');

const BrowserExpectSchema = z
  .object({
    /** Path of the page after the step, for example after a click that navigates. */
    urlPath: z.string().startsWith('/').optional(),
    /** Text that must be visible to a user. */
    visible: z.array(z.string()).optional(),
    notVisible: z.array(z.string()).optional(),
  })
  .strict();

export const BrowserStepSchema = z.union([
  z.object({ target, open: z.string().startsWith('/'), expect: BrowserExpectSchema.extend({ status: z.number().int().optional() }).strict().optional() }).strict(),
  z.object({ target, click: LocatorSchema, expect: BrowserExpectSchema.optional() }).strict(),
  z
    .object({
      target,
      fill: z.object({ ...by, value: z.string(), press: z.string().optional() }).strict().refine(oneWay, 'a locator needs exactly one of role, label, testId, text, css'),
      expect: BrowserExpectSchema.optional(),
    })
    .strict(),
]);

export const JourneyStepSchema = z.union([HttpStepSchema, BrowserStepSchema, ProbeStepSchema]);

export const JourneySchema = z.object({
  name: z.string(),
  steps: z.array(JourneyStepSchema).min(1).max(20),
});
export type Journey = z.infer<typeof JourneySchema>;

export const PlanRepoSchema = z.object({
  name: z.string(),
  dependsOn: z.array(z.string()).default([]),
  /** What this repo's coder must change. */
  task: z.string().min(1),
  criteria: z.array(z.string()).default([]),
});
export type PlanRepo = z.infer<typeof PlanRepoSchema>;

// A plan that only asks a question has nothing to build or prove, so the build-only fields may be left out.
const askingForInfo = (raw: unknown): unknown => {
  if (raw && typeof raw === 'object' && 'needsInfo' in raw && (raw as { needsInfo?: unknown }).needsInfo) {
    const r = raw as Record<string, unknown>;
    return { ...r, targetLevel: r.targetLevel ?? 'L0', doneMeans: r.doneMeans ?? 'a person answers the question in needsInfo' };
  }
  // A plan that proposes a campaign builds nothing itself: the owner approves the steps first.
  if (raw && typeof raw === 'object' && 'campaign' in raw && (raw as { campaign?: unknown }).campaign) {
    const r = raw as Record<string, unknown>;
    return { ...r, targetLevel: r.targetLevel ?? 'L0', doneMeans: r.doneMeans ?? 'the owner approves or changes the proposed steps' };
  }
  return raw;
};

export const PlanSchema = z.preprocess(askingForInfo, z.object({
  ticket: z.string(),
  kind: z.enum(['bug', 'feature', 'chore']),
  summary: z.string().min(1),
  rootCause: z.string().default(''),
  repos: z.array(PlanRepoSchema).default([]),
  /** Set when the work cannot proceed without an answer from a person. Then `repos` is empty and nothing is coded. */
  needsInfo: z.string().min(1).optional(),
  /** Outside data the investigator asks the engine to look at (at most 5). The engine decides; see src/mcp/requests.ts. */
  dataRequests: dataRequests(5),
  /**
   * A multi-step change proposed for the owner to approve, in place of a change. `repos` stays empty. The campaign's id is
   * the ticket's id and its title is the plan's summary.
   */
  campaign: z
    .object({
      repos: z.array(z.string()).min(1),
      goal: z.string().min(1),
      invariants: z.array(InvariantSchema).default([]),
      doneChecks: z.array(InvariantSchema).default([]),
      steps: z.array(StepSchema).min(1).max(40),
    })
    .optional(),
  /** For bugs: a journey that fails on the base SHAs and must pass on the candidates. */
  repro: JourneySchema.optional(),
  targetLevel: LevelSchema,
  doneMeans: z.string().min(1),
  /**
   * Everything the ticket asks for, one testable sentence each, written by the investigator before any code exists. The pull request
   * shows, for each, what proves it. A plan from before this field has none, and the PR then says the asks are not mapped.
   */
  requirements: z.array(RequirementSchema).max(30).optional(),
  /**
   * Plain steps a reviewer can follow by hand to see the change working, each an action plus what to expect (3 to 8). Shown in the PR
   * under "How to check it yourself", after a light screen (no email address, no secret-looking string, at most 200 characters each).
   * The coder may write its own in the coder note; those win. Optional: without any, the PR says so.
   */
  verifySteps: z.array(z.string().max(1000)).max(20).optional(),
  /** The investigator's choice of playbook, skills and (for figure-it-out) a procedure. See plan/playbook-fields.ts. */
  ...PlaybookFields,
}).superRefine((plan, ctx) => {
  refinePlaybookFields(plan, ctx);
  if (plan.needsInfo && plan.repos.length > 0) ctx.addIssue({ code: 'custom', message: 'a plan that needs information must not also list repos to change' });
  if (plan.campaign && (plan.repos.length > 0 || plan.needsInfo)) ctx.addIssue({ code: 'custom', message: 'a plan that proposes a campaign must leave repos empty and not set needsInfo' });
  if (!plan.needsInfo && !plan.campaign && plan.repos.length === 0) ctx.addIssue({ code: 'custom', message: 'a plan must list at least one repo, or set needsInfo to say what is missing, or propose a campaign' });
}));
export type Plan = z.infer<typeof PlanSchema>;

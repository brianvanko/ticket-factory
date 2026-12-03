import { z } from 'zod';
import { NoiseRuleSchema } from '../verify/browser-noise.js';

/**
 * A verification profile says how to bring a repo up for verification and what its features are. It is data.
 * A person reviews every change to one, because it decides what counts as proof. Values here are synthetic:
 * the plane refuses anything credential-shaped (see `planeEnv`).
 */
const name = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** A fixed, read-only SELECT against the synthetic database. Journeys refer to it by name and never hold SQL. */
export const ProbeSchema = z
  .object({
    /** What it reads, for the person reviewing the profile. */
    description: z.string().min(1),
    /** Compose service that holds the database. */
    service: name,
    sql: z.string().min(1),
  })
  .strict();

export const ProfileSchema = z
  .object({
    repo: name,
    /** Starts the app for verification from an empty data directory, migrations and seed included. */
    launch: z.object({ command: z.string().min(1), cwd: z.string().default('.') }).strict(),
    /** "Usable", not "a port answers": a check that only passes once init scripts and seed are done. */
    ready: z.object({ command: z.string().min(1), timeoutSeconds: z.number().int().positive().default(120) }).strict(),
    /** One read-only check that says whether an instance is worth driving. */
    doctor: z.string().min(1),
    teardown: z.string().min(1),
    /** Synthetic values only. */
    env: z.record(z.string()).default({}),
    seed: z.string().optional(),
    /** A synthetic test user. Never a real account. */
    auth: z.object({ description: z.string().min(1), tokenEnv: z.string().optional() }).strict().optional(),
    /** Whether two instances can run side by side. If not, the plane refuses to double-drive. */
    isolation: z.object({ parallelSafe: z.boolean(), notes: z.string().default('') }).strict(),
    /** Prints the app's routes, one per line (`GET /api/orders/{id}`, `/settings`), or a JSON list of strings. */
    routesCommand: z.string().optional(),
    probes: z.record(ProbeSchema).default({}),
    /** Errors the browser reports for this app that are expected (a 401 from the call that asks who is signed in, when nobody is). Shown as "expected, ignored"; anything else still flags. */
    knownBrowserNoise: z.array(NoiseRuleSchema).default([]),
  })
  .strict();
export type Profile = z.infer<typeof ProfileSchema>;

export const FeatureSchema = z
  .object({
    name: z.string().min(1),
    /** What the feature is, from the user's point of view. */
    summary: z.string().min(1),
    routes: z.array(z.string().min(1)).min(1),
    howToReach: z.string().min(1),
    /** Journeys under verification/journeys/<dir> that prove the feature. */
    journeys: z.array(z.string()).default([]),
    /** Probes (by name, from the profile) the proof depends on. */
    probes: z.array(z.string()).default([]),
    gotchas: z.array(z.string()).default([]),
  })
  .strict();
export type Feature = z.infer<typeof FeatureSchema>;

/**
 * Probe SQL must be one SELECT statement. This is a first screen, not the guarantee: the plane also runs probes
 * with a read-only database role and a read-only transaction.
 */
export function probeProblems(sql: string): string[] {
  const problems: string[] = [];
  const text = sql.trim().replace(/;\s*$/, '');
  if (/--|\/\*/.test(text)) problems.push('comments are not allowed');
  if (text.includes(';')) problems.push('only one statement is allowed');
  if (!/^(select|with)\b/i.test(text)) problems.push('a probe must start with SELECT (or WITH ... SELECT)');
  const write = text.match(/\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|merge|call|do|vacuum|attach|pragma|set|lock|into)\b/i);
  if (write) problems.push(`keyword not allowed in a probe: ${write[1]!.toLowerCase()}`);
  if (/\bpg_(read|write|ls|sleep|terminate|cancel)\w*|\blo_\w+|\bdblink\b|\bload_extension\b/i.test(text)) problems.push('server-side function not allowed in a probe');
  return problems;
}

import { z } from 'zod';
import { plain } from '../service/triggers.js';
import { scrub } from '../memory/scrub.js';
import { redactEmails } from '../util/pii.js';
import type { Flag } from './evidence.js';

/**
 * Mutation testing, as the plane uses it. A repo opts in by giving `commands.mutation`: a command that changes the code the
 * ticket touched in small ways (flips a comparison, drops a branch), runs the tests, and writes this file. The factory does not
 * know any mutation tool. The repo's wrapper does (Stryker, mutmut, anything), which keeps the choice and its flags in the
 * repo. The command gets `FACTORY_CHANGED_FILES` (one path per line, tests left out), `FACTORY_BASE_SHA` and
 * `FACTORY_MUTATION_OUT`, the file to write.
 *
 * The result is advisory. Surviving mutants flag the pull request for a person to look at; they never fail it, and nothing
 * here can raise a gate. A change whose tests would not notice it being broken is exactly what a person should read twice.
 */
export const MUTATION_OUT = '/tmp/factory-mutation.json';

export const MutationResultSchema = z
  .object({
    mutants: z.number().int().min(0),
    killed: z.number().int().min(0),
    survivors: z.array(z.object({ file: z.string().max(300), line: z.number().int().positive().optional(), description: z.string().max(300).optional() })).max(500).default([]),
  })
  .refine((r) => r.killed <= r.mutants, 'killed cannot be more than mutants');
export type MutationResult = z.infer<typeof MutationResultSchema>;

export interface MutationLimits {
  /** Fewer mutants than this on the changed lines is too few to judge, so nothing is flagged. */
  minMutants: number;
  /** Flag when the share of mutants the tests caught is below this. */
  minKilledRatio: number;
  timeoutMinutes: number;
}

export interface MutationRun {
  exitCode: number;
  timedOut: boolean;
  tail: string;
  /** The text of the file the command wrote, or null when it wrote none. */
  collected: string | null;
}

const clean = (s: string, max: number): string => redactEmails(scrub(plain(s, max)));

/** Turns what a mutation run left behind into at most one flag. Never throws. */
export function mutationFlags(repo: string, run: MutationRun, limits: MutationLimits): Flag[] {
  if (run.timedOut) return [{ kind: 'mutation-not-run', repo, detail: `the mutation command did not finish in ${limits.timeoutMinutes} minutes, so nobody knows whether the tests would notice this change being broken` }];
  if (run.exitCode !== 0) return [{ kind: 'mutation-not-run', repo, detail: `the mutation command failed (exit ${run.exitCode}): ${clean(run.tail, 200)}` }];
  let json: unknown;
  try {
    json = JSON.parse(run.collected ?? '');
  } catch {
    return [{ kind: 'mutation-not-run', repo, detail: 'the mutation command wrote no readable result file' }];
  }
  const parsed = MutationResultSchema.safeParse(json);
  if (!parsed.success) return [{ kind: 'mutation-not-run', repo, detail: `the mutation result does not match the expected shape: ${clean(parsed.error.issues[0]?.message ?? 'invalid', 160)}` }];
  const { mutants, killed, survivors } = parsed.data;
  if (mutants < limits.minMutants) return [];
  const ratio = killed / mutants;
  if (ratio >= limits.minKilledRatio) return [];
  const shown = survivors.slice(0, 8).map((s) => `${clean(s.file, 120)}${s.line ? `:${s.line}` : ''}${s.description ? ` (${clean(s.description, 100)})` : ''}`);
  const more = survivors.length > shown.length ? `, and ${survivors.length - shown.length} more` : '';
  return [
    {
      kind: 'mutation-survivors',
      repo,
      detail: `the tests caught ${killed} of ${mutants} small breakages of the changed code (${Math.round(ratio * 100)}%, below ${Math.round(limits.minKilledRatio * 100)}%). Not caught: ${shown.join('; ') || 'not listed'}${more}`,
    },
  ];
}

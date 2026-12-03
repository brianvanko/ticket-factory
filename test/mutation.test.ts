import { describe, expect, it } from 'vitest';
import { MUTATION_OUT, mutationFlags, MutationResultSchema, type MutationLimits, type MutationRun } from '../src/verify/mutation.js';
import { containsEmail } from '../src/util/pii.js';

const limits: MutationLimits = { minMutants: 5, minKilledRatio: 0.6, timeoutMinutes: 10 };
const ran = (collected: unknown, over: Partial<MutationRun> = {}): MutationRun => ({ exitCode: 0, timedOut: false, tail: '', collected: collected === null ? null : typeof collected === 'string' ? collected : JSON.stringify(collected), ...over });

describe('mutation flags', () => {
  it('says nothing when the tests caught enough of the breakages', () => {
    expect(mutationFlags('api', ran({ mutants: 10, killed: 6, survivors: [] }), limits)).toEqual([]);
    expect(mutationFlags('api', ran({ mutants: 10, killed: 10 }), limits)).toEqual([]);
  });

  it('flags survivors by file and line when too few were caught', () => {
    const [flag, ...rest] = mutationFlags('api', ran({ mutants: 10, killed: 3, survivors: [{ file: 'src/order.ts', line: 12, description: 'flip a comparison' }, { file: 'src/page.ts' }] }), limits);
    expect(rest).toEqual([]);
    expect(flag).toMatchObject({ kind: 'mutation-survivors', repo: 'api' });
    expect(flag!.detail).toContain('3 of 10');
    expect(flag!.detail).toContain('30%');
    expect(flag!.detail).toContain('src/order.ts:12 (flip a comparison)');
    expect(flag!.detail).toContain('src/page.ts');
  });

  it('does not judge a change with too few mutants, however many survived', () => {
    expect(mutationFlags('api', ran({ mutants: 4, killed: 0, survivors: [{ file: 'a.ts', line: 1 }] }), limits)).toEqual([]);
    expect(mutationFlags('api', ran({ mutants: 0, killed: 0 }), limits)).toEqual([]);
  });

  it('lists at most eight survivors and says how many more there are', () => {
    const survivors = Array.from({ length: 12 }, (_, i) => ({ file: `src/f${i}.ts`, line: i + 1 }));
    const [flag] = mutationFlags('api', ran({ mutants: 20, killed: 8, survivors }), limits);
    expect(flag!.detail).toContain('src/f7.ts:8');
    expect(flag!.detail).not.toContain('src/f8.ts');
    expect(flag!.detail).toContain('and 4 more');
  });

  it('says the check did not run, never that it failed, when the command timed out, failed or wrote nothing usable', () => {
    const timedOut = mutationFlags('api', ran(null, { timedOut: true, exitCode: 137 }), limits)[0]!;
    expect(timedOut).toMatchObject({ kind: 'mutation-not-run' });
    expect(timedOut.detail).toContain('10 minutes');
    expect(mutationFlags('api', ran(null, { exitCode: 3, tail: 'tool exploded' }), limits)[0]!.detail).toContain('exit 3): tool exploded');
    expect(mutationFlags('api', ran(null), limits)[0]).toMatchObject({ kind: 'mutation-not-run' });
    expect(mutationFlags('api', ran('not json'), limits)[0]!.detail).toContain('no readable result file');
    expect(mutationFlags('api', ran({ mutants: 3, killed: 5 }), limits)[0]!.detail).toContain('does not match the expected shape');
    expect(mutationFlags('api', ran({ nope: true }), limits)[0]).toMatchObject({ kind: 'mutation-not-run' });
  });

  it('never lets a tool\'s text carry an email address, a secret or a line break into a flag', () => {
    const addr = ['someone', 'example.invalid'].join('@');
    const secret = `sk-${'a1'.repeat(14)}`;
    const [flag] = mutationFlags('api', ran({ mutants: 10, killed: 1, survivors: [{ file: 'src/a.ts', line: 1, description: `see ${addr}\n## heading ${secret}` }] }), limits);
    expect(containsEmail(flag!.detail)).toBe(false);
    expect(flag!.detail).not.toContain(secret);
    expect(flag!.detail).not.toContain('\n');
    const [failed] = mutationFlags('api', ran(null, { exitCode: 1, tail: `${addr} ${secret}` }), limits);
    expect(containsEmail(failed!.detail)).toBe(false);
    expect(failed!.detail).not.toContain(secret);
  });

  it('writes its result under /tmp, where the plane collects it without clearing a committed file', () => {
    expect(MUTATION_OUT.startsWith('/tmp/')).toBe(true);
    expect(MutationResultSchema.safeParse({ mutants: 2, killed: 1 }).success).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { contractApplies, reachedLevel, type LevelStatus } from '../src/verify/ladder.js';
import type { Level } from '../src/plan/schema.js';

const at = (...s: LevelStatus[]) => s.map((status, i) => ({ level: (['L0', 'L1', 'L2', 'L3', 'L4'] as Level[])[i]!, status }));

describe('the level a change reached', () => {
  it('counts an unbroken chain of passed levels', () => {
    expect(reachedLevel(at('passed', 'passed', 'passed', 'passed', 'passed'))).toBe('L4');
    expect(reachedLevel(at('passed', 'passed', 'failed', 'passed', 'passed'))).toBe('L1');
  });

  it('skips a level that does not apply (no contract between the changed repos) instead of stopping there', () => {
    expect(reachedLevel(at('passed', 'passed', 'not_applicable', 'passed', 'passed'))).toBe('L4');
    expect(reachedLevel(at('passed', 'passed', 'not_applicable', 'passed', 'failed'))).toBe('L3');
  });

  it('still stops at a level that did not run: a missing check is a gap, not "does not apply"', () => {
    expect(reachedLevel(at('passed', 'not_run', 'not_applicable', 'passed', 'passed'))).toBe('L0');
    expect(reachedLevel(at('passed', 'passed', 'not_run', 'passed', 'passed'))).toBe('L1');
  });

  it('does not credit a level for being skipped', () => {
    expect(reachedLevel(at('passed', 'passed', 'not_applicable', 'not_run', 'not_run'))).toBe('L1');
    expect(reachedLevel(at('not_applicable', 'not_applicable', 'not_applicable', 'not_applicable', 'not_applicable'))).toBe('none');
  });
});

describe('whether L2 (contracts) applies to a change', () => {
  const repo = (name: string, o: { consumes?: string[]; provides?: boolean; consumesApi?: boolean } = {}) => ({
    name,
    consumes: o.consumes ?? [],
    contract: { provides: o.provides ? { spec: 'x' } : undefined, consumes: o.consumesApi ? { from: 'api' } : undefined },
  });

  it('does not apply to a lone repo with no API relationship (so L2 is skipped, not a gap)', () => {
    const lone = repo('my-app');
    expect(contractApplies([lone], [lone])).toBe(false);
  });

  it('applies when a changed repo provides a spec', () => {
    const api = repo('api', { provides: true });
    expect(contractApplies([api], [api])).toBe(true);
  });

  it('applies when a changed repo consumes another, or declares an API it calls', () => {
    const web = repo('web', { consumes: ['api'] });
    expect(contractApplies([web], [web, repo('api')])).toBe(true);
    expect(contractApplies([repo('web', { consumesApi: true })], [])).toBe(true);
  });

  it('applies when another repo in the map depends on the changed one, even with no contract configured', () => {
    const api = repo('api');
    const web = repo('web', { consumes: ['api'] });
    expect(contractApplies([api], [api, web])).toBe(true);
  });

  it('does not apply when the dependency is between repos the change does not touch', () => {
    const docs = repo('docs');
    expect(contractApplies([docs], [docs, repo('web', { consumes: ['api'] }), repo('api')])).toBe(false);
  });
});

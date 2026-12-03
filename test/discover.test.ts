import { describe, expect, it } from 'vitest';
import { FakeRunner } from '../src/agents/fake-runner.js';
import { discover } from '../src/discover.js';
import { makeWorld } from './helpers.js';

const run = (proposal: unknown) => {
  const w = makeWorld();
  return discover(w.ctx, new FakeRunner({ plan: {}, patches: {}, proposal }), 'api');
};

describe('discover', () => {
  it('rejects a proposal that writes files outside the allowed names', async () => {
    const r = await run({ files: { 'profile.yaml': 'repo: api', '../../escape.sh': 'x', '.github/workflows/ci.yml': 'x' } });
    expect(r.accepted).toBe(false);
    expect(r.problems.join('\n')).toContain('file not allowed in a proposal: ../../escape.sh');
    expect(r.problems.join('\n')).toContain('.github/workflows/ci.yml');
  });

  it('rejects output that is not a proposal', async () => {
    const r = await run('not a proposal');
    expect(r.accepted).toBe(false);
    expect(r.problems[0]).toContain('no usable proposal');
  });

  it('rejects a profile that does not load, before running anything', async () => {
    const r = await run({ files: { 'profile.yaml': 'repo: api\n' } });
    expect(r.accepted).toBe(false);
    expect(r.problems.length).toBeGreaterThan(0);
  });
});

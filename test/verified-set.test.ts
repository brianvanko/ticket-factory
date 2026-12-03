import { describe, expect, it } from 'vitest';
import { verifiedSetProblems } from '../src/prset/verified-set.js';

describe('a PR set is mergeable only as the combination that was verified', () => {
  const verified = { round: 1, gate: 'pass', heads: { api: 'a'.repeat(40), web: 'b'.repeat(40) } };

  it('accepts exactly the verified repos', () => {
    expect(verifiedSetProblems(verified, [{ repo: 'web' }, { repo: 'api' }])).toEqual([]);
  });

  it('refuses when there is no verification record, or it failed', () => {
    expect(verifiedSetProblems(undefined, [{ repo: 'api' }])[0]).toMatch(/no verification record/);
    expect(verifiedSetProblems({ ...verified, gate: 'fail' }, [{ repo: 'api' }, { repo: 'web' }])).toEqual(['the recorded verification failed']);
  });

  it('refuses a set that is missing a verified repo or has an extra PR', () => {
    expect(verifiedSetProblems(verified, [{ repo: 'api' }])).toEqual(['the verified set included web, which has no PR']);
    expect(verifiedSetProblems(verified, [{ repo: 'api' }, { repo: 'web' }, { repo: 'docs' }])).toEqual(['docs has a PR that was not part of the verified set']);
  });
});

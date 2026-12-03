import { describe, expect, it } from 'vitest';
import type { RepoScan } from '../src/security/bump.js';
import type { Advisory } from '../src/security/scan.js';
import { decideGate } from '../src/verify/evidence.js';

const adv = (id: string, pkg: string, aliases: string[] = []): Advisory => ({ id, package: pkg, severity: 'high', title: 't', ...(aliases.length ? { aliases } : {}) });
const scan = (repo: string, before: Advisory[], after: Advisory[]): RepoScan => ({
  repo,
  before,
  after,
  diff: {
    fixed: before.filter((b) => !after.some((a) => a.id === b.id)),
    introduced: after.filter((a) => !before.some((b) => b.id === a.id)),
    remaining: after.filter((a) => before.some((b) => b.id === a.id)),
  },
});

const gate = (advisories: string[], repos: RepoScan[]) =>
  decideGate({
    plan: { kind: 'chore', targetLevel: 'L0', doneMeans: 'x', repro: undefined },
    levels: [{ level: 'L0', status: 'passed', checks: [{ id: 'L0:api:static', repo: 'api', command: 'x', exitCode: 0, passed: true, durationMs: 1 }] }],
    repro: { grade: 'R0', detail: '', failedOnBase: null, passedOnCandidate: null },
    sealed: { status: 'did_not_run', total: 0, passed: 0, failedCases: [], notApplicable: true },
    flags: [],
    bump: { advisories },
    security: { repos },
  });

describe('the bump gate names advisories by any of their ids', () => {
  it('counts an advisory as fixed when the ticket names its alias and the scanner reports another id', () => {
    const g = gate(['GHSA-aaaa-bbbb-cccc'], [scan('api', [adv('CVE-2026-0001', 'left-pad', ['GHSA-aaaa-bbbb-cccc'])], [])]);
    expect(g.gate).toBe('pass');
    expect(g.reasons).toEqual([]);
  });

  it('still fails a bump that does not fix a named advisory', () => {
    const g = gate(['GHSA-aaaa-bbbb-cccc'], [scan('api', [adv('CVE-2026-0001', 'left-pad', ['GHSA-aaaa-bbbb-cccc'])], [adv('CVE-2026-0001', 'left-pad', ['GHSA-aaaa-bbbb-cccc'])])]);
    expect(g.gate).toBe('fail');
    expect(g.reasons.join(' ')).toContain('does not fix GHSA-aaaa-bbbb-cccc');
  });
});

describe('a bump in a repo that never had the advisory', () => {
  const api = scan('api', [adv('GHSA-aaaa-bbbb-cccc', 'left-pad')], []);
  const web = scan('web', [], []);

  it('only asks each repo to fix what it had', () => {
    const g = gate(['GHSA-aaaa-bbbb-cccc'], [api, web]);
    expect(g.gate).toBe('pass');
    expect(g.reasons.join(' ')).not.toContain('web: the bump does not fix');
  });

  it('fails when a repo that had it did not fix it, and names that repo', () => {
    const stuck = scan('web', [adv('GHSA-aaaa-bbbb-cccc', 'left-pad')], [adv('GHSA-aaaa-bbbb-cccc', 'left-pad')]);
    const g = gate(['GHSA-aaaa-bbbb-cccc'], [api, stuck]);
    expect(g.gate).toBe('fail');
    expect(g.reasons.join(' ')).toContain('web: the bump does not fix GHSA-aaaa-bbbb-cccc');
  });

  it('fails when no scanned repo had a named advisory at all', () => {
    const g = gate(['GHSA-zzzz-zzzz-zzzz'], [api, web]);
    expect(g.gate).toBe('fail');
    expect(g.reasons.join(' ')).toContain('GHSA-zzzz-zzzz-zzzz');
  });

  it('keeps the single-repo wording: a repo asked to fix what it never had still fails', () => {
    const g = gate(['GHSA-zzzz-zzzz-zzzz'], [web]);
    expect(g.gate).toBe('fail');
    expect(g.reasons.join(' ')).toContain('web: the bump does not fix GHSA-zzzz-zzzz-zzzz');
  });
});

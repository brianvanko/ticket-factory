import { describe, expect, it } from 'vitest';
import { GitHubCodeHost } from '../src/prset/github.js';
import { plainFlag } from '../src/prset/plain.js';
import type { Flag } from '../src/verify/evidence.js';
import { containsEmail } from '../src/util/pii.js';

const MAIL = ['sam', 'lee'].join('.') + '@' + ['example', 'test'].join('.'); // built in pieces so this file holds no address

describe('a commit status never carries an email address', () => {
  it('redacts the description that GitHub shows next to the commit', async () => {
    const sent: { description: string }[] = [];
    const fetchFake = (async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') sent.push(JSON.parse(String(init.body)));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const host = new GitHubCodeHost({ token: 't', repos: { app: 'o/app' }, fetch: fetchFake, retryDelayMs: 0 });
    await host.recordCheck('app', 'abc', 'factory', 'flagged', `Needs a human look (1): saw in the browser: user ${MAIL} not found`);
    await host.recordCheck('app', 'abc', 'factory', 'fail', `the check for ${MAIL} failed`);
    expect(sent).toHaveLength(2);
    for (const s of sent) expect(containsEmail(s.description)).toBe(false);
    expect(sent[0]!.description).toContain('[email removed]');
  });

  it('redacts the kinds of flag that were printed without the plain-text pass', () => {
    const kinds = ['infrastructure-fault', 'test-not-collected', 'design-reference-unreadable', 'browser-errors-seen'] as const;
    for (const kind of kinds) {
      const flag = { kind, repo: 'app', detail: `saw in the browser: ${MAIL} could not sign in` } as unknown as Flag;
      expect(containsEmail(plainFlag(flag)), kind).toBe(false);
    }
  });
});

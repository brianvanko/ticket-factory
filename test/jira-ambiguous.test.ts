import { describe, expect, it } from 'vitest';
import { createStepIssue, stepMarker } from '../src/campaign/jira-steps.js';
import { JiraTracker } from '../src/intake/jira.js';
import { createIssue } from '../src/intake/jira-create.js';
import { UnknownOutcomeError, JsonApi } from '../src/util/http.js';
import { containsEmail } from '../src/util/pii.js';
import { GitHubCodeHost } from '../src/prset/github.js';

const MAIL = ['kim', 'park'].join('.') + '@' + ['example', 'test'].join('.'); // built in pieces so this file holds no address
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

/** A scripted server. `route` gets each call and answers; every call is recorded. */
function server(route: (method: string, url: string, body: string) => Response | Error) {
  const calls: { method: string; url: string; body: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? String(init.body) : '';
    calls.push({ method, url: String(url), body });
    const out = route(method, String(url), body);
    if (out instanceof Error) throw out;
    return out;
  }) as unknown as typeof fetch;
  return { calls, fetchImpl, api: new JsonApi('Jira', 'https://x.atlassian.net', {}, fetchImpl, 0, async () => undefined) };
}
const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST').length;

describe('creating a Jira issue', () => {
  it('redacts email addresses in the summary and description (campaign step text is agent-made)', async () => {
    const s = server((method) => (method === 'POST' ? json(201, { key: 'FAC-5' }) : json(200, {})));
    await createIssue(s.api, 'FAC', { title: `Fix ${MAIL}`, description: `Contact ${MAIL}\n\nmore` });
    expect(containsEmail(s.calls[0]!.body)).toBe(false);
    expect(s.calls[0]!.body).toContain('[email removed]');
  });

  it('does not post twice when the first answer never arrives', async () => {
    const s = server(() => timeout());
    await expect(createIssue(s.api, 'FAC', { title: 't', description: 'd' })).rejects.toBeInstanceOf(UnknownOutcomeError);
    expect(posts(s.calls)).toBe(1);
  });
});

describe('creating a campaign step issue', () => {
  const ticket = { id: 'T-1', title: 'Step 1', description: 'do it', kind: 'chore' as const, labels: [] };
  const marker = stepMarker('MIG-1', 1, 1);

  it('adopts the issue the server made when the answer was lost', async () => {
    let made = false;
    const s = server((method, url) => {
      if (method === 'POST') {
        made = true;
        return timeout();
      }
      return url.includes('search/jql') ? json(200, { issues: made ? [{ key: 'FAC-9' }] : [] }) : json(200, {});
    });
    const out = await createStepIssue(s.api, 'FAC', ticket, 'MIG-1', 1, 1, []);
    expect(out).toEqual({ key: 'FAC-9', reused: true });
    expect(posts(s.calls)).toBe(1);
  });

  it('stops with the marker in the message when it cannot tell, and never posts a second time', async () => {
    const s = server((method) => (method === 'POST' ? json(502, {}) : json(200, { issues: [] })));
    await expect(createStepIssue(s.api, 'FAC', ticket, 'MIG-1', 1, 1, [])).rejects.toThrow(new RegExp(marker));
    expect(posts(s.calls)).toBe(1);
  });
});

describe('posting a Jira comment', () => {
  const tracker = (route: (method: string, url: string, body: string) => Response | Error) => {
    const s = server(route);
    return { s, jira: new JiraTracker({ baseUrl: 'https://x.atlassian.net', email: 'bot', token: 't', fetch: s.fetchImpl, retryDelayMs: 0 }) };
  };

  it('does not post twice when the server wrote the comment but the answer was lost', async () => {
    const written: unknown[] = [];
    const { s, jira } = tracker((method, url, body) => {
      if (url.includes('/myself')) return json(200, { accountId: 'bot' });
      if (method === 'POST') {
        written.push({ author: { accountId: 'bot' }, id: '1', body: JSON.parse(body).body });
        return json(502, {});
      }
      return json(200, { comments: written, total: written.length });
    });
    await jira.comment('FAC-1', 'note-1', 'hello');
    expect(posts(s.calls)).toBe(1);
  });

  it('stops with the marker in the message when the comment is not there afterwards', async () => {
    const { s, jira } = tracker((method, url) => {
      if (url.includes('/myself')) return json(200, { accountId: 'bot' });
      if (method === 'POST') return timeout();
      return json(200, { comments: [], total: 0 });
    });
    await expect(jira.comment('FAC-1', 'note-2', 'hello')).rejects.toThrow(/note-2/);
    expect(posts(s.calls)).toBe(1);
  });
});

describe('opening a pull request that already exists', () => {
  it('adopts the existing pull request when GitHub says it already exists', async () => {
    const pull = { number: 7, head: { ref: 'factory/X-1', sha: 'abc' }, base: { ref: 'main' }, title: 't', body: 'b', draft: true, state: 'open', merged: false, html_url: 'u' };
    let listed = 0;
    const s = server((method, url) => {
      if (method === 'POST') return json(422, { message: 'Validation Failed', errors: [{ message: 'A pull request already exists for o:factory/X-1.' }] });
      if (url.includes('/pulls?')) return json(200, listed++ === 0 ? [] : [pull]);
      return json(200, {});
    });
    const host = new GitHubCodeHost({ token: 't', repos: { app: 'o/app' }, fetch: s.fetchImpl, retryDelayMs: 0 });
    const pr = await host.openPr({ repo: 'app', branch: 'factory/X-1', base: 'main', title: 't', body: 'b', headSha: 'abc' });
    expect(pr.number).toBe(7);
    expect(posts(s.calls)).toBe(1);
  });
});

import { describe, expect, it } from 'vitest';
import { GitHubCodeHost } from '../src/prset/github.js';
import { JiraTracker } from '../src/intake/jira.js';
import { containsEmail, redactEmails } from '../src/util/pii.js';

const MAIL = ['jane', 'doe'].join('.') + '@' + ['example', 'com'].join('.'); // built in pieces so this file holds no address

describe('email addresses never leave the factory', () => {
  it('replaces every address, wherever it sits, and leaves code that only looks like one', () => {
    const text = `Contact ${MAIL}, or (${MAIL}); cc "a+b@sub.mail.example.org".\n@router.get("/x") and @pytest.fixture and x @ y`;
    const out = redactEmails(text);
    expect(containsEmail(out)).toBe(false);
    expect(out).toContain('Contact [email removed], or ([email removed]); cc "[email removed]".');
    expect(out).toContain('@router.get("/x") and @pytest.fixture and x @ y');
  });

  it('is idempotent and leaves text without an address as it was', () => {
    expect(redactEmails('nothing here')).toBe('nothing here');
    expect(redactEmails(redactEmails(MAIL))).toBe('[email removed]');
  });

  it('is applied to the title and body of a PR sent to GitHub, on open and on update', async () => {
    const sent: { method: string; body: Record<string, string> }[] = [];
    const fetchFake = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') sent.push({ method, body: JSON.parse(String(init!.body)) });
      const pull = { number: 7, head: { ref: 'factory/X-1', sha: 'abc' }, base: { ref: 'factory-base' }, title: 't', body: 'b', draft: true, state: 'open', merged: false, html_url: 'u' };
      return new Response(JSON.stringify(String(url).includes('state=open') ? [] : pull), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const host = new GitHubCodeHost({ token: 't', repos: { app: 'o/app' }, fetch: fetchFake, retryDelayMs: 0 });
    await host.openPr({ repo: 'app', branch: 'factory/X-1', base: 'factory-base', title: `Fix for ${MAIL}`, body: `Reproduced with ${MAIL}`, headSha: 'abc' });
    await host.updatePr('app', 7, { title: `Again ${MAIL}`, body: `Still ${MAIL}` });
    expect(sent.map((s) => s.method)).toEqual(['POST', 'PATCH']);
    for (const s of sent) for (const v of Object.values(s.body)) expect(containsEmail(String(v))).toBe(false);
    expect(sent[0]!.body.title).toBe('Fix for [email removed]');
    expect(sent[1]!.body.body).toBe('Still [email removed]');
  });

  it('is applied to a comment posted to Jira', async () => {
    let posted = '';
    const fetchFake = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'POST') posted = String(init!.body);
      const u = String(url);
      const body = u.includes('/myself') ? { accountId: 'bot' } : u.includes('/comment') && method === 'GET' ? { comments: [], total: 0 } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const jira = new JiraTracker({ baseUrl: 'https://x.atlassian.net', email: 'bot-user', token: 't', fetch: fetchFake, retryDelayMs: 0 });
    await jira.comment('FAC-1', 'marker-1', `Failed for ${MAIL}`);
    expect(posted).toContain('[email removed]');
    expect(containsEmail(posted)).toBe(false);
  });
});

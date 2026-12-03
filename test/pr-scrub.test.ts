import { describe, expect, it } from 'vitest';
import { GitHubCodeHost } from '../src/prset/github.js';

// Fake credentials of the shapes the scrubber knows. They are not real and are built from pieces.
const TOKEN = ['gh', 'p_'].join('') + 'abcdefghijklmnopqrstuvwx123456';
const PASSWORD_LINE = 'DB_' + 'password' + '=hunter2hunter2';

describe('a pull request and its status never carry a credential-shaped string', () => {
  const sent: { method: string; body: Record<string, string> }[] = [];
  const host = () => {
    sent.length = 0;
    const fetchFake = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') sent.push({ method, body: JSON.parse(String(init!.body)) });
      const pull = { number: 7, head: { ref: 'factory/X-1', sha: 'abc' }, base: { ref: 'main' }, title: 't', body: 'b', draft: true, state: 'open', merged: false, html_url: 'u' };
      return new Response(JSON.stringify(String(url).includes('state=open') ? [] : String(url).includes('/statuses/') ? {} : pull), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    return new GitHubCodeHost({ token: 't', repos: { app: 'o/app' }, fetch: fetchFake, retryDelayMs: 0 });
  };

  it('scrubs the title and body when the PR is opened and when it is updated', async () => {
    const h = host();
    await h.openPr({ repo: 'app', branch: 'factory/X-1', base: 'main', title: `Fix with ${TOKEN}`, body: `The agent echoed ${TOKEN} and ${PASSWORD_LINE}`, headSha: 'abc' });
    await h.updatePr('app', 7, { title: `Again ${TOKEN}`, body: `Still ${PASSWORD_LINE}` });
    expect(sent.map((s) => s.method)).toEqual(['POST', 'PATCH']);
    for (const s of sent) for (const v of Object.values(s.body)) {
      expect(String(v)).not.toContain(TOKEN);
      expect(String(v)).not.toContain('hunter2hunter2');
    }
    expect(sent[0]!.body.body).toContain('[redacted:github-token]');
  });

  it('scrubs the commit status description', async () => {
    const h = host();
    await h.recordCheck('app', 'abc', 'factory', 'flagged', `saw ${TOKEN} in a console error`);
    expect(JSON.stringify(sent[0]!.body)).not.toContain(TOKEN);
  });

  it('leaves ordinary text, links and tables alone', async () => {
    const h = host();
    const body = '| R-1 | a thing | shown |\n\nSee [the evidence](https://github.com/o/app/blob/abc/factory-evidence/X-1/index.md).';
    await h.openPr({ repo: 'app', branch: 'factory/X-1', base: 'main', title: 'Plain title', body, headSha: 'abc' });
    expect(sent[0]!.body.body).toBe(body);
    expect(sent[0]!.body.title).toBe('Plain title');
  });
});

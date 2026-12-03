import { describe, expect, it } from 'vitest';
import { createIssue, issueTypeFor, toAdf } from '../src/intake/jira-create.js';

describe('writing a ticket into Jira', () => {
  it('turns blank-line blocks into paragraphs and keeps line breaks', () => {
    const doc = toAdf('one\ntwo\n\nthree') as { content: { content: { type: string; text?: string }[] }[] };
    expect(doc.content).toHaveLength(2);
    expect(doc.content[0]!.content.map((c) => c.type)).toEqual(['text', 'hardBreak', 'text']);
  });

  it('posts one issue with the labels it was given and nothing extra', async () => {
    type Body = { fields: { labels: string[]; issuetype: { name: string } } };
    const calls: { method: string; path: string; body: Body }[] = [];
    const api = { request: async (method: string, path: string, body?: unknown) => { calls.push({ method, path, body: body as Body }); return { key: 'FAC-9' } as never; } };
    const key = await createIssue(api, 'FAC', { title: 'T', description: 'D', kind: 'chore', labels: ['playbook:migration', 'a b'] });
    expect(key).toBe('FAC-9');
    expect(calls[0]!.path).toBe('/rest/api/3/issue');
    expect(calls[0]!.body.fields.labels).toEqual(['playbook:migration', 'a-b']);
    expect(calls[0]!.body.fields.labels).not.toContain('factory');
    expect(calls[0]!.body.fields.issuetype.name).toBe('Task');
  });

  it('maps a bug to a Bug, refuses a bad project key and a response without a key', async () => {
    expect(issueTypeFor('bug')).toBe('Bug');
    await expect(createIssue({ request: async () => ({}) as never }, 'bad key', { title: 't', description: 'd' })).rejects.toThrow(/not a Jira project key/);
    await expect(createIssue({ request: async () => ({}) as never }, 'FAC', { title: 't', description: 'd' })).rejects.toThrow(/did not return/);
  });
});

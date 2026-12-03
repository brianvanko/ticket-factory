import { describe, expect, it } from 'vitest';
import { JiraTracker } from '../src/intake/jira.js';

const OWNER = 'owner-1';
const OTHER = 'other-2';
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** A Jira whose change history carries the given entries, in the order given (Jira does not promise an order). */
function jira(history: { created: string; author: string; from: string; to: string }[]) {
  const fetchFake = (async (url: string) => {
    const u = String(url);
    if (u.includes('/changelog')) {
      return json({
        isLast: true,
        values: history.map((h) => ({ created: h.created, author: { accountId: h.author }, items: [{ field: 'labels', fromString: h.from, toString: h.to }] })),
      });
    }
    if (u.includes('fields=labels,creator,created')) return json({ fields: { labels: ['security-bump'], creator: { accountId: OTHER }, created: '2026-03-01T00:00:00.000+0000' } });
    return json({ key: 'FAC-1', fields: { summary: 'Bump', description: null, issuetype: { name: 'Task' }, labels: ['security-bump'] } });
  }) as unknown as typeof fetch;
  return new JiraTracker({ baseUrl: 'https://x.atlassian.net', email: 'bot', token: 't', owners: [OWNER], fetch: fetchFake, retryDelayMs: 0 });
}

describe('who added a label last is decided by the time of the change, not by how its timestamp is written', () => {
  // Three changes across the hour clocks go forward in. In real time they happen in this order:
  //   01:10 UTC  an owner adds the label      (written 03:10 +0200)
  //   01:20 UTC  someone else removes it      (written 02:20 +0100)
  //   01:30 UTC  someone else adds it again   (written 02:30 +0100)
  // Sorted as plain text the owner's change lands last and the label would be honoured; sorted by time it was last added by someone else.
  const history = [
    { created: '2026-03-29T03:10:00.000+0200', author: OWNER, from: '', to: 'security-bump' },
    { created: '2026-03-29T02:20:00.000+0100', author: OTHER, from: 'security-bump', to: '' },
    { created: '2026-03-29T02:30:00.000+0100', author: OTHER, from: '', to: 'security-bump' },
  ];

  it('does not honour a control label that someone else added last', async () => {
    const ticket = await jira(history).get('FAC-1');
    expect(ticket.labels).not.toContain('security-bump');
  });

  it('still honours it when the owner really did add it last, whatever order Jira lists the history in', async () => {
    const ownerLast = [
      { created: '2026-03-29T02:30:00.000+0100', author: OTHER, from: '', to: 'security-bump' },
      { created: '2026-03-29T02:20:00.000+0100', author: OTHER, from: 'security-bump', to: '' },
      { created: '2026-03-29T03:40:00.000+0200', author: OWNER, from: '', to: 'security-bump' }, // 01:40 UTC, the latest
    ];
    const ticket = await jira(ownerLast).get('FAC-1');
    expect(ticket.labels).toContain('security-bump');
  });

  it('puts an unreadable timestamp last and keeps the rest in order', async () => {
    const odd = [
      { created: 'not a date', author: OTHER, from: '', to: 'security-bump' },
      { created: '2026-03-29T03:10:00.000+0200', author: OWNER, from: '', to: 'security-bump' },
    ];
    // An entry with no usable time cannot be placed, so it is treated as the latest and the label is not honoured.
    const ticket = await jira(odd).get('FAC-1');
    expect(ticket.labels).not.toContain('security-bump');
  });
});

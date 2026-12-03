import type { JsonApi } from '../util/http.js';
import { redactEmails } from '../util/pii.js';

/**
 * Writing a ticket into Jira from a local ticket file, so a person (or a script) does not retype it. It creates one issue and returns
 * its key. It never adds the label the service polls for unless the file lists it: starting work is a separate, owner-only step.
 */
export interface NewTicket {
  title: string;
  description: string;
  kind?: string;
  labels?: string[];
}

/** Jira's rich-text format: one paragraph per blank-line-separated block, line breaks kept inside a paragraph. */
export function toAdf(text: string): unknown {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  return {
    type: 'doc',
    version: 1,
    content: (blocks.length ? blocks : ['']).map((b) => ({
      type: 'paragraph',
      content: b.split('\n').flatMap((line, i, all) => [
        ...(line ? [{ type: 'text', text: line }] : []),
        ...(i < all.length - 1 ? [{ type: 'hardBreak' }] : []),
      ]),
    })),
  };
}

/** The issue types `kindOf` in jira.ts reads back as bug, feature and chore, so a ticket's kind survives the round trip. */
export const issueTypeFor = (kind?: string): string => (kind === 'bug' ? 'Bug' : kind === 'feature' ? 'Story' : 'Task');

/** A ticket file must have a title and a description. Says which one is missing, so a typo is not a TypeError. */
export function validateTicket(t: Partial<NewTicket>): NewTicket {
  if (typeof t.title !== 'string' || !t.title.trim()) throw new Error('the ticket file needs a "title" (a short line of text)');
  if (typeof t.description !== 'string' || !t.description.trim()) throw new Error('the ticket file needs a "description" (what should change and how to tell it is done)');
  return t as NewTicket;
}

export async function createIssue(api: Pick<JsonApi, 'request'>, project: string, t: NewTicket): Promise<string> {
  if (!/^[A-Z][A-Z0-9_]+$/.test(project)) throw new Error(`"${project}" is not a Jira project key`);
  // Creating is not repeated after a timeout or a server error (that would risk two issues): the caller looks for the issue by its
  // marker label and decides. The text is redacted here because a campaign step's text is written by an agent.
  const res = await api.request<{ key: string }>(
    'POST',
    '/rest/api/3/issue',
    {
      fields: {
        project: { key: project },
        summary: redactEmails(t.title).slice(0, 250),
        description: toAdf(redactEmails(t.description)),
        issuetype: { name: issueTypeFor(t.kind) },
        labels: (t.labels ?? []).map((l) => l.replace(/\s+/g, '-')),
      },
    },
    { retry: 'safe-only' },
  );
  if (!res?.key) throw new Error('Jira did not return an issue key');
  return res.key;
}

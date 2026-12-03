import { createHash } from 'node:crypto';
import { JsonApi, UnknownOutcomeError, type Fetch } from '../util/http.js';
import { redactEmails } from '../util/pii.js';
import { TicketSchema, type Ticket, type TicketAttachment, type TicketSnapshot, type Tracker, type TrackerAnswer } from './tracker.js';

export interface JiraOptions {
  /** For example `https://your-site.atlassian.net`. */
  baseUrl: string;
  /** Account email and API token of the factory's Jira user. Needs browse and comment permission, nothing more. */
  email: string;
  token: string;
  /**
   * Jira account ids that may authorize work: a label from one of them starts a ticket, a comment from one of them answers a
   * question. Anyone else with edit or comment rights on the project is ignored. Without this list the label trigger and
   * ask-and-wait refuse to run, so a stray label or comment can never start work or steer it.
   */
  owners?: string[];
  fetch?: Fetch;
  retryDelayMs?: number;
}

/** A node of Atlassian Document Format, the rich-text JSON Jira Cloud uses. */
interface Adf {
  type?: string;
  text?: string;
  content?: Adf[];
  marks?: { type?: string; attrs?: Record<string, unknown> }[];
  attrs?: Record<string, unknown>;
}

const BLOCKS = new Set(['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote', 'rule', 'tableRow']);

/** The URL of a smart link (inlineCard, blockCard, embedCard), or '' for any other node. */
const cardUrl = (n: Adf): string => ((n.type === 'inlineCard' || n.type === 'blockCard' || n.type === 'embedCard') && typeof n.attrs?.url === 'string' ? n.attrs.url : '');

/** The href of a link mark on a text node, or ''. */
const linkHref = (n: Adf): string => {
  const m = (n.marks ?? []).find((x) => x.type === 'link');
  return typeof m?.attrs?.href === 'string' ? m.attrs.href : '';
};

/**
 * Flattens Atlassian Document Format to plain text, one line per block. A link keeps its address: a text node with a link mark
 * reads `text (https://...)` when the visible text is not the address itself, and a smart link (inlineCard, blockCard,
 * embedCard) reads as its URL, because a design or a spec is often pasted as one and a text-only walk would drop it.
 */
export function adfToText(node: Adf | string | null | undefined): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const walk = (n: Adf): string => {
    if (n.type === 'text') {
      const text = n.text ?? '';
      const href = linkHref(n);
      return href && href !== text.trim() ? `${text} (${href})` : text;
    }
    if (n.type === 'hardBreak') return '\n';
    const card = cardUrl(n);
    if (card) return n.type === 'inlineCard' ? card : `${card}\n`;
    const inner = (n.content ?? []).map(walk).join('');
    return n.type && BLOCKS.has(n.type) ? `${inner}\n` : inner;
  };
  return walk(node).replace(/\n{3,}/g, '\n\n').trim();
}

/** Every address in a document: link marks and smart links, in order, without repeats. Strings from outside: the caller checks them. */
export function adfLinks(node: Adf | string | null | undefined): string[] {
  if (!node || typeof node === 'string') return [];
  const out = new Set<string>();
  const walk = (n: Adf): void => {
    const href = linkHref(n);
    if (href) out.add(href);
    const card = cardUrl(n);
    if (card) out.add(card);
    for (const c of n.content ?? []) walk(c);
  };
  walk(node);
  return [...out].slice(0, 50);
}

/** Plain text to Atlassian Document Format: one paragraph per line. */
export function textToAdf(text: string): Adf & { version: number } {
  return {
    type: 'doc',
    version: 1,
    content: text.split('\n').map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })),
  };
}

const kindOf = (issueType: string): Ticket['kind'] => (/bug|defect|incident/i.test(issueType) ? 'bug' : /story|feature|improvement|epic/i.test(issueType) ? 'feature' : 'chore');

const markerLine = (marker: string): string => `[factory:${marker}]`;

/**
 * Jira Cloud as the tracker (REST API v3). Written against the documented API
 * and covered by unit tests with a fake HTTP layer; it has not been run
 * against a real Jira site.
 *
 * Intake is by ticket key. To trigger on a `factory` label, call
 * `factory run <KEY>` from a webhook or a scheduled JQL poll.
 */
export class JiraTracker implements Tracker {
  private readonly api: JsonApi;
  private readonly origin: string;
  private readonly owners: Set<string>;
  private bot: Promise<string> | undefined;
  /** Set by `listByLabel`: issues it could not judge, with the reason. */
  problems: string[] = [];

  constructor(opts: JiraOptions) {
    this.origin = new URL(opts.baseUrl).origin;
    this.owners = new Set(opts.owners ?? []);
    this.api = new JsonApi(
      'Jira',
      opts.baseUrl.replace(/\/$/, ''),
      { authorization: `Basic ${Buffer.from(`${opts.email}:${opts.token}`).toString('base64')}` },
      opts.fetch,
      opts.retryDelayMs,
    );
  }

  async get(id: string): Promise<Ticket> {
    const issue = await this.api.find<{ key: string; fields: { summary?: string; description?: Adf | string | null; issuetype?: { name?: string }; labels?: string[] } }>(
      `/rest/api/3/issue/${encodeURIComponent(id)}?fields=summary,description,issuetype,labels`,
    );
    if (!issue) throw new Error(`Jira issue not found: ${id}`);
    if (issue.key !== id) throw new Error(`Jira returned ${issue.key} for ${id}; the issue was probably moved`);
    const title = issue.fields.summary?.trim() ?? '';
    return TicketSchema.parse({
      id,
      title,
      // A ticket with no description still has its title to go on.
      description: adfToText(issue.fields.description) || title,
      kind: kindOf(issue.fields.issuetype?.name ?? ''),
      labels: await this.honouredLabels(id, issue.fields.labels ?? []),
    });
  }

  /**
   * The labels the factory acts on. A control label (it changes what a patch may touch or which playbook runs) counts only if
   * an owner added it and it is still there: anyone who can edit the issue can type one, so a label alone proves nothing.
   * Unreadable history drops the label rather than keeping it.
   */
  private async honouredLabels(id: string, labels: string[]): Promise<string[]> {
    const control = labels.filter(isControlLabel);
    if (control.length === 0) return labels;
    let honoured = new Set<string>();
    if (this.owners.size > 0) {
      try {
        const states = await this.labelStates(id, control);
        honoured = new Set(control.filter((l) => states.get(l)?.state === 'owner'));
      } catch {
        // history not readable in full: honour none
      }
    }
    return labels.filter((l) => !isControlLabel(l) || honoured.has(l));
  }

  /** The ticket as an owner approved it: the pinned form `snapshot` returns at queue time and the worker compares at intake. */
  async snapshot(id: string, label?: string): Promise<TicketSnapshot> {
    const { snapshot } = await this.readPinned(id);
    let approvedAt: string | undefined;
    if (label) approvedAt = (await this.labelStates(id, [label])).get(label)?.at;
    return { ...snapshot, ...(approvedAt ? { approvedAt } : {}) };
  }

  async readPinned(id: string): Promise<{ ticket: Ticket; snapshot: TicketSnapshot }> {
    const ticket = await this.get(id);
    const attachmentIds = (await this.attachments(id)).map((a) => a.id).sort();
    const control = ticket.labels.filter(isControlLabel).sort();
    const hash = createHash('sha256').update(JSON.stringify([ticket.title, ticket.description, ticket.kind, control])).digest('hex');
    return { ticket, snapshot: { hash, attachmentIds } };
  }

  /** Attachments on the issue, as Jira lists them. Only files served from this Jira site are returned. */
  async attachments(id: string): Promise<TicketAttachment[]> {
    const issue = await this.api.find<{ fields: { attachment?: { id?: string; filename?: string; mimeType?: string; size?: number; content?: string }[] } }>(
      `/rest/api/3/issue/${encodeURIComponent(id)}?fields=attachment`,
    );
    const out: TicketAttachment[] = [];
    for (const a of issue?.fields.attachment ?? []) {
      if (!a.id || !a.filename || !a.content) continue;
      let sameSite = false;
      try {
        sameSite = new URL(a.content).origin === this.origin;
      } catch {
        // not a URL
      }
      if (sameSite) out.push({ id: String(a.id), filename: a.filename, mimeType: a.mimeType ?? '', size: a.size ?? 0, url: a.content });
    }
    return out;
  }

  async download(attachment: TicketAttachment, maxBytes: number): Promise<Buffer> {
    return this.api.bytes(attachment.url, maxBytes);
  }

  /** The factory's own Jira account id, looked up once. Its comments are the only ones that count as the factory's markers. */
  private async botId(): Promise<string> {
    this.bot ??= this.api.request<{ accountId?: string }>('GET', '/rest/api/3/myself').then((me) => {
      if (!me.accountId) throw new Error('Jira did not say which account the factory is');
      return me.accountId;
    });
    try {
      return await this.bot;
    } catch (err) {
      this.bot = undefined; // look again next time
      throw err;
    }
  }

  /**
   * Every address a person put on the story that could be a design: the description and the owners' comments (links, smart
   * links and bare URLs), and the issue's remote links ("Web links", and what the Figma for Jira integration adds). Nothing is
   * judged here: the caller keeps only the addresses it accepts (design/figma.ts). A remote link's title is never read, and a
   * comment from anyone who is not an owner is ignored, as everywhere else.
   */
  async designLinks(id: string): Promise<string[]> {
    const out = new Set<string>();
    const bare = (text: string): string[] => text.match(/https?:\/\/[^\s)>\]"']+/g) ?? [];
    const issue = await this.api.find<{ fields: { description?: Adf | string | null } }>(`/rest/api/3/issue/${encodeURIComponent(id)}?fields=description`);
    if (issue) {
      for (const u of adfLinks(issue.fields.description)) out.add(u);
      for (const u of bare(adfToText(issue.fields.description))) out.add(u);
    }
    if (this.owners.size > 0) {
      for (const c of await this.allComments(id)) {
        if (!c.author?.accountId || !this.owners.has(c.author.accountId)) continue;
        for (const u of adfLinks(c.body)) out.add(u);
        for (const u of bare(adfToText(c.body))) out.add(u);
      }
    }
    try {
      const remote = (await this.api.find<{ object?: { url?: unknown } }[]>(`/rest/api/3/issue/${encodeURIComponent(id)}/remotelink`)) ?? [];
      for (const r of Array.isArray(remote) ? remote : []) if (typeof r?.object?.url === 'string') out.add(r.object.url);
    } catch {
      // Remote links are an extra source; the story is still readable without them.
    }
    return [...out].slice(0, 50);
  }

  /** Every comment on the issue, all pages. */
  private async allComments(id: string): Promise<JiraComment[]> {
    const base = `/rest/api/3/issue/${encodeURIComponent(id)}/comment`;
    const out: JiraComment[] = [];
    for (let startAt = 0; ; ) {
      const page = await this.api.request<{ comments: JiraComment[]; total: number }>('GET', `${base}?startAt=${startAt}&maxResults=100`);
      out.push(...page.comments);
      startAt += page.comments.length;
      if (page.comments.length === 0 || startAt >= page.total) break;
    }
    return out;
  }

  /**
   * Posts once per marker. The marker is the last line of the comment, so the check survives a crash between post and log.
   * Only a comment written by the factory's own account counts: anyone else could paste the marker line to keep a
   * notification from ever being posted.
   */
  async comment(id: string, marker: string, body: string): Promise<void> {
    const line = markerLine(marker);
    const bot = await this.botId();
    const posted = async (): Promise<boolean> => (await this.allComments(id)).some((c) => c.author?.accountId === bot && adfToText(c.body).includes(line));
    if (await posted()) return;
    try {
      // Not repeated after a timeout or a server error: the comment may be there already.
      await this.api.request('POST', `/rest/api/3/issue/${encodeURIComponent(id)}/comment`, { body: textToAdf(`${redactEmails(body)}\n\n${line}`) }, { retry: 'safe-only' });
    } catch (err) {
      if (!(err instanceof UnknownOutcomeError)) throw err;
      if (await posted()) return;
      throw new Error(`${id}: Jira may have posted the comment ${marker} but it is not visible yet; it is not posted again. Check the ticket, then run the step again.`);
    }
  }

  /** Comments added by an owner after `sinceIso`, oldest first. */
  async answers(id: string, sinceIso: string): Promise<string[]> {
    return (await this.answersWithIds(id, sinceIso)).map((a) => a.text);
  }

  /**
   * Owner comments after the factory asked its question. The window starts at the factory's latest `needs-info` comment (its own
   * account's), not at a time the caller read: a reply posted after the question but before the worker noted that it was
   * waiting is still an answer. Without such a comment it starts at `sinceIso`. Each answer carries its Jira comment id.
   */
  async answersWithIds(id: string, sinceIso: string): Promise<TrackerAnswer[]> {
    if (this.owners.size === 0) throw new Error('adapters.jiraOwners is empty: the factory will not take a Jira comment as an answer until it knows whose comments count');
    const bot = await this.botId();
    const comments = await this.allComments(id);
    const asked = comments
      .filter((c) => c.author?.accountId === bot && c.created && adfToText(c.body).includes('[factory:needs-info'))
      .map((c) => new Date(c.created!).toISOString())
      .sort();
    const from = asked.length > 0 ? asked[asked.length - 1]! : sinceIso;
    const out: { at: string; id: string; text: string }[] = [];
    for (const c of comments) {
      const text = adfToText(c.body);
      if (!c.id || !c.author?.accountId || !this.owners.has(c.author.accountId)) continue;
      if (!text.includes('[factory:') && c.created && new Date(c.created).toISOString() > from) out.push({ at: new Date(c.created).toISOString(), id: String(c.id), text });
    }
    return out.sort((a, b) => a.at.localeCompare(b.at)).map(({ id: cid, text }) => ({ id: cid, text }));
  }

  /**
   * Keys of unresolved issues with `label`, by JQL, that an owner approved. Uses the enhanced search endpoint and follows
   * `nextPageToken`. A result cut short by the page limit is an error, not a shorter list: work would be skipped silently.
   * Not yet run against a real Jira site.
   */
  async listByLabel(label: string): Promise<string[]> {
    if (this.owners.size === 0) throw new Error('adapters.jiraOwners is empty: the factory will not start work from a Jira label until it knows whose label counts');
    this.problems = [];
    const jql = `labels = "${label.replace(/"/g, '')}" AND resolution = Unresolved ORDER BY created ASC`;
    const keys: string[] = [];
    let token: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_SEARCH_PAGES) throw new Error(`Jira search for label "${label}" has more than ${MAX_SEARCH_PAGES * 50} issues; refusing to work from a partial list`);
      const res = await this.api.request<{ issues: { key: string }[]; nextPageToken?: string }>('GET', `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=50${token ? `&nextPageToken=${encodeURIComponent(token)}` : ''}`);
      keys.push(...res.issues.map((i) => i.key));
      if (!res.nextPageToken) break;
      token = res.nextPageToken;
    }
    // The label is the owner's approval only if an owner put it there and it is still there.
    const approved: string[] = [];
    for (const key of keys) {
      try {
        const state = (await this.labelStates(key, [label])).get(label);
        if (state?.state === 'owner') approved.push(key);
        else if (state?.state === 'unknown') this.problems.push(`${key}: the label history does not add up, so it was not started`);
      } catch (err) {
        this.problems.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return approved;
  }

  /**
   * Where each of `labels` stands on the issue: put there by an owner, by someone else, no longer there, or unknown. Unknown is
   * a history that does not explain the label being there (a removal with no later addition); it is never treated as approval.
   * The full change history is read, every page; an incomplete read throws.
   */
  private async labelStates(key: string, labels: string[]): Promise<Map<string, LabelState>> {
    const issue = await this.api.request<{ fields: { labels?: string[]; creator?: { accountId?: string }; created?: string } }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=labels,creator,created`);
    const current = new Set(issue.fields.labels ?? []);
    const history = await this.changelog(key);
    const out = new Map<string, LabelState>();
    for (const label of labels) {
      if (!current.has(label)) {
        out.set(label, { state: 'removed' });
        continue;
      }
      let by: string | undefined;
      let at: string | undefined;
      let touched = false;
      for (const h of history) {
        for (const item of h.items ?? []) {
          if (item.field !== 'labels') continue;
          const was = (item.fromString ?? '').split(/\s+/).filter(Boolean);
          const now = (item.toString ?? '').split(/\s+/).filter(Boolean);
          if (now.includes(label) && !was.includes(label)) {
            touched = true;
            by = h.author?.accountId;
            at = h.created ? new Date(h.created).toISOString() : undefined;
          } else if (was.includes(label) && !now.includes(label)) {
            touched = true;
            by = undefined;
            at = undefined;
          }
        }
      }
      if (by === undefined && !touched) {
        // Never changed: it was there when the issue was created, so its creator put it there.
        by = issue.fields.creator?.accountId;
        at = issue.fields.created ? new Date(issue.fields.created).toISOString() : undefined;
      }
      if (by === undefined) out.set(label, { state: 'unknown' });
      else out.set(label, { state: this.owners.has(by) ? 'owner' : 'other', ...(at ? { at } : {}) });
    }
    return out;
  }

  /** The issue's whole change history, oldest first. Throws if a page is missing, rather than returning part of it. */
  private async changelog(key: string): Promise<JiraHistory[]> {
    const out: JiraHistory[] = [];
    for (let page = 0, startAt = 0; ; page++) {
      if (page >= MAX_CHANGELOG_PAGES) throw new Error(`${key}: the change history is longer than ${MAX_CHANGELOG_PAGES * 100} entries; not read in full`);
      const res = await this.api.request<{ values: JiraHistory[]; isLast?: boolean; total?: number }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/changelog?startAt=${startAt}&maxResults=100`);
      out.push(...res.values);
      startAt += res.values.length;
      if (res.isLast === true || (res.isLast === undefined && res.total !== undefined && startAt >= res.total)) break;
      if (res.values.length === 0) throw new Error(`${key}: the change history ended before Jira said it was complete`);
    }
    // By the moment each change happened, not by how its timestamp is written: Jira's offsets differ across a clock change, and
    // sorting the text can put an earlier change last. A change with no usable time cannot be placed, so it goes last, which
    // never helps an owner (the last change decides who added a label). Entries with the same time keep Jira's order.
    const at = (h: JiraHistory): number => {
      const t = Date.parse(h.created ?? '');
      return Number.isNaN(t) ? Infinity : t;
    };
    return out
      .map((h, i) => ({ h, i, t: at(h) }))
      .sort((a, b) => (a.t === b.t ? a.i - b.i : a.t < b.t ? -1 : 1))
      .map((x) => x.h);
  }
}

interface LabelState {
  state: 'owner' | 'other' | 'removed' | 'unknown';
  /** When it was added, for `owner` and `other`. */
  at?: string;
}

interface JiraComment {
  id?: string;
  body?: Adf | string;
  created?: string;
  author?: { accountId?: string };
}

interface JiraHistory {
  created?: string;
  author?: { accountId?: string };
  items?: { field?: string; fromString?: string | null; toString?: string | null }[];
}

const MAX_SEARCH_PAGES = 20;
const MAX_CHANGELOG_PAGES = 50;

/** Labels that change what an agent may touch or which playbook runs. Only an owner's count. */
const isControlLabel = (label: string): boolean => label === 'security-bump' || label === 'ui' || label.startsWith('advisory:') || label.startsWith('playbook:');

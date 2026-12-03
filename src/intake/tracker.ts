import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const TicketSchema = z.object({
  id: z.string().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, 'ticket id must look like BUG-1'),
  title: z.string().min(1),
  description: z.string().min(1),
  kind: z.enum(['bug', 'feature', 'chore']).default('bug'),
  labels: z.array(z.string()).default([]),
});
export type Ticket = z.infer<typeof TicketSchema>;

/** A file attached to a ticket. `url` is where the tracker serves it; only the tracker adapter may fetch it. */
export interface TicketAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  url: string;
}

/**
 * What an owner approved when they put the work label on a ticket. The worker compares the live ticket with this before it
 * reads anything from it, so edits made after the approval (new text, a new attachment, a new control label) are not run.
 */
export interface TicketSnapshot {
  /** sha256 of the title, description, kind and the control labels an owner set. */
  hash: string;
  /** Ids of the attachments the ticket had, sorted. */
  attachmentIds: string[];
  /** When an owner last added the work label (ISO). A later value than the stored one means the owner approved again. */
  approvedAt?: string;
}

/** An answer from the owner with the tracker's own id for it (a Jira comment id), so it is recorded once. */
export interface TrackerAnswer {
  id: string;
  text: string;
}

export interface Tracker {
  get(id: string): Promise<Ticket>;
  /** Posts a comment once per marker. Must check for an existing comment first. */
  comment(id: string, marker: string, body: string): Promise<void>;
  /** Comments a person posted after `sinceIso` (the factory's own comments are left out), oldest first. */
  answers?(id: string, sinceIso: string): Promise<string[]>;
  /** Like `answers`, with ids, and counting from when the factory asked the question rather than from a time the caller read. */
  answersWithIds?(id: string, sinceIso: string): Promise<TrackerAnswer[]>;
  /** The ticket and its snapshot from one read, so what is compared is what is used. */
  readPinned?(id: string): Promise<{ ticket: Ticket; snapshot: TicketSnapshot }>;
  /** The ticket as it is now, in the form that is pinned at approval. `label` is the work label whose approval time to include. */
  snapshot?(id: string, label?: string): Promise<TicketSnapshot>;
  /** Problems met while listing (an issue whose history could not be read in full). Read after `listByLabel`; the service alerts on them. */
  problems?: string[];
  /** Addresses on the story that could be a design (description, owners' comments, remote links), unjudged. Absent when the tracker has none. */
  designLinks?(id: string): Promise<string[]>;
  /** Files attached to the ticket. Absent when the tracker has no attachments (the file tracker). */
  attachments?(id: string): Promise<TicketAttachment[]>;
  /** The bytes of one attachment from `attachments`, at most `maxBytes`. */
  download?(attachment: TicketAttachment, maxBytes: number): Promise<Buffer>;
  /** Ids of open tickets carrying `label`. The backlog trigger runs these: a person adding the label is the approval. */
  listByLabel?(label: string): Promise<string[]>;
}

interface StoredComment {
  marker: string;
  body: string;
  at: string;
}

/** Stand-in for Jira: tickets are JSON files, comments go to the state directory. */
export class FileTracker implements Tracker {
  constructor(
    private readonly ticketsDir: string,
    private readonly stateDir: string,
  ) {}

  async get(id: string): Promise<Ticket> {
    const file = join(this.ticketsDir, `${id}.json`);
    if (!existsSync(file)) throw new Error(`ticket file not found: ${file}`);
    const ticket = TicketSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (ticket.id !== id) throw new Error(`ticket file ${file} has id ${ticket.id}`);
    return ticket;
  }

  comments(id: string): StoredComment[] {
    const file = this.commentsFile(id);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as StoredComment[]) : [];
  }

  async comment(id: string, marker: string, body: string): Promise<void> {
    const existing = this.comments(id);
    if (existing.some((c) => c.marker === marker)) return;
    existing.push({ marker, body, at: new Date().toISOString() });
    mkdirSync(join(this.stateDir, 'tracker'), { recursive: true });
    writeFileSync(this.commentsFile(id), JSON.stringify(existing, null, 2));
  }

  async listByLabel(label: string): Promise<string[]> {
    if (!existsSync(this.ticketsDir)) return [];
    const out: string[] = [];
    for (const f of readdirSync(this.ticketsDir).filter((x) => x.endsWith('.json')).sort()) {
      try {
        const t = TicketSchema.parse(JSON.parse(readFileSync(join(this.ticketsDir, f), 'utf8')));
        if (t.labels.includes(label)) out.push(t.id);
      } catch {
        // a file that is not a ticket is ignored
      }
    }
    return out;
  }

  /** A reply from the owner, stored next to the factory's own comments. `factory answer` writes it. */
  addReply(id: string, text: string, at = new Date().toISOString()): void {
    const file = this.repliesFile(id);
    const all = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { text: string; at: string }[]) : [];
    all.push({ text, at });
    mkdirSync(join(this.stateDir, 'tracker'), { recursive: true });
    writeFileSync(file, JSON.stringify(all, null, 2));
  }

  async answers(id: string, sinceIso: string): Promise<string[]> {
    const file = this.repliesFile(id);
    if (!existsSync(file)) return [];
    return (JSON.parse(readFileSync(file, 'utf8')) as { text: string; at: string }[]).filter((r) => r.at > sinceIso).map((r) => r.text);
  }

  async answersWithIds(id: string, sinceIso: string): Promise<TrackerAnswer[]> {
    const file = this.repliesFile(id);
    if (!existsSync(file)) return [];
    return (JSON.parse(readFileSync(file, 'utf8')) as { text: string; at: string }[])
      .filter((r) => r.at > sinceIso)
      .map((r) => ({ id: createHash('sha256').update(`${r.at}\n${r.text}`).digest('hex').slice(0, 16), text: r.text }));
  }

  private repliesFile(id: string): string {
    return join(this.stateDir, 'tracker', `${id}.replies.json`);
  }

  private commentsFile(id: string): string {
    return join(this.stateDir, 'tracker', `${id}.comments.json`);
  }
}

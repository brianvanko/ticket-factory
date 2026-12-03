import type { Ticket, TicketAttachment, TicketSnapshot, Tracker, TrackerAnswer } from './tracker.js';

/** The live ticket no longer matches what an owner approved. The work is not started; the owner approves again. */
export class SnapshotChanged extends Error {
  constructor(
    readonly ticket: string,
    readonly changed: string[],
  ) {
    super(`${ticket} changed after it was approved (${changed.join(', ')})`);
  }
}

/** What differs between the approved snapshot and the ticket now. Empty means they match. */
export function snapshotDiff(approved: TicketSnapshot, now: TicketSnapshot): string[] {
  const out: string[] = [];
  if (approved.hash !== now.hash) out.push('title, description, type or control labels');
  if (JSON.stringify([...approved.attachmentIds].sort()) !== JSON.stringify([...now.attachmentIds].sort())) out.push('attachments');
  return out;
}

/**
 * A tracker that reads a ticket only if it still matches the snapshot taken when an owner approved it, and lists only the
 * attachments that snapshot had. Everything else goes to the real tracker. Used for tickets that came from a person's label.
 */
export class PinnedTracker implements Tracker {
  constructor(
    private readonly inner: Tracker,
    private readonly approved: TicketSnapshot,
  ) {}

  async get(id: string): Promise<Ticket> {
    if (!this.inner.readPinned) return this.inner.get(id);
    const { ticket, snapshot } = await this.inner.readPinned(id);
    const changed = snapshotDiff(this.approved, snapshot);
    if (changed.length > 0) throw new SnapshotChanged(id, changed);
    return ticket;
  }

  comment(id: string, marker: string, body: string): Promise<void> {
    return this.inner.comment(id, marker, body);
  }

  answers(id: string, sinceIso: string): Promise<string[]> {
    return this.inner.answers ? this.inner.answers(id, sinceIso) : Promise.resolve([]);
  }

  answersWithIds(id: string, sinceIso: string): Promise<TrackerAnswer[]> {
    return this.inner.answersWithIds ? this.inner.answersWithIds(id, sinceIso) : Promise.resolve([]);
  }

  async attachments(id: string): Promise<TicketAttachment[]> {
    const all = (await this.inner.attachments?.(id)) ?? [];
    const pinned = new Set(this.approved.attachmentIds);
    return all.filter((a) => pinned.has(a.id));
  }

  get download(): Tracker['download'] {
    return this.inner.download?.bind(this.inner);
  }
}

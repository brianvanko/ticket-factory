import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface FactoryEvent<T = unknown> {
  seq: number;
  /** Idempotency key, for example `pr:api:BUG-1`. Unique across the log. */
  key: string;
  type: string;
  ticket: string;
  payload: T;
  at: string;
}

interface Row {
  seq: number;
  key: string;
  type: string;
  ticket: string;
  payload: string;
  at: string;
}

const toEvent = <T>(row: Row): FactoryEvent<T> => ({ ...row, payload: JSON.parse(row.payload) as T });

/**
 * Append-only log of every side effect the factory performs.
 *
 * Deduplication relies on the UNIQUE constraint, not on read-then-append, so
 * two writers racing on the same key cannot both insert.
 */
export class EventLog {
  private readonly db: Database.Database;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        seq     INTEGER PRIMARY KEY AUTOINCREMENT,
        key     TEXT NOT NULL UNIQUE,
        type    TEXT NOT NULL,
        ticket  TEXT NOT NULL,
        payload TEXT NOT NULL,
        at      TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_ticket ON events (ticket, seq);
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'event log is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'event log is append-only'); END;
      -- Who is working on a ticket right now. Not part of the history, so it may be updated.
      CREATE TABLE IF NOT EXISTS leases (
        ticket     TEXT PRIMARY KEY,
        owner      TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  /**
   * Takes a ticket for `owner` until `now + ttlMs`. Succeeds when nobody holds it, when the
   * holder is the same owner, or when the previous lease has expired. One orchestrator at a
   * time per ticket: the check and the write are one transaction.
   */
  acquire(ticket: string, owner: string, ttlMs: number, now = Date.now()): boolean {
    const take = this.db.transaction((): boolean => {
      const row = this.db.prepare('SELECT owner, expires_at FROM leases WHERE ticket = ?').get(ticket) as { owner: string; expires_at: number } | undefined;
      if (row && row.owner !== owner && row.expires_at > now) return false;
      this.db.prepare('INSERT INTO leases (ticket, owner, expires_at) VALUES (?, ?, ?) ON CONFLICT(ticket) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at').run(ticket, owner, now + ttlMs);
      return true;
    });
    return take.immediate();
  }

  /** Extends a lease. False when the owner no longer holds it, for example because it expired and another worker took over. */
  renew(ticket: string, owner: string, ttlMs: number, now = Date.now()): boolean {
    return this.db.prepare('UPDATE leases SET expires_at = ? WHERE ticket = ? AND owner = ?').run(now + ttlMs, ticket, owner).changes === 1;
  }

  release(ticket: string, owner: string): void {
    this.db.prepare('DELETE FROM leases WHERE ticket = ? AND owner = ?').run(ticket, owner);
  }

  holder(ticket: string, now = Date.now()): { owner: string; expiresAt: number } | undefined {
    const row = this.db.prepare('SELECT owner, expires_at FROM leases WHERE ticket = ?').get(ticket) as { owner: string; expires_at: number } | undefined;
    return row && row.expires_at > now ? { owner: row.owner, expiresAt: row.expires_at } : undefined;
  }

  /** Inserts the event, or returns the one already stored under the same key. */
  append<T>(e: { key: string; type: string; ticket: string; payload: T }): { event: FactoryEvent<T>; inserted: boolean } {
    const info = this.db
      .prepare('INSERT OR IGNORE INTO events (key, type, ticket, payload, at) VALUES (?, ?, ?, ?, ?)')
      .run(e.key, e.type, e.ticket, JSON.stringify(e.payload ?? null), new Date().toISOString());
    return { event: this.get<T>(e.key)!, inserted: info.changes === 1 };
  }

  get<T>(key: string): FactoryEvent<T> | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE key = ?').get(key) as Row | undefined;
    return row ? toEvent<T>(row) : undefined;
  }

  /**
   * Runs `fn` at most once per key. A retried step whose key is already in the
   * log does nothing and returns the first result.
   *
   * The log entry cannot be written atomically with an external call, so `fn`
   * must itself check for existing external state before creating anything.
   */
  async once<T>(key: string, type: string, ticket: string, fn: () => Promise<T> | T): Promise<T> {
    const existing = this.get<T>(key);
    if (existing) return existing.payload;
    const payload = await fn();
    return this.append({ key, type, ticket, payload }).event.payload;
  }

  /**
   * Like `once`, for a step that creates something outside the log (a PR, a comment, a branch).
   * It writes an `intent:<key>` event first, then looks for the thing with `find` before it
   * creates it with `run`. A crash between the external call and the log write is therefore
   * visible (the intent has no result) and is reconciled on the next call: the thing is found
   * and adopted, never created twice. An adopted result after an earlier intent is recorded as
   * `reconciled:<key>`, so an audit can see that a retry happened.
   */
  async onceEffect<T>(key: string, type: string, ticket: string, io: { find: () => Promise<T | null> | T | null; run: () => Promise<T> | T }): Promise<T> {
    const done = this.get<T>(key);
    if (done) return done.payload;
    const intent = this.append({ key: `intent:${key}`, type: 'intent', ticket, payload: { for: key } });
    const found = await io.find();
    if (found !== null) {
      if (!intent.inserted) this.append({ key: `reconciled:${key}`, type: 'reconciled', ticket, payload: { for: key } });
      return this.append({ key, type, ticket, payload: found }).event.payload;
    }
    return this.append({ key, type, ticket, payload: await io.run() }).event.payload;
  }

  all(ticket?: string): FactoryEvent[] {
    const rows = (
      ticket
        ? this.db.prepare('SELECT * FROM events WHERE ticket = ? ORDER BY seq').all(ticket)
        : this.db.prepare('SELECT * FROM events ORDER BY seq').all()
    ) as Row[];
    return rows.map((r) => toEvent(r));
  }

  byType<T>(type: string, sinceIso?: string): FactoryEvent<T>[] {
    const rows = this.db
      .prepare('SELECT * FROM events WHERE type = ? AND at >= ? ORDER BY seq')
      .all(type, sinceIso ?? '') as Row[];
    return rows.map((r) => toEvent<T>(r));
  }

  close(): void {
    this.db.close();
  }
}

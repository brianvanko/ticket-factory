import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type JobKind = 'ticket' | 'maintain' | 'scan' | 'learn' | 'knowledge' | 'backup' | 'outcomes' | 'evidence-prune' | 'republish';
export type JobStatus = 'pending-approval' | 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'held' | 'rejected';
export type JobSource = 'human' | 'self';

export interface Job {
  id: number;
  kind: JobKind;
  /** A ticket id, or a repo name for `maintain`. */
  target: string;
  source: JobSource;
  status: JobStatus;
  attempts: number;
  dedupeKey: string | null;
  notBefore: number;
  createdAt: number;
  updatedAt: number;
  note: string;
  /** Free-form JSON: a draft ticket for a self-made job, or the question a waiting job asked. */
  data: Record<string, unknown>;
}

interface Row {
  id: number;
  kind: JobKind;
  target: string;
  source: JobSource;
  status: JobStatus;
  attempts: number;
  dedupe_key: string | null;
  not_before: number;
  created_at: number;
  updated_at: number;
  note: string;
  data: string;
}

const ACTIVE: JobStatus[] = ['pending-approval', 'queued', 'running', 'waiting', 'held'];
const toJob = (r: Row): Job => ({ id: r.id, kind: r.kind, target: r.target, source: r.source, status: r.status, attempts: r.attempts, dedupeKey: r.dedupe_key, notBefore: r.not_before, createdAt: r.created_at, updatedAt: r.updated_at, note: r.note, data: JSON.parse(r.data) as Record<string, unknown> });

/**
 * The durable work queue of one workspace. A job that the factory files for itself starts as `pending-approval` and
 * runs only after a person approves it. A job with a dedupe key is refused while an earlier job with the same key is
 * still active, so a repeating trigger cannot pile up copies.
 */
export class Queue {
  private readonly db: Database.Database;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        kind       TEXT NOT NULL,
        target     TEXT NOT NULL,
        source     TEXT NOT NULL,
        status     TEXT NOT NULL,
        attempts   INTEGER NOT NULL DEFAULT 0,
        dedupe_key TEXT,
        not_before INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        note       TEXT NOT NULL DEFAULT '',
        data       TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, not_before, id);
    `);
  }

  enqueue(job: { kind: JobKind; target: string; source: JobSource; dedupeKey?: string; data?: Record<string, unknown>; notBefore?: number; needsApproval?: boolean }, now = Date.now()): { id: number; created: boolean; reason?: string } {
    const add = this.db.transaction(() => {
      if (job.dedupeKey) {
        const dup = this.db
          .prepare(`SELECT id, status FROM jobs WHERE dedupe_key = ? AND status IN (${ACTIVE.map(() => '?').join(',')}) LIMIT 1`)
          .get(job.dedupeKey, ...ACTIVE) as { id: number; status: JobStatus } | undefined;
        if (dup) return { id: dup.id, created: false, reason: `already queued as job ${dup.id} (${dup.status})` };
      }
      const status: JobStatus = (job.needsApproval ?? job.source === 'self') ? 'pending-approval' : 'queued';
      const info = this.db
        .prepare('INSERT INTO jobs (kind, target, source, status, dedupe_key, not_before, created_at, updated_at, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(job.kind, job.target, job.source, status, job.dedupeKey ?? null, job.notBefore ?? 0, now, now, JSON.stringify(job.data ?? {}));
      return { id: Number(info.lastInsertRowid), created: true };
    });
    return add.immediate();
  }

  get(id: number): Job | undefined {
    const r = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Row | undefined;
    return r ? toJob(r) : undefined;
  }

  list(status?: JobStatus): Job[] {
    const rows = (status ? this.db.prepare('SELECT * FROM jobs WHERE status = ? ORDER BY id').all(status) : this.db.prepare('SELECT * FROM jobs ORDER BY id').all()) as Row[];
    return rows.map(toJob);
  }

  /** Takes the oldest runnable job and marks it running. Two workers cannot take the same one. */
  claim(now = Date.now()): Job | undefined {
    const take = this.db.transaction((): Job | undefined => {
      const r = this.db.prepare("SELECT * FROM jobs WHERE status = 'queued' AND not_before <= ? ORDER BY id LIMIT 1").get(now) as Row | undefined;
      if (!r) return undefined;
      this.db.prepare("UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?").run(now, r.id);
      return toJob({ ...r, status: 'running', attempts: r.attempts + 1 });
    });
    return take.immediate();
  }

  runningCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").get() as { n: number }).n;
  }

  /** `attempts` replaces the count of tries (a job given back because the service stopped, or answered, starts that count again). */
  set(id: number, status: JobStatus, note = '', patch: { notBefore?: number; data?: Record<string, unknown>; attempts?: number } = {}, now = Date.now()): void {
    const cur = this.get(id);
    if (!cur) throw new Error(`no job ${id}`);
    this.db
      .prepare('UPDATE jobs SET status = ?, note = ?, not_before = ?, data = ?, attempts = ?, updated_at = ? WHERE id = ?')
      .run(status, note, patch.notBefore ?? cur.notBefore, JSON.stringify(patch.data ?? cur.data), Math.max(0, patch.attempts ?? cur.attempts), now, id);
  }

  /**
   * Rejects the jobs, other than the one with key `exceptKey`, whose dedupe key starts with `prefix` and which have not started:
   * a campaign step that starts over as a new attempt retires the held or waiting job of the attempt it replaces. A running job
   * is left alone. Returns how many it rejected.
   */
  supersede(prefix: string, exceptKey: string, why: string, now = Date.now()): number {
    const rows = this.db
      .prepare("SELECT id FROM jobs WHERE dedupe_key LIKE ? ESCAPE '\\' AND dedupe_key != ? AND status IN ('pending-approval', 'queued', 'waiting', 'held')")
      .all(`${prefix.replace(/[\\%_]/g, '\\$&')}%`, exceptKey) as { id: number }[];
    for (const r of rows) this.set(r.id, 'rejected', why, {}, now);
    return rows.length;
  }

  /** A person says yes to a self-made job. */
  approve(id: number, now = Date.now()): void {
    const j = this.get(id);
    if (!j || j.status !== 'pending-approval') throw new Error(`job ${id} is not waiting for approval`);
    this.set(id, 'queued', 'approved', {}, now);
  }

  reject(id: number, why = '', now = Date.now()): void {
    const j = this.get(id);
    if (!j || !['pending-approval', 'queued', 'held', 'waiting'].includes(j.status)) throw new Error(`job ${id} cannot be rejected (${j?.status ?? 'unknown'})`);
    this.set(id, 'rejected', why, {}, now);
  }

  /**
   * Tickets the factory filed for itself since `sinceMs`, for the daily limit. Rejected ones still count: they were work for a person.
   * The steps of a campaign do not count: the owner approved the plan, so they are not the factory's own idea.
   */
  selfMadeSince(sinceMs: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'ticket' AND source = 'self' AND created_at >= ? AND (dedupe_key IS NULL OR dedupe_key NOT LIKE 'campaign:%')").get(sinceMs) as { n: number }).n;
  }

  /**
   * Deletes finished jobs (done, failed, rejected) last touched more than `olderThanMs` ago, and returns how many. A job that is
   * still active is never touched, and neither is the newest job of each scheduled kind and target, because a schedule reads it to
   * know when that work last ran.
   */
  prune(olderThanMs: number, now = Date.now()): number {
    return this.db
      .prepare("DELETE FROM jobs WHERE status IN ('done', 'failed', 'rejected') AND updated_at < ? AND (kind = 'ticket' OR id NOT IN (SELECT MAX(id) FROM jobs GROUP BY kind, target))")
      .run(now - olderThanMs).changes;
  }

  /** When a job of this kind and target was last created, or 0. Used to decide when a scheduled job is due. */
  lastCreated(kind: JobKind, target: string): number {
    const r = this.db.prepare('SELECT MAX(created_at) AS t FROM jobs WHERE kind = ? AND target = ?').get(kind, target) as { t: number | null };
    return r.t ?? 0;
  }

  /**
   * Jobs that were running when the process died. Called once at start-up: they go back in the queue. The try that was cut short
   * is not counted: a crash is not the job's failure, and without this a job that crashed the service once got one try fewer.
   */
  recoverRunning(now = Date.now()): number {
    return this.db.prepare("UPDATE jobs SET status = 'queued', attempts = MAX(attempts - 1, 0), note = 'was running when the service stopped', updated_at = ? WHERE status = 'running'").run(now).changes;
  }

  close(): void {
    this.db.close();
  }
}

/** What an owner wants to know about a queue at a glance. Read from the rows; nothing is written. */
export interface QueueSummary {
  /** Jobs that could run now or soon: queued, plus those waiting for an approval. */
  depth: number;
  byStatus: Record<string, number>;
  /** How long the job that has waited longest for an owner's answer has waited, in ms; null when none waits. */
  oldestWaitingMs: number | null;
  oldestWaitingTarget?: string;
  /** Jobs that ended `failed` in the last 24 hours. */
  failedLast24h: number;
}

export function summariseJobs(jobs: Pick<Job, 'status' | 'target' | 'updatedAt'>[], now: number): QueueSummary {
  const byStatus: Record<string, number> = {};
  let oldest: { at: number; target: string } | undefined;
  let failed = 0;
  for (const j of jobs) {
    byStatus[j.status] = (byStatus[j.status] ?? 0) + 1;
    if (j.status === 'waiting' && (!oldest || j.updatedAt < oldest.at)) oldest = { at: j.updatedAt, target: j.target };
    if (j.status === 'failed' && now - j.updatedAt <= 86_400_000) failed++;
  }
  return { depth: (byStatus.queued ?? 0) + (byStatus['pending-approval'] ?? 0), byStatus, oldestWaitingMs: oldest ? now - oldest.at : null, ...(oldest ? { oldestWaitingTarget: oldest.target } : {}), failedLast24h: failed };
}

/** Opens a queue file read-only (no table is created, nothing is written) and summarises it. Null when there is no queue yet. */
export function readQueueSummary(file: string, now = Date.now()): QueueSummary | null {
  let db: Database.Database | undefined;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const rows = db.prepare('SELECT status, target, updated_at FROM jobs').all() as { status: JobStatus; target: string; updated_at: number }[];
    return summariseJobs(rows.map((r) => ({ status: r.status, target: r.target, updatedAt: r.updated_at })), now);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

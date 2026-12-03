import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** The pid of a live `serve` holding this state folder, if there is one. Read from the note the lock holder leaves. */
export function runningServe(stateDir: string): number | undefined {
  const file = join(stateDir, 'service.lock');
  if (!existsSync(file)) return undefined;
  const pid = Number.parseInt(readFileSync(file, 'utf8'), 10);
  return Number.isInteger(pid) && alive(pid) ? pid : undefined;
}

/** A state folder as one canonical path, so the same workspace named two ways (a symlink, a trailing slash) is one workspace. */
export function canonicalDir(dir: string): string {
  const abs = resolve(dir);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * One `serve` per workspace. A second one would see the first one's running jobs as "running when the service stopped" and
 * queue them again, so two workers would run the same ticket.
 *
 * The lock is held by the operating system, not by a file's existence: `service.lock.db` is opened and an exclusive
 * transaction is begun and never ended. SQLite takes the OS's exclusive file lock for it (and tracks it across connections in
 * one process), the lock is released the moment the process exits, however it exits, and a second process asking for it is
 * refused. There is no "stale lock" to take over, so there is nothing for two processes to race over.
 *
 * `service.lock` still holds the owner's pid, written only after the lock is held, so `factory health`, `restore` and a person can
 * see who has it. It is a note, never the lock. Returns the function that releases the lock.
 */
export function acquireServiceLock(stateDir: string, pid = process.pid): () => void {
  mkdirSync(stateDir, { recursive: true });
  const dir = canonicalDir(stateDir);
  // A short busy wait, not zero: two processes starting in the same instant can each fail once while SQLite resolves which of
  // them gets the lock. A lock that is really held stays busy, so the loser is refused after about a second.
  const db = new Database(join(dir, 'service.lock.db'), { timeout: 1000 });
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if ((err as { code?: string }).code === 'SQLITE_BUSY' || /locked|busy/i.test(String((err as Error).message))) {
      const holder = runningServe(dir);
      throw new Error(`another serve${holder ? ` (pid ${holder})` : ''} already runs this workspace; stop it first`);
    }
    throw err;
  }
  const note = join(dir, 'service.lock');
  writeFileSync(note, String(pid));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // The note is removed before the lock is let go, so a successor's note is never the one deleted.
    if (existsSync(note) && readFileSync(note, 'utf8').trim() === String(pid)) rmSync(note, { force: true });
    try {
      db.exec('ROLLBACK');
    } catch {
      // closing the connection releases the lock anyway
    }
    db.close();
  };
}

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import Database from 'better-sqlite3';

/** What a backup holds. Nothing else in the state folder goes in: no lock, halt file, service status or credentials. */
const DATABASES = ['events.db', 'queue.db'] as const;
const MANIFEST = 'manifest.json';

/**
 * What an archive covers. Version 2 holds what a resumed ticket reads: the patch blobs and the evidence manifests the log's
 * hashes point at, along with the workspace's memory notes. It still leaves out the run logs and screenshots, the design
 * bundles, the staging mirror (rebuilt from the patch blobs) and the code host itself. Version 1 held the log, the queue and
 * the state memory only: a history, not enough to resume a ticket that was in flight.
 */
export interface BackupManifest {
  version: 1 | 2;
  createdAt: string;
  /** The workspace the archive came from; its name and retention are kept apart from other workspaces by it. */
  workspaceId?: string;
  /** Parts of the state this archive was made to cover (version 2). Absent means a history only. */
  includes?: string[];
  omits?: string[];
  files: { path: string; sha256: string; bytes: number }[];
}

const INCLUDES = ['db', 'memory', 'blobs', 'evidence', 'campaigns', 'tracker', 'alerts'];
const OMITS = ['run logs and screenshots', 'design bundles', 'the staging mirror (rebuilt from the patch blobs)', 'the code host and tracker (they hold their own data)'];

/** A name for this workspace that stays with it, kept in its state folder. Archives and their retention are grouped by it. */
export function workspaceId(stateDir: string): string {
  const file = join(stateDir, 'workspace-id');
  if (existsSync(file)) {
    const id = readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{10}$/.test(id)) return id;
  }
  const id = randomBytes(5).toString('hex');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(file, id);
  return id;
}

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

function listFiles(dir: string, prefix = ''): string[] {
  if (!existsSync(join(dir, prefix))) return [];
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(dir, join(prefix, e.name)) : e.isFile() ? [join(prefix, e.name)] : []));
}

/** True when anything under `dir` is a link or another special entry. */
function hasSpecial(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((e) => (e.isDirectory() ? hasSpecial(join(dir, e.name)) : !e.isFile()));
}

const stamp = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

/**
 * Writes `<out>/factory-backup-<workspace id>-<time>.tar.gz` holding the memory folder, the patch blobs and evidence manifests a
 * resumed ticket reads, the workspace's own memory notes, and a consistent copy of the event log and the queue. The databases are copied with SQLite's own backup call, so a running `serve` cannot leave them half written.
 * A manifest of sha256 sums lets `restore` check the archive before it touches anything.
 */
export async function createBackup(stateDir: string, outDir: string, now = new Date(), opts: { workspaceDir?: string } = {}): Promise<{ file: string; manifest: BackupManifest }> {
  const stage = mkdtempSync(join(tmpdir(), 'factory-backup-'));
  try {
    mkdirSync(join(stage, 'db'));
    for (const name of DATABASES) {
      const src = join(stateDir, name);
      if (!existsSync(src)) continue;
      const db = new Database(src, { fileMustExist: true });
      try {
        await db.backup(join(stage, 'db', name));
      } finally {
        db.close();
      }
    }
    const memory = join(stateDir, 'memory');
    if (existsSync(memory)) cpSync(memory, join(stage, 'memory'), { recursive: true, dereference: false, filter: (s) => !lstatSync(s).isSymbolicLink() });
    const copyDir = (from: string, to: string): void => {
      if (existsSync(from)) cpSync(from, join(stage, to), { recursive: true, dereference: false, filter: (s) => !lstatSync(s).isSymbolicLink() });
    };
    // What the log's hashes point at: patch blobs, and the evidence manifest of each round.
    copyDir(join(stateDir, 'blobs'), 'blobs');
    const runs = join(stateDir, 'runs');
    if (existsSync(runs)) {
      for (const t of readdirSync(runs, { withFileTypes: true }).filter((e) => e.isDirectory())) {
        for (const r of readdirSync(join(runs, t.name), { withFileTypes: true }).filter((e) => e.isDirectory() && /^r\d+$/.test(e.name))) {
          const ev = join(runs, t.name, r.name, 'evidence.json');
          if (existsSync(ev) && lstatSync(ev).isFile()) {
            mkdirSync(join(stage, 'evidence', t.name, r.name), { recursive: true });
            cpSync(ev, join(stage, 'evidence', t.name, r.name, 'evidence.json'));
          }
        }
      }
    }
    // Campaign progress (accepted steps, attempts, the Jira keys), the file tracker's comment markers (so a restore does not
    // post the same comments again) and the alert log. Without them a restored queue holds step jobs for campaigns that are gone.
    copyDir(join(stateDir, 'campaigns'), 'campaigns');
    const tracker = join(stateDir, 'tracker');
    if (existsSync(tracker)) {
      for (const f of readdirSync(tracker, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.comments.json'))) {
        mkdirSync(join(stage, 'tracker'), { recursive: true });
        cpSync(join(tracker, f.name), join(stage, 'tracker', f.name));
      }
    }
    if (existsSync(join(stateDir, 'alerts.json')) && lstatSync(join(stateDir, 'alerts.json')).isFile()) cpSync(join(stateDir, 'alerts.json'), join(stage, 'alerts.json'));
    // The owner's notes live in the workspace, not the state folder.
    if (opts.workspaceDir) copyDir(join(opts.workspaceDir, 'memory'), 'workspace-memory');
    const files = listFiles(stage).map((p) => ({ path: p, sha256: sha256(join(stage, p)), bytes: statSync(join(stage, p)).size }));
    const manifest: BackupManifest = { version: 2, createdAt: now.toISOString(), workspaceId: workspaceId(stateDir), includes: [...INCLUDES, ...(opts.workspaceDir ? ['workspace-memory'] : [])], omits: OMITS, files };
    writeFileSync(join(stage, MANIFEST), JSON.stringify(manifest, null, 2));
    mkdirSync(outDir, { recursive: true });
    // Never over an archive that is already there (two in the same second), and never a half-written one under the final name.
    let at = now;
    let file = join(resolve(outDir), `factory-backup-${manifest.workspaceId}-${stamp(at)}.tar.gz`);
    while (existsSync(file)) {
      at = new Date(at.getTime() + 1000);
      file = join(resolve(outDir), `factory-backup-${manifest.workspaceId}-${stamp(at)}.tar.gz`);
    }
    execFileSync('tar', ['-czf', `${file}.partial`, '-C', stage, '.']);
    renameSync(`${file}.partial`, file);
    return { file, manifest };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Backups in `dir`, newest first. With `id`, only that workspace's: workspaces may share a folder. */
export function listBackups(dir: string, id?: string): { file: string; at: Date }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^factory-backup-.*-(\d{8})-(\d{6})\.tar\.gz$/.test(f) && (id === undefined || f.startsWith(`factory-backup-${id}-`)))
    .map((f) => {
      const m = /-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.tar\.gz$/.exec(f)!;
      return { file: join(dir, f), at: new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!)) };
    })
    .sort((a, b) => b.at.getTime() - a.at.getTime());
}

/** Deletes all but the newest `keep` backups of one workspace (`id`; without it, of every one in the folder). Returns how many it removed. */
export function pruneBackups(dir: string, keep: number, id?: string): number {
  const old = listBackups(dir, id).slice(keep);
  for (const b of old) rmSync(b.file, { force: true });
  return old.length;
}

const nonEmpty = (p: string): boolean => existsSync(p) && (statSync(p).isDirectory() ? readdirSync(p).length > 0 : statSync(p).size > 0);

export interface RestoreResult {
  restored: string[];
  movedTo?: string;
  /** True when the archive holds what a ticket in flight needs to continue (version 2). False: a history only. */
  resumable: boolean;
  /** Jobs that were running when a history-only archive was taken, now held for a person instead of being run again. */
  quarantined: number;
  /** Where the workspace's memory notes went, when the archive had them. */
  workspaceMemoryAt?: string;
}

/**
 * Puts a backup back. It checks every file against the manifest first, and refuses to replace a state folder that already has
 * a log, a queue or memory unless `force` is given; with `force` the existing ones are moved to `pre-restore-<time>/`, not deleted.
 */
export function restoreBackup(archive: string, stateDir: string, opts: { force?: boolean; now?: Date; workspaceDir?: string } = {}): RestoreResult {
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
  for (const e of entries) if (e.startsWith('/') || e.split('/').includes('..')) throw new Error(`the archive holds an unsafe path (${e}); it was not restored`);
  const stage = mkdtempSync(join(tmpdir(), 'factory-restore-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', stage]);
    if (hasSpecial(stage)) throw new Error('the archive holds a link or special file; it was not restored');
    if (!existsSync(join(stage, MANIFEST))) throw new Error('the archive has no manifest, so it cannot be checked');
    const manifest = JSON.parse(readFileSync(join(stage, MANIFEST), 'utf8')) as BackupManifest;
    const listed = new Set(manifest.files.map((f) => f.path));
    for (const f of manifest.files) {
      const p = resolve(stage, f.path);
      if (relative(stage, p).startsWith('..')) throw new Error(`manifest path escapes the archive: ${f.path}`);
      if (!existsSync(p)) throw new Error(`the archive is missing ${f.path}`);
      if (sha256(p) !== f.sha256) throw new Error(`${f.path} does not match its checksum; the archive is damaged or was changed`);
    }
    const extra = listFiles(stage).filter((f) => f !== MANIFEST && !listed.has(f));
    if (extra.length > 0) throw new Error(`the archive holds files the manifest does not list (${extra[0]}); it was not restored`);

    const targets = [...DATABASES.map((n) => join(stateDir, n)), join(stateDir, 'memory'), join(stateDir, 'blobs'), join(stateDir, 'campaigns'), join(stateDir, 'tracker'), join(stateDir, 'alerts.json')];
    const occupied = targets.filter(nonEmpty);
    if (occupied.length > 0 && !opts.force) throw new Error(`${stateDir} already has ${occupied.map((p) => basename(p)).join(', ')}; restore refuses to overwrite it (use --force to move it aside first)`);
    mkdirSync(stateDir, { recursive: true });
    let movedTo: string | undefined;
    if (occupied.length > 0) {
      movedTo = join(stateDir, `pre-restore-${stamp(opts.now ?? new Date())}`);
      mkdirSync(movedTo, { recursive: true });
      for (const p of targets) {
        for (const suffix of p.endsWith('.db') ? ['', '-wal', '-shm'] : ['']) if (existsSync(p + suffix)) renameSync(p + suffix, join(movedTo, basename(p) + suffix));
      }
    } else {
      // An empty folder may still hold leftovers of a database; they would be replayed over the restored file.
      for (const p of targets) for (const suffix of ['-wal', '-shm']) rmSync(p + suffix, { force: true });
    }
    const restored: string[] = [];
    for (const name of DATABASES) {
      if (existsSync(join(stage, 'db', name))) {
        cpSync(join(stage, 'db', name), join(stateDir, name));
        restored.push(name);
      }
    }
    for (const dir of ['memory', 'blobs', 'campaigns', 'tracker']) {
      if (existsSync(join(stage, dir))) {
        cpSync(join(stage, dir), join(stateDir, dir), { recursive: true });
        restored.push(dir);
      }
    }
    if (existsSync(join(stage, 'alerts.json'))) {
      cpSync(join(stage, 'alerts.json'), join(stateDir, 'alerts.json'));
      restored.push('alerts.json');
    }
    // Evidence manifests go back where the log expects them, without replacing a newer one already there.
    if (existsSync(join(stage, 'evidence'))) {
      for (const rel of listFiles(join(stage, 'evidence'))) {
        const to = join(stateDir, 'runs', rel);
        if (existsSync(to)) continue;
        mkdirSync(dirname(to), { recursive: true });
        cpSync(join(stage, 'evidence', rel), to);
      }
      restored.push('evidence');
    }
    if (manifest.workspaceId && !existsSync(join(stateDir, 'workspace-id'))) writeFileSync(join(stateDir, 'workspace-id'), manifest.workspaceId);
    // The workspace's notes are reviewed in git there: put them back only where nothing is, otherwise beside, never over.
    let workspaceMemoryAt: string | undefined;
    if (existsSync(join(stage, 'workspace-memory'))) {
      const into = opts.workspaceDir && !nonEmpty(join(opts.workspaceDir, 'memory')) ? join(opts.workspaceDir, 'memory') : join(stateDir, 'restored-workspace-memory');
      mkdirSync(dirname(into), { recursive: true });
      cpSync(join(stage, 'workspace-memory'), into, { recursive: true });
      workspaceMemoryAt = into;
      restored.push('workspace-memory');
    }
    // A history-only archive (version 1) has the queue but not the files a running ticket reads. Those jobs are held for a
    // person; they are not silently started again and then failing on a missing file.
    const resumable = manifest.version >= 2 && (manifest.includes ?? []).includes('blobs');
    let quarantined = 0;
    if (!resumable && existsSync(join(stateDir, 'queue.db'))) {
      const q = new Database(join(stateDir, 'queue.db'));
      try {
        quarantined = q.prepare("UPDATE jobs SET status = 'held', note = ?, updated_at = ? WHERE status = 'running'").run('restored from a history-only backup: its working files were not saved. Release it to start it over.', (opts.now ?? new Date()).getTime()).changes;
      } finally {
        q.close();
      }
    }
    return { restored, movedTo, resumable, quarantined, ...(workspaceMemoryAt ? { workspaceMemoryAt } : {}) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

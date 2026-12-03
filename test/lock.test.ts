import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireServiceLock, canonicalDir, runningServe } from '../src/service/lock.js';

const child = (dir: string, holdMs: number, goAt: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--import', 'tsx', join(__dirname, 'support', 'lock-child.ts'), dir, String(holdMs), String(goAt)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.on('error', reject);
    p.on('close', () => resolve(out.trim()));
  });

describe('one serve per workspace', () => {
  it('refuses a second serve while the first holds the lock, and lets go on release', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-lock-'));
    const release = acquireServiceLock(dir);
    expect(runningServe(dir)).toBe(process.pid);
    // Even from the same process: the lock is held by the operating system, not decided by comparing pids.
    expect(() => acquireServiceLock(dir)).toThrow(/already runs this workspace/);
    release();
    expect(existsSync(join(dir, 'service.lock'))).toBe(false);
    acquireServiceLock(dir)();
  });

  it('is not fooled by a leftover note from a dead process', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-lock-'));
    writeFileSync(join(dir, 'service.lock'), '2147483646');
    expect(runningServe(dir)).toBeUndefined();
    const release = acquireServiceLock(dir);
    expect(runningServe(dir)).toBe(process.pid);
    release();
  });

  it('treats the same folder reached two ways as one workspace', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-lock-'));
    const link = `${dir}-link`;
    symlinkSync(dir, link);
    expect(canonicalDir(link)).toBe(canonicalDir(dir));
    const release = acquireServiceLock(dir);
    expect(() => acquireServiceLock(`${link}/`)).toThrow(/already runs/);
    release();
  });

  it('lets exactly one of two real processes win a race for a stale lock, every time', async () => {
    for (let round = 0; round < 3; round++) {
      const dir = mkdtempSync(join(tmpdir(), 'factory-lock-'));
      // The state the old file-based lock raced over: a note naming a process that is gone.
      writeFileSync(join(dir, 'service.lock'), '2147483646');
      const goAt = Date.now() + 2000;
      const results = await Promise.all([child(dir, 1500, goAt), child(dir, 1500, goAt)]);
      expect(results.slice().sort(), `round ${round}: ${results.join(' / ')}`).toEqual(['ACQUIRED', 'REFUSED']);
      // Both are gone now; the lock is free again.
      acquireServiceLock(dir)();
    }
  }, 60_000);
});

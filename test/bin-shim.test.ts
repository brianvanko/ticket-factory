import { spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SHIM = resolve(__dirname, '..', 'bin', 'factory');
const env = { ...process.env };
delete env.FACTORY_WORKSPACE;

describe('the factory command', () => {
  it('runs from a directory that is not the engine, by its real path', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'factory-bin-'));
    const r = spawnSync(SHIM, ['help'], { cwd, encoding: 'utf8', env });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('factory <command>');
  });

  it('runs through a symlink, as `npm link` installs it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-link-'));
    const link = join(dir, 'factory');
    symlinkSync(SHIM, link);
    const r = spawnSync(link, ['help'], { cwd: dir, encoding: 'utf8', env });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('factory <command>');
  });

  it('passes a failing exit code through', () => {
    const r = spawnSync(SHIM, ['no-such-command'], { encoding: 'utf8', env });
    expect(r.status).not.toBe(0);
  });
});

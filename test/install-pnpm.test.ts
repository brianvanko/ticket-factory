import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';

const SCRIPT = join(FACTORY_ROOT, 'scripts', 'install.sh');

/** A bin folder with fake tools, in front of the real PATH, so the installer sees a machine whose pnpm shim is broken. */
function machine(pnpmBody: string): { out: string; err: string; code: number } {
  const bin = mkdtempSync(join(tmpdir(), 'install-bin-'));
  const home = mkdtempSync(join(tmpdir(), 'install-home-'));
  const tool = (name: string, body: string): void => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool('pnpm', pnpmBody);
  tool('corepack', 'echo "corepack $*"');
  const r = spawnSync('sh', [SCRIPT, '--dry-run'], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home } });
  return { out: r.stdout, err: r.stderr, code: r.status ?? -1 };
}

describe('scripts/install.sh and a pnpm that does not run', () => {
  it('turns pnpm 10 on with corepack when the pnpm on the PATH crashes, and never prints a blank version', () => {
    // A corepack shim outside a project picks the newest pnpm, whose download can be unusable: the command exists but fails.
    const r = machine('echo "Error: Cannot find module pnpm.cjs" >&2; exit 1');
    expect(r.code).toBe(0);
    expect(r.out).toContain('would run: corepack prepare pnpm@10 --activate');
    expect(r.out).not.toMatch(/^\s+pnpm\s*$/m);
    expect(r.out).not.toContain('Cannot find module');
    // The shim is already there, so it is not enabled again (that needs write access to Node's own folder).
    expect(r.out).not.toContain('would run: corepack enable');
  });

  it('only reports the version when pnpm answers', () => {
    const r = machine('echo 10.28.2');
    expect(r.out).toContain('pnpm 10.28.2');
    expect(r.out).not.toContain('corepack prepare');
  });
});

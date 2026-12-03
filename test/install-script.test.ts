import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';

const SCRIPT = join(FACTORY_ROOT, 'scripts', 'install.sh');

function install(args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), 'install-'));
  const r = spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home, ...env } });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr, home };
}

describe('scripts/install.sh', () => {
  it('prints every step on a dry run and changes nothing in the home folder', () => {
    const r = install(['--dry-run']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Dry run: nothing will be changed\./);
    expect(r.out).toContain(`would run: git clone --depth 1 --branch main https://github.com/brianvanko/ticket-factory.git ${join(r.home, '.factory', 'engine')}`);
    expect(r.out).toContain('pnpm install --frozen-lockfile');
    expect(r.out).toContain(`would run: ln -sf ${join(r.home, '.factory', 'engine', 'bin', 'factory')} ${join(r.home, '.local', 'bin', 'factory')}`);
    expect(r.out).toContain('factory setup');
    expect(readdirSync(r.home)).toEqual([]);
  });

  it('pulls instead of cloning when the engine is already there', () => {
    const home = mkdtempSync(join(tmpdir(), 'install-'));
    mkdirSync(join(home, '.factory', 'engine', '.git'), { recursive: true });
    const r = spawnSync('sh', [SCRIPT, '--dry-run'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('git -C');
    expect(r.stdout).toContain('pull --ff-only');
    expect(r.stdout).not.toContain('git clone');
  });

  it('refuses to use a folder that is not an engine checkout', () => {
    const home = mkdtempSync(join(tmpdir(), 'install-'));
    mkdirSync(join(home, 'in-the-way'));
    writeNote(join(home, 'in-the-way', 'file.txt'));
    const r = spawnSync('sh', [SCRIPT, '--dry-run'], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: home, FACTORY_INSTALL_DIR: join(home, 'in-the-way') } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/is not a factory checkout/);
  });

  it('honours the install, link and repository settings', () => {
    const r = install(['--dry-run'], { FACTORY_INSTALL_DIR: '/tmp/x-engine', FACTORY_BIN_DIR: '/tmp/x-bin', FACTORY_REPO_URL: 'https://example.invalid/e.git', FACTORY_REF: 'v1' });
    expect(r.out).toContain('git clone --depth 1 --branch v1 https://example.invalid/e.git /tmp/x-engine');
    expect(r.out).toContain('ln -sf /tmp/x-engine/bin/factory /tmp/x-bin/factory');
  });

  it('says nothing needs to change on the PATH when the link folder is already on it', () => {
    const r = install(['--dry-run'], { FACTORY_BIN_DIR: '/usr/bin', PATH: `${process.env.PATH ?? ''}:/usr/bin` });
    expect(r.out).toMatch(/\/usr\/bin is already on your PATH\./);
  });

  it('rejects an unknown option and shows help', () => {
    expect(install(['--nope']).code).toBe(2);
    const h = install(['--help']);
    expect(h.code).toBe(0);
    expect(h.out).toMatch(/Installs the factory engine/);
    expect(h.out).toMatch(/--dry-run/);
  });

  it('is plain POSIX shell that parses, and passes shellcheck when it is installed', () => {
    expect(spawnSync('sh', ['-n', SCRIPT]).status).toBe(0);
    expect(readFileSync(SCRIPT, 'utf8').startsWith('#!/bin/sh\n')).toBe(true);
    const sc = spawnSync('shellcheck', ['-s', 'sh', SCRIPT], { encoding: 'utf8' });
    if (!sc.error) expect(sc.stdout).toBe('');
  });
});

function writeNote(file: string): void {
  spawnSync('sh', ['-c', `echo hi > '${file}'`]);
}

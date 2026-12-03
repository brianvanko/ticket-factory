import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadContext } from '../src/config.js';
import { doctorCloud } from '../src/doctor.js';

describe('the doctor and a secrets folder', () => {
  const ctx = loadContext();

  it('fails the secret files line for a token other users can read, and names no content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-secrets-'));
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, 'GITHUB_TOKEN'), 'not-a-real-token');
    chmodSync(join(dir, 'GITHUB_TOKEN'), 0o644);
    const lines = doctorCloud(ctx, { FACTORY_SECRETS_DIR: dir, ANTHROPIC_API_KEY: 'x' }, 'linux', () => true);
    const l = lines.find((x) => x.check === 'secret files');
    expect(l?.ok).toBe(false);
    expect(l?.detail).toContain('GITHUB_TOKEN');
    expect(l?.detail).toContain('chmod 600');
    expect(JSON.stringify(lines)).not.toContain('not-a-real-token');
  });

  it('has no secret files line when the files are private or no folder is set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-secrets-'));
    chmodSync(dir, 0o700);
    writeFileSync(join(dir, 'GITHUB_TOKEN'), 'x');
    chmodSync(join(dir, 'GITHUB_TOKEN'), 0o600);
    expect(doctorCloud(ctx, { FACTORY_SECRETS_DIR: dir, ANTHROPIC_API_KEY: 'x' }, 'linux', () => true).some((x) => x.check === 'secret files')).toBe(false);
    expect(doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x' }, 'linux', () => true).some((x) => x.check === 'secret files')).toBe(false);
  });
});

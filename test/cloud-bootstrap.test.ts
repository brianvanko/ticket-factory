import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';

const SCRIPT = join(FACTORY_ROOT, 'deploy', 'cloud', 'bootstrap-ubuntu.sh');
const text = readFileSync(SCRIPT, 'utf8');

describe('deploy/cloud/bootstrap-ubuntu.sh', () => {
  it('is valid bash', () => {
    const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it("installs what a native module needs to build before it installs the engine's packages", () => {
    // better-sqlite3 is compiled when no prebuilt binary fits. A fresh server has no make or compiler, so the install failed there.
    const apt = text.indexOf('apt-get install -y --no-install-recommends');
    const install = text.indexOf('pnpm install --frozen-lockfile');
    expect(apt).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(apt);
    const packages = text.slice(apt, text.indexOf('\n', apt));
    for (const pkg of ['build-essential', 'python3']) expect(packages).toContain(pkg);
  });

  it('puts node and pnpm where sudo and a login shell can find them', () => {
    // docs/cloud.md tells a person to run `sudo -u factory env ... pnpm factory doctor`. sudo resets PATH, and Node lives in its own
    // folder, so without links in /usr/local/bin that command fails with "pnpm: No such file or directory".
    for (const tool of ['node', 'npm', 'npx', 'corepack', 'pnpm']) {
      expect(text).toMatch(new RegExp(`ln -sf /usr/local/node24/bin/${tool}\\b|for [a-z]+ in [^;]*\\b${tool}\\b[^;]*; do[^\\n]*ln -sf`));
    }
    expect(text).toContain('/usr/local/bin');
    expect(text.indexOf('corepack enable')).toBeLessThan(text.indexOf('/usr/local/bin/'));
  });

  it('carries no credential', () => {
    expect(text).not.toMatch(/ghp_|sk-ant-|AKIA[0-9A-Z]{16}|password\s*=/i);
  });
});

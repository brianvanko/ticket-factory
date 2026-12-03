import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';
import type { Prompter } from '../src/prompter.js';
import type { Keychain } from '../src/secrets.js';
import { runSetup, type SetupDeps, type SetupOptions } from '../src/setup.js';
import { fixFor } from '../src/setup-real.js';

// What a person sets up on a Linux server by hand: no keychain, no Docker Desktop, and the engine's own folder as the working folder.

const noKeychain: Keychain = { get: () => undefined, set: () => undefined, remove: () => false, has: () => false };
const noPrompts = { ask: async () => '', askHidden: async () => '', confirm: async () => false } as Prompter;

function linux(over: Partial<SetupDeps> = {}): { deps: SetupDeps; lines: string[] } {
  const home = mkdtempSync(join(tmpdir(), 'setup-linux-'));
  const lines: string[] = [];
  const deps: SetupDeps = {
    say: (l) => lines.push(l),
    env: {},
    platform: 'linux',
    place: { root: FACTORY_ROOT, defaultsFile: join(home, 'defaults.yaml') },
    keychain: noKeychain,
    sources: [],
    prompter: noPrompts,
    interactive: false,
    tools: async () => [],
    cwd: home,
    gitRoot: () => null,
    isRegistered: () => false,
    runInit: async () => 0,
    finalDoctor: async () => [],
    ...over,
  };
  return { deps, lines };
}

const opts: SetupOptions = { yes: false, nonInteractive: true, figma: false };

describe('factory setup on a Linux server', () => {
  it('does not tell a machine with no keychain to use the keychain', async () => {
    const s = linux();
    await runSetup(opts, s.deps);
    const out = s.lines.join('\n');
    expect(out).not.toContain('factory secrets set');
    expect(out).toContain('FACTORY_SECRETS_DIR');
    expect(out).toMatch(/chmod 600|mode 600/);
  });

  it('does not offer to set up the engine\'s own folder as a project', async () => {
    const s = linux({ cwd: FACTORY_ROOT, gitRoot: () => FACTORY_ROOT });
    await runSetup(opts, s.deps);
    const out = s.lines.join('\n');
    expect(out).not.toContain('Run `factory init` in this folder');
    expect(out).toContain('engine');
  });
});

describe('how to fix a missing tool', () => {
  it('names the Linux steps on Linux and the Mac steps on a Mac', () => {
    const docker = fixFor('Docker', 'linux');
    expect(docker).toContain('systemctl');
    expect(docker).toContain('docker group');
    expect(docker).not.toContain('Docker Desktop');
    expect(fixFor('Docker', 'darwin')).toContain('Docker Desktop');
    expect(fixFor('Node', 'linux')).not.toContain('brew');
    expect(fixFor('Node', 'darwin')).toContain('brew');
    expect(fixFor('git', 'linux')).toContain('apt-get install git');
    expect(fixFor('git', 'darwin')).toContain('xcode-select');
    expect(fixFor('Docker Compose', 'linux')).toContain('docker-compose-plugin');
  });
});

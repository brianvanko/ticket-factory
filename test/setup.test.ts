import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';
import type { Prompter } from '../src/prompter.js';
import type { Keychain } from '../src/secrets.js';
import { neededSecrets, runSetup, type SetupDeps, type SetupOptions, type ToolResult } from '../src/setup.js';

const SECRET = 'sk-test-SECRET-value-123';

class FakeKeychain implements Keychain {
  items = new Map<string, string>();
  get = (n: string): string | undefined => this.items.get(n);
  set = (n: string, v: string): void => void this.items.set(n, v);
  remove = (n: string): boolean => this.items.delete(n);
  has = (n: string): boolean => this.items.has(n);
}

/** Answers questions from a script. Asking more than the script holds fails the test. */
function scripted(answers: { ask?: string[]; hidden?: string[]; confirm?: boolean[] }): Prompter & { asked: string[] } {
  const ask = [...(answers.ask ?? [])];
  const hidden = [...(answers.hidden ?? [])];
  const confirm = [...(answers.confirm ?? [])];
  const asked: string[] = [];
  return {
    asked,
    ask: async (q, fallback) => (asked.push(q), ask.shift() ?? fallback ?? ''),
    askHidden: async (q) => {
      asked.push(q);
      if (hidden.length === 0) throw new Error(`unexpected hidden prompt: ${q}`);
      return hidden.shift()!;
    },
    confirm: async (q, fallback) => (asked.push(q), confirm.shift() ?? fallback),
  };
}

const noPrompts = (): Prompter =>
  ({
    ask: async () => {
      throw new Error('must not ask');
    },
    askHidden: async () => {
      throw new Error('must not ask');
    },
    confirm: async () => {
      throw new Error('must not ask');
    },
  }) as Prompter;

const goodTools = async (): Promise<ToolResult[]> => [
  { name: 'Node', ok: true, detail: 'version 24.0.0', fix: '' },
  { name: 'Docker', ok: true, detail: '29.2.0', fix: '' },
];

function setup(over: Partial<SetupDeps> = {}): { deps: SetupDeps; lines: string[]; kc: FakeKeychain; defaults: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), 'setup-'));
  const defaults = join(home, 'defaults.yaml');
  const lines: string[] = [];
  const kc = new FakeKeychain();
  const deps: SetupDeps = {
    say: (l) => lines.push(l),
    env: {},
    platform: 'darwin',
    place: { root: FACTORY_ROOT, defaultsFile: defaults },
    keychain: kc,
    sources: [],
    prompter: noPrompts(),
    interactive: false,
    tools: goodTools,
    cwd: home,
    gitRoot: () => null,
    isRegistered: () => false,
    runInit: async () => 0,
    finalDoctor: async () => [],
    ...over,
  };
  return { deps, lines, kc, defaults, home };
}

const opts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ yes: false, nonInteractive: false, figma: false, ...o });
const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');

describe('which tokens are needed', () => {
  it('asks for the model key always and the rest only for the adapters in use', () => {
    expect(neededSecrets({ tracker: 'file', codehost: 'local' }, false)).toEqual(['ANTHROPIC_API_KEY']);
    expect(neededSecrets({ tracker: 'file', codehost: 'github' }, false)).toEqual(['ANTHROPIC_API_KEY', 'GITHUB_TOKEN']);
    expect(neededSecrets({ tracker: 'jira', codehost: 'github' }, true)).toEqual(['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'FIGMA_TOKEN']);
  });
});

describe('factory setup without a person to ask', () => {
  it('creates the defaults file, reports each missing token with where to get it, and never prompts', async () => {
    const s = setup();
    const code = await runSetup(opts({ nonInteractive: true }), s.deps);
    expect(code).toBe(0);
    expect(existsSync(s.defaults)).toBe(true);
    const out = s.lines.join('\n');
    expect(out).toMatch(/ANTHROPIC_API_KEY is not set\. Create a key at https:\/\/console\.anthropic\.com/);
    expect(out).toMatch(/GITHUB_TOKEN is not set\. Create a fine-grained token at https:\/\/github\.com\/settings/);
    expect(out).toMatch(/Store it with: factory secrets set GITHUB_TOKEN/);
    expect(out).toMatch(/Next: open a project folder and run `factory init`/);
  });

  it('is quiet about a token that is already in place and does not touch the defaults file again', async () => {
    const s = setup({ env: { ANTHROPIC_API_KEY: SECRET } });
    await runSetup(opts({ nonInteractive: true }), s.deps);
    const first = sha(s.defaults);
    s.lines.length = 0;
    await runSetup(opts({ nonInteractive: true }), s.deps);
    expect(sha(s.defaults)).toBe(first);
    const out = s.lines.join('\n');
    expect(out).toMatch(/ok {3}ANTHROPIC_API_KEY: found in the environment/);
    expect(out).not.toMatch(/ANTHROPIC_API_KEY is not set/);
    expect(out).toMatch(/defaults file: \//);
    expect(out).not.toContain(SECRET);
  });

  it('fails with a fix line for each missing tool', async () => {
    const s = setup({ tools: async () => [{ name: 'Docker', ok: false, detail: 'not found', fix: 'Start Docker Desktop.' }, { name: 'git', ok: true, detail: 'git version 2', fix: '' }] });
    const code = await runSetup(opts({ nonInteractive: true }), s.deps);
    expect(code).toBe(1);
    expect(s.lines.join('\n')).toMatch(/FAIL Docker: not found\n {5}Fix: Start Docker Desktop\./);
  });
});

describe('factory setup with a person to ask', () => {
  it('stores a token typed at the hidden prompt, and the value never appears in any output', async () => {
    const p = scripted({ ask: ['file'], hidden: [SECRET, SECRET + '-gh'] });
    const s = setup({ interactive: true, prompter: p });
    await runSetup(opts(), s.deps);
    expect(s.kc.items.get('ANTHROPIC_API_KEY')).toBe(SECRET);
    expect(s.kc.items.get('GITHUB_TOKEN')).toBe(SECRET + '-gh');
    const out = s.lines.join('\n') + p.asked.join('\n');
    expect(out).not.toContain(SECRET);
    expect(out).toMatch(/ANTHROPIC_API_KEY: stored in the keychain/);
  });

  it('skips a token when the person presses Enter and says how to store it later', async () => {
    const s = setup({ interactive: true, prompter: scripted({ ask: ['file'], hidden: ['', ''] }) });
    await runSetup(opts(), s.deps);
    expect(s.kc.items.size).toBe(0);
    expect(s.lines.join('\n')).toMatch(/Skipped\. Store it later with: factory secrets set ANTHROPIC_API_KEY/);
  });

  it('writes the Jira choice into the defaults file and then asks for the Jira tokens', async () => {
    const p = scripted({ ask: ['jira', 'https://team.atlassian.net/', 'proj'], hidden: ['k1', 'k2', 'k3', 'k4'] });
    const s = setup({ interactive: true, prompter: p });
    await runSetup(opts(), s.deps);
    const text = readFileSync(s.defaults, 'utf8');
    expect(text).toMatch(/tracker: jira/);
    expect(text).toMatch(/jiraBaseUrl: https:\/\/team\.atlassian\.net\n/);
    expect(text).toMatch(/jiraProject: PROJ/);
    expect([...s.kc.items.keys()].sort()).toEqual(['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_EMAIL']);
    expect(s.lines.join('\n')).not.toMatch(/k[1-4]\b.*stored/);
  });

  it('keeps the tracker when the answer is neither file nor jira', async () => {
    const s = setup({ interactive: true, prompter: scripted({ ask: ['carrier pigeon'], hidden: ['', ''] }) });
    await runSetup(opts(), s.deps);
    expect(s.lines.join('\n')).toMatch(/"carrier pigeon" is not file or jira, so the tracker stays file/);
  });

  it('explains how to supply a token on a machine with no keychain, and keeps nothing', async () => {
    const s = setup({ interactive: true, platform: 'linux', prompter: scripted({ ask: ['file'] }) });
    await runSetup(opts(), s.deps);
    expect(s.kc.items.size).toBe(0);
    expect(s.lines.join('\n')).toMatch(/This machine has no keychain\. Set ANTHROPIC_API_KEY in the environment/);
  });

  it('with --yes keeps the defaults, asks no question that has one, and never runs init by itself', async () => {
    let inits = 0;
    const p = scripted({ hidden: ['', ''] });
    const s = setup({ interactive: true, prompter: p, gitRoot: () => '/some/repo', runInit: async () => (inits++, 0) });
    await runSetup(opts({ yes: true }), s.deps);
    expect(inits).toBe(0);
    expect(p.asked.every((q) => /press Enter to skip/.test(q))).toBe(true);
    expect(s.lines.join('\n')).toMatch(/Run `factory init` in this folder/);
  });
});

describe('the repository you are in', () => {
  it('offers factory init, runs it only on a yes, and then points at the first ticket', async () => {
    let inits = 0;
    const base = { interactive: true, gitRoot: () => '/some/repo', runInit: async () => (inits++, 0) };
    const no = setup({ ...base, prompter: scripted({ ask: ['file'], hidden: ['', ''], confirm: [false] }) });
    await runSetup(opts(), no.deps);
    expect(inits).toBe(0);
    const yes = setup({ ...base, prompter: scripted({ ask: ['file'], hidden: ['', ''], confirm: [true] }) });
    await runSetup(opts(), yes.deps);
    expect(inits).toBe(1);
    expect(yes.lines.join('\n')).toMatch(/Next: write a ticket file/);
  });

  it('says so when the repository is already set up', async () => {
    const s = setup({ gitRoot: () => '/some/repo', isRegistered: () => true });
    await runSetup(opts({ nonInteractive: true }), s.deps);
    expect(s.lines.join('\n')).toMatch(/this repository is set up: \/some\/repo/);
  });

  it('finishes with the environment lines when a workspace applies', async () => {
    const s = setup({ finalDoctor: async () => [{ check: 'docker daemon', ok: true, detail: '29.2.0' }, { check: 'image x', ok: false, detail: 'missing' }] });
    await runSetup(opts({ nonInteractive: true }), s.deps);
    const out = s.lines.join('\n');
    expect(out).toMatch(/ok {3}docker daemon: 29\.2\.0/);
    expect(out).toMatch(/FAIL image x: missing/);
  });
});

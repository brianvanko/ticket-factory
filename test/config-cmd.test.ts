import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';
import { configEdit, configSet, configShow, configUnset, effective, leaves, readLayers, redact, targetFile, type ConfigPlace } from '../src/config-cmd.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'config-cmd-'));
const sha = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');

function place(withWorkspace = true): { place: ConfigPlace; defaults: string; ws: string } {
  const dir = tmp();
  const ws = join(dir, 'ws');
  return { place: { root: FACTORY_ROOT, defaultsFile: join(dir, 'home', 'defaults.yaml'), ...(withWorkspace ? { workspace: ws } : {}) }, defaults: join(dir, 'home', 'defaults.yaml'), ws: join(ws, 'factory.config.yaml') };
}

function lines(fn: (say: (s: string) => void) => number): { out: string; code: number } {
  const got: string[] = [];
  const code = fn((s) => got.push(s));
  return { out: got.join('\n'), code };
}

describe('showing the settings in effect', () => {
  it('says which layer set each value', () => {
    const p = place();
    configSet(p.place, 'budgets.perTicketUsd', '9', 'global');
    configSet(p.place, 'budgets.dailyUsd', '70', 'workspace');
    const { out, code } = lines((say) => configShow(p.place, { where: true }, say));
    expect(code).toBe(0);
    expect(out).toMatch(/perTicketUsd\s+9\s+your defaults/);
    expect(out).toMatch(/dailyUsd\s+70\s+workspace/);
    expect(out).toMatch(/engine default/);
  });

  it('narrows to one key or one section, and reports a name it does not know', () => {
    const p = place();
    expect(lines((say) => configShow(p.place, { key: 'budgets.perTicketUsd' }, say)).out).toMatch(/perTicketUsd/);
    expect(lines((say) => configShow(p.place, { key: 'budgets' }, say)).out).toMatch(/dailyUsd/);
    const none = lines((say) => configShow(p.place, { key: 'nothing.here' }, say));
    expect(none.code).toBe(1);
    expect(none.out).toMatch(/No setting named/);
  });

  it('prints JSON with the source when asked', () => {
    const p = place();
    configSet(p.place, 'budgets.perTicketUsd', '9', 'global');
    const rows = JSON.parse(lines((say) => configShow(p.place, { json: true, where: true, key: 'budgets' }, say)).out) as { key: string; value: unknown; from: string }[];
    expect(rows.find((r) => r.key === 'budgets.perTicketUsd')).toMatchObject({ value: 9, from: 'your defaults' });
  });

  it('hides the value of any key that looks like a credential', () => {
    expect(redact(['adapters', 'apiToken'], 'abc123')).toBe('***');
    expect(redact(['x', 'webhookSecret'], 'abc123')).toBe('***');
    expect(redact(['budgets', 'perTicketUsd'], 5)).toBe(5);
    expect(redact(['x', 'password'], '')).toBe('');
  });

  it('lists a list as one value', () => {
    expect(leaves({ a: { b: [1, 2], c: {} } })).toEqual([{ path: ['a', 'b'], value: [1, 2] }, { path: ['a', 'c'], value: {} }]);
  });
});

describe('setting and unsetting one key', () => {
  it('writes a typed value into the defaults file and creates the folder', () => {
    const p = place(false);
    const c = configSet(p.place, 'budgets.perTicketUsd', '8');
    expect(c.target).toBe('global');
    expect(existsSync(p.defaults)).toBe(true);
    expect(effective(readLayers(p.place))).toMatchObject({ budgets: { perTicketUsd: 8 } });
  });

  it('defaults to the workspace file when a workspace applies, and to the defaults file with --global', () => {
    const p = place();
    expect(targetFile(p.place).target).toBe('workspace');
    expect(targetFile(p.place, 'global').file).toBe(p.defaults);
    expect(() => targetFile(place(false).place, 'workspace')).toThrow(/no workspace applies/);
  });

  it('refuses a bad value and writes nothing', () => {
    const p = place();
    expect(() => configSet(p.place, 'budgets.perTicketUsd', 'lots', 'global')).toThrow(/perTicketUsd/);
    expect(existsSync(p.defaults)).toBe(false);
  });

  it('refuses an unknown key and writes nothing', () => {
    const p = place();
    expect(() => configSet(p.place, 'budgets.nonsense', '1', 'global')).toThrow(/not a setting the factory knows/);
    expect(existsSync(p.defaults)).toBe(false);
  });

  it('refuses names that are not plain dotted names', () => {
    const p = place();
    for (const k of ['', 'a..b', '__proto__.x', 'constructor.y']) expect(() => configSet(p.place, k, '1', 'global')).toThrow(/not a setting name/);
  });

  it('keeps the comments in the file it edits', () => {
    const p = place();
    configSet(p.place, 'budgets.perTicketUsd', '6', 'global');
    writeFileSync(p.defaults, `# my shared settings\nbudgets:\n  perTicketUsd: 6   # keep it small\n`);
    configSet(p.place, 'budgets.dailyUsd', '40', 'global');
    const text = readFileSync(p.defaults, 'utf8');
    expect(text).toContain('# my shared settings');
    expect(text).toContain('# keep it small');
    expect(text).toMatch(/dailyUsd: 40/);
  });

  it('never touches a file that does not parse', () => {
    const p = place();
    mkdirSync(dirname(p.defaults), { recursive: true });
    writeFileSync(p.defaults, 'budgets: [unclosed\n  : :');
    const before = sha(p.defaults);
    expect(() => configSet(p.place, 'budgets.perTicketUsd', '3', 'global')).toThrow(/does not parse/);
    expect(sha(p.defaults)).toBe(before);
  });

  it('never writes the engine file', () => {
    const engine = join(FACTORY_ROOT, 'factory.config.yaml');
    const before = sha(engine);
    const p = place();
    configSet(p.place, 'budgets.perTicketUsd', '4', 'global');
    configSet(p.place, 'budgets.dailyUsd', '30', 'workspace');
    configUnset(p.place, 'budgets.dailyUsd', 'workspace');
    expect(sha(engine)).toBe(before);
  });

  it('lets the value from a lower layer show again after unset', () => {
    const p = place();
    configSet(p.place, 'budgets.perTicketUsd', '12', 'global');
    configSet(p.place, 'budgets.perTicketUsd', '3', 'workspace');
    expect((effective(readLayers(p.place)).budgets as { perTicketUsd: number }).perTicketUsd).toBe(3);
    expect(configUnset(p.place, 'budgets.perTicketUsd', 'workspace')?.after).toBe('(removed)');
    expect((effective(readLayers(p.place)).budgets as { perTicketUsd: number }).perTicketUsd).toBe(12);
    expect(configUnset(p.place, 'budgets.perTicketUsd', 'workspace')).toBeNull();
  });

  it('reads a list and a boolean the way a person types them', () => {
    const p = place();
    configSet(p.place, 'adapters.jiraOwners', '[abc, def]', 'global');
    expect((effective(readLayers(p.place)).adapters as { jiraOwners: string[] }).jiraOwners).toEqual(['abc', 'def']);
  });
});

describe('editing in an editor', () => {
  it('opens the right file, then reports whether the result is valid', () => {
    const p = place(false);
    const opened: string[] = [];
    const ok = lines((say) => configEdit(p.place, undefined, { EDITOR: 'myeditor --wait' }, say, (cmd, args) => (opened.push(cmd, ...args), 0)));
    expect(opened).toEqual(['myeditor', '--wait', p.defaults]);
    expect(existsSync(p.defaults)).toBe(true);
    expect(ok.out).toMatch(/is valid/);
    const bad = lines((say) => configEdit(p.place, undefined, { EDITOR: 'x' }, say, (_c, args) => (writeFileSync(args[0]!, 'budgets:\n  perTicketUsd: lots\n'), 0)));
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/no longer gives valid settings/);
  });

  it('leaves the file alone when the editor fails', () => {
    const p = place(false);
    const r = lines((say) => configEdit(p.place, undefined, { EDITOR: 'x' }, say, () => 3));
    expect(r.code).toBe(3);
    expect(r.out).toMatch(/left as it is/);
  });
});

describe('the command line', () => {
  it('shows where a value came from, with a switch that does not swallow the key', () => {
    const home = tmp();
    const defaults = join(home, 'defaults.yaml');
    writeFileSync(defaults, 'budgets:\n  perTicketUsd: 11\n');
    const r = spawnSync(join(FACTORY_ROOT, 'node_modules', '.bin', 'tsx'), [join(FACTORY_ROOT, 'src', 'cli.ts'), 'config', 'show', '--where', 'budgets'], {
      cwd: home,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: home, FACTORY_HOME: home, FACTORY_DEFAULTS: defaults, FACTORY_WORKSPACE: '' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/perTicketUsd\s+11\s+your defaults/);
    expect(r.stdout).not.toMatch(/models/);
  });
});

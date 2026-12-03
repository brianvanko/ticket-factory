import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadContext } from '../src/config.js';
import { deepMerge, readDefaults } from '../src/defaults.js';
import { initWorkspace } from '../src/workspace.js';

const saved = process.env.FACTORY_DEFAULTS;
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_DEFAULTS;
  else process.env.FACTORY_DEFAULTS = saved;
});

describe('shared defaults', () => {
  it('merges objects key by key and lets a higher layer replace values and lists', () => {
    expect(deepMerge({ a: { x: 1, y: 2 }, l: [1, 2] }, { a: { y: 3 }, l: [9] })).toEqual({ a: { x: 1, y: 3 }, l: [9] });
    expect(deepMerge({ a: 1 }, undefined)).toEqual({ a: 1 });
  });

  it('reads no file as empty and refuses a file that is not a mapping', () => {
    const dir = mkdtempSync(join(tmpdir(), 'defaults-'));
    expect(readDefaults(join(dir, 'missing.yaml'))).toEqual({});
    writeFileSync(join(dir, 'bad.yaml'), '- just\n- a list\n');
    expect(() => readDefaults(join(dir, 'bad.yaml'))).toThrow(/must be a YAML mapping/);
  });

  it('a new workspace takes the shared defaults and overrides only what it states', () => {
    const dir = mkdtempSync(join(tmpdir(), 'defaults-ws-'));
    const shared = join(dir, 'defaults.yaml');
    writeFileSync(shared, 'budgets: { perTicketUsd: 9 }\nmodels: { coder: claude-sonnet-5-5 }\n');
    process.env.FACTORY_DEFAULTS = shared;
    const ws = initWorkspace(join(dir, 'ws'));
    expect(loadContext({ workspace: ws }).config.budgets.perTicketUsd).toBe(9);
    writeFileSync(join(ws, 'factory.config.yaml'), 'budgets: { perTicketUsd: 2 }\n');
    const c = loadContext({ workspace: ws }).config;
    expect(c.budgets.perTicketUsd).toBe(2);
    expect(c.budgets.dailyUsd).toBeGreaterThan(0); // still from the engine's defaults
  });
});

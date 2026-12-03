import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadContext } from '../src/config.js';
import { caseContext } from '../src/backtest/harness.js';
import { initWorkspace } from '../src/workspace.js';

const saved = process.env.FACTORY_DEFAULTS;
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_DEFAULTS;
  else process.env.FACTORY_DEFAULTS = saved;
});

describe('the context a backtest case runs in', () => {
  it('is in the same workspace as the run, so its settings and stack files are the workspace\'s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'backtest-ctx-'));
    process.env.FACTORY_DEFAULTS = join(dir, 'none.yaml');
    const ws = initWorkspace(join(dir, 'ws'));
    writeFileSync(join(ws, 'factory.config.yaml'), 'budgets: { perTicketUsd: 7 }\n');
    const root = loadContext({ workspace: ws });
    const ctx = caseContext(root, join(dir, 'state'));
    expect(ctx.paths.workspace).toBe(root.paths.workspace);
    expect(ctx.config.budgets.perTicketUsd).toBe(7);
    // It is still isolated: a private state folder, and no real code host or tracker.
    expect(ctx.paths.state).toBe(join(dir, 'state'));
    expect(ctx.config.adapters.tracker).toBe('file');
    expect(ctx.config.adapters.codehost).toBe('local');
  });
});

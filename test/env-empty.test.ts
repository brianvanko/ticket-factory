import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadContext } from '../src/config.js';
import { envOr } from '../src/util/env.js';
import { factoryHome } from '../src/service/halt.js';
import { initWorkspace } from '../src/workspace.js';

const VARS = ['FACTORY_STATE_DIR', 'FACTORY_CACHE_DIR', 'FACTORY_SEALED_DIR', 'FACTORY_SERVICE_MAP', 'FACTORY_HOME', 'FACTORY_WORKSPACE'] as const;
const saved: Record<string, string | undefined> = {};
for (const v of VARS) saved[v] = process.env[v];
afterEach(() => {
  for (const v of VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

describe('an empty environment variable counts as unset', () => {
  it('envOr treats empty and whitespace as missing', () => {
    expect(envOr('X', { X: '' })).toBeUndefined();
    expect(envOr('X', { X: '   ' })).toBeUndefined();
    expect(envOr('X', {})).toBeUndefined();
    expect(envOr('X', { X: ' /tmp/a ' })).toBe('/tmp/a');
  });

  it('FACTORY_HOME= falls back to the default instead of the current folder', () => {
    process.env.FACTORY_HOME = '';
    expect(factoryHome()).not.toBe('');
    expect(resolve(factoryHome())).not.toBe(resolve('.'));
    expect(factoryHome().endsWith('.factory')).toBe(true);
  });

  it('empty state, cache, sealed and service-map variables use the normal places', () => {
    const dir = mkdtempSync(join(tmpdir(), 'env-empty-'));
    const ws = initWorkspace(join(dir, 'ws'));
    for (const v of ['FACTORY_STATE_DIR', 'FACTORY_CACHE_DIR', 'FACTORY_SEALED_DIR', 'FACTORY_SERVICE_MAP']) process.env[v] = '';
    const ctx = loadContext({ workspace: ws });
    expect(ctx.paths.state).toBe(join(ws, '.factory'));
    expect(ctx.paths.cache).toBe(join(ws, '.factory', 'cache'));
    expect(ctx.paths.sealed).toBe(join(ws, 'sealed', 'cases'));
  });
});

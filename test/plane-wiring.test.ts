import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { gateConfigFlagsFor } from '../src/verify/gate-config-read.js';
import { passedPostgresRun } from '../src/verify/postgres-outcome.js';
import { collectedFrom } from '../src/verify/test-run.js';

describe('a real-Postgres run that exited 0', () => {
  const check = { id: 'P1', passed: true, note: undefined as string | undefined };

  it('is flagged, never counted as a pass, when every test was skipped or nothing was collected', () => {
    const skipped = passedPostgresRun(check, 'api', '12 skipped in 0.3s');
    expect(skipped.flags).toHaveLength(1);
    expect(skipped.flags[0]).toMatchObject({ kind: 'postgres-not-run', repo: 'api' });
    expect(skipped.check.note).toBe('12 test(s) skipped');
    const none = passedPostgresRun(check, 'api', 'no tests ran in 0.01s');
    expect(none.flags[0]).toMatchObject({ kind: 'postgres-not-run' });
    expect(none.check.note).toBeUndefined();
  });

  it('keeps a real pass unflagged, noting any skipped tests', () => {
    const ran = passedPostgresRun(check, 'api', '4 passed, 1 skipped in 2s');
    expect(ran.flags).toEqual([]);
    expect(ran.check.note).toBe('1 test(s) skipped');
    expect(passedPostgresRun(check, 'api', '5 passed in 2s')).toEqual({ check, flags: [] });
  });

  it('leaves a summary it cannot read as it was: no flag', () => {
    expect(passedPostgresRun(check, 'api', 'something else entirely').flags).toEqual([]);
  });
});

describe('whether the runner ran a changed test file', () => {
  it('says nothing was learned when the output cannot be read per file or the candidate never ran', () => {
    expect(collectedFrom('unknown', true)).toBeNull();
    expect(collectedFrom('passed', false)).toBeNull();
    expect(collectedFrom(undefined, false)).toBeNull();
  });

  it('says not collected only when a readable output does not show the file, or shows it as not run', () => {
    expect(collectedFrom(undefined, true)).toBe(false);
    expect(collectedFrom('not-run', true)).toBe(false);
  });

  it('says collected for a file the runner ran, whatever the result', () => {
    for (const o of ['passed', 'failed', 'errored'] as const) expect(collectedFrom(o, true)).toBe(true);
  });
});

const sh = (dir: string, ...a: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
function repoWith(before: Record<string, string>, after: Record<string, string | null>) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-wire-'));
  sh(dir, 'init', '-q');
  const put = (files: Record<string, string | null>) => {
    for (const [p, c] of Object.entries(files)) {
      if (c === null) {
        execFileSync('rm', ['-f', join(dir, p)]);
        continue;
      }
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
  };
  put(before);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  const base = sh(dir, 'rev-parse', 'HEAD').trim();
  put(after);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'head');
  const head = sh(dir, 'rev-parse', 'HEAD').trim();
  const files = sh(dir, 'diff', '--name-status', '--no-renames', base, head)
    .split('\n')
    .filter(Boolean)
    .map((l) => ({ status: l.split('\t')[0]!, path: l.split('\t')[1]! }));
  return { dir, base, head, files };
}
const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: 'x', scripts }, null, 2) + '\n';

describe('edits to what the checks run, read from the commits', () => {
  it('flags a changed or removed gate script in a package.json, and not a new one', async () => {
    const changed = repoWith({ 'package.json': pkg({ test: 'vitest run' }) }, { 'package.json': pkg({ test: 'true' }) });
    const f = await gateConfigFlagsFor('web', changed.dir, changed.base, changed.head, changed.files);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ kind: 'gate-config-changed', repo: 'web', file: 'package.json' });

    const added = repoWith({ 'package.json': pkg({ build: 'tsc' }) }, { 'package.json': pkg({ build: 'tsc', test: 'vitest run' }) });
    expect(await gateConfigFlagsFor('web', added.dir, added.base, added.head, added.files)).toEqual([]);

    const removed = repoWith({ 'sub/package.json': pkg({ test: 'vitest run' }) }, { 'sub/package.json': pkg({}) });
    expect((await gateConfigFlagsFor('web', removed.dir, removed.base, removed.head, removed.files))[0]).toMatchObject({ file: 'sub/package.json' });
  });

  it('flags a test runner config file, and a shared config only when the diff touches test settings', async () => {
    const vitest = repoWith({ 'vitest.config.ts': 'export default { test: { include: ["src/**/*.test.ts"] } }\n' }, { 'vitest.config.ts': 'export default { test: { include: [] } }\n' });
    expect((await gateConfigFlagsFor('web', vitest.dir, vitest.base, vitest.head, vitest.files))[0]).toMatchObject({ kind: 'gate-config-changed', file: 'vitest.config.ts' });

    const dep = repoWith({ 'pyproject.toml': '[project]\nname = "a"\n' }, { 'pyproject.toml': '[project]\nname = "a"\nversion = "2"\n' });
    expect(await gateConfigFlagsFor('api', dep.dir, dep.base, dep.head, dep.files)).toEqual([]);

    const pytest = repoWith({ 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n' }, { 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = []\n' });
    expect((await gateConfigFlagsFor('api', pytest.dir, pytest.base, pytest.head, pytest.files))[0]).toMatchObject({ file: 'pyproject.toml' });
  });

  it('flags nothing for a change to ordinary source files', async () => {
    const r = repoWith({ 'src/a.ts': 'export const a = 1;\n' }, { 'src/a.ts': 'export const a = 2;\n' });
    expect(await gateConfigFlagsFor('web', r.dir, r.base, r.head, r.files)).toEqual([]);
  });

  it('does not fail on a package.json it cannot parse', async () => {
    const r = repoWith({ 'package.json': pkg({ test: 'vitest run' }) }, { 'package.json': '{ not json' });
    const f = await gateConfigFlagsFor('web', r.dir, r.base, r.head, r.files);
    // The after side counts as absent, so the existing gate script reads as removed.
    expect(f[0]).toMatchObject({ kind: 'gate-config-changed' });
  });
});

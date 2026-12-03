import { describe, expect, it } from 'vitest';
import { decideGate } from '../src/verify/evidence.js';
import { GATE_CONFIG_FLAG, gateConfigChanges } from '../src/verify/gate-config.js';

const pkg = (scripts: Record<string, string>) => ({ name: 'x', scripts });
const pair = (before: Record<string, string> | null, after: Record<string, string> | null) => ({ repo: 'api', path: 'package.json', before: before ? pkg(before) : null, after: after ? pkg(after) : null });

describe('a patch that changes what the checks run', () => {
  it('flags a test, lint, build, typecheck or check script that was changed or removed', () => {
    const flags = gateConfigChanges([], [pair({ test: 'vitest run', lint: 'eslint .', build: 'tsc', typecheck: 'tsc --noEmit', check: 'pnpm lint', start: 'node a.js' }, { test: 'true', lint: 'eslint .', build: 'tsc -p other.json', start: 'node b.js' })]);
    expect(flags.map((f) => f.detail)).toEqual([
      'The change edits the "test" script in package.json which controls what the checks run; read that part of the diff first.',
      'The change edits the "build" script in package.json which controls what the checks run; read that part of the diff first.',
      'The change edits the "typecheck" script in package.json (it was removed) which controls what the checks run; read that part of the diff first.',
      'The change edits the "check" script in package.json (it was removed) which controls what the checks run; read that part of the diff first.',
    ]);
    expect(flags.every((f) => f.kind === GATE_CONFIG_FLAG && f.repo === 'api' && f.file === 'package.json')).toBe(true);
  });

  it('does not flag a new script, an unrelated script or an unchanged manifest', () => {
    expect(gateConfigChanges([], [pair({ start: 'a' }, { start: 'b', test: 'vitest run' })])).toEqual([]);
    expect(gateConfigChanges([], [pair({ test: 'vitest run' }, { test: 'vitest run' })])).toEqual([]);
    expect(gateConfigChanges([], [pair(null, { test: 'vitest run' })])).toEqual([]);
  });

  it('flags a changed test config file wherever it sits in the repo', () => {
    const files = ['vitest.config.ts', 'apps/web/jest.config.js', 'playwright.config.mts', 'pytest.ini', 'tox.ini', 'tests/conftest.py'].map((path) => ({ repo: 'web', path }));
    const flags = gateConfigChanges(files, []);
    expect(flags.map((f) => f.file)).toEqual(files.map((f) => f.path));
    expect(flags[0]!.detail).toBe('The change edits vitest.config.ts which controls what the checks run; read that part of the diff first.');
  });

  it('does not flag ordinary source or unrelated files', () => {
    expect(gateConfigChanges([{ path: 'src/a.ts' }, { path: 'README.md' }, { path: 'src/vitest.config.helper.ts' }, { path: 'pytest.ini.bak' }], [])).toEqual([]);
  });

  it('reads the shared config files only when the diff touches the test or include settings', () => {
    const hunk = (body: string) => `--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n${body}\n`;
    expect(gateConfigChanges([{ path: 'setup.cfg', patch: hunk(' [tool:pytest]\n-addopts = -q\n+addopts = --co') }], []).map((f) => f.detail)).toEqual(['The change edits the [tool:pytest] section of setup.cfg which controls what the checks run; read that part of the diff first.']);
    expect(gateConfigChanges([{ path: 'setup.cfg', patch: hunk('-version = 1\n+version = 2') }], [])).toEqual([]);
    expect(gateConfigChanges([{ path: 'pyproject.toml', patch: hunk(' [tool.pytest.ini_options]\n-testpaths = ["tests"]\n+testpaths = []') }], [])).toHaveLength(1);
    expect(gateConfigChanges([{ path: 'pyproject.toml', patch: hunk('-name = "a"\n+name = "b"') }], [])).toEqual([]);
    expect(gateConfigChanges([{ path: 'tsconfig.build.json', patch: hunk('-  "include": ["src"]\n+  "include": []') }], [])).toHaveLength(1);
    expect(gateConfigChanges([{ path: 'tsconfig.json', patch: hunk('-  "strict": false\n+  "strict": true') }], [])).toEqual([]);
    // Without the diff text the shared files cannot be judged, so they are left alone.
    expect(gateConfigChanges([{ path: 'setup.cfg' }, { path: 'pyproject.toml' }, { path: 'tsconfig.json' }], [])).toEqual([]);
  });

  it('flags the gate and never fails it', () => {
    const flags = gateConfigChanges([], [pair({ test: 'vitest run' }, { test: 'exit 0' })]);
    const gate = decideGate({
      plan: { kind: 'chore', targetLevel: 'L1', doneMeans: 'x', repro: undefined },
      levels: [
        { level: 'L0', status: 'passed', checks: [] },
        { level: 'L1', status: 'passed', checks: [{ id: 'L1:api:unit', repo: 'api', command: 'x', exitCode: 0, passed: true, durationMs: 1 }] },
      ],
      repro: { grade: 'R0', detail: '', failedOnBase: null, passedOnCandidate: null },
      sealed: { status: 'did_not_run', total: 0, passed: 0, failedCases: [], notApplicable: true },
      flags,
    });
    expect(gate.gate).toBe('flagged');
    expect(gate.reasons.join(' ')).toContain('gate-config-changed');
  });
});

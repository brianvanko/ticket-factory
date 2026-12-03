import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFixtures, variantPatch } from '../fixtures/build-fixtures.js';
import { detectRepo, GO_TEST_FILES } from '../src/onboard.js';

const FIXTURES = resolve(__dirname, '../fixtures');

describe('the Python and Go fixture repos', () => {
  it('are detected the way `factory onboard` would propose them', () => {
    const py = detectRepo(join(FIXTURES, 'pylib'));
    expect(py).toMatchObject({ ecosystem: 'python', toolchain: 'python', hasTests: true });
    expect(py.commands.l1).toBe('python -m pytest -q -p no:cacheprovider');
    expect(py.commands.testFiles).toContain('pytest');
    const go = detectRepo(join(FIXTURES, 'golib'));
    expect(go).toMatchObject({ ecosystem: 'go', toolchain: 'go', hasTests: true });
    expect(go.commands.testFiles).toBe(GO_TEST_FILES);
  });

  it('build with a buggy main and a fixed branch for each language, and patches that touch only their own repo', () => {
    const out = mkdtempSync(join(tmpdir(), 'eco-'));
    buildFixtures(out);
    const py = variantPatch(out, 'pylib', 'py-human-fix')!;
    expect(py).toContain('cents * (100 - percent) // 100');
    expect(py).toContain('tests/test_discount.py');
    const go = variantPatch(out, 'golib', 'go-human-fix')!;
    expect(go).toContain('cents * (100 - percent) / 100');
    expect(variantPatch(out, 'pylib', 'go-human-fix')).toBeNull();
    expect(variantPatch(out, 'api', 'py-human-fix')).toBeNull();
    // A noop changes a comment and nothing else.
    expect(variantPatch(out, 'golib', 'go-noop')).not.toMatch(/^\+\s+return/m);
  });
});

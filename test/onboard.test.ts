import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { isConfigured, NOT_CONFIGURED } from '../src/verify/ladder.js';
import { addToServiceMap, detectRepo, serviceMapEntry } from '../src/onboard.js';
import { ServiceMapSchema } from '../src/config.js';

const repo = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'onb-'));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  return dir;
};

describe('detectRepo', () => {
  it('reads a pnpm project: lockfile picks the manager, scripts pick the checks', () => {
    const d = detectRepo(repo({ 'package.json': JSON.stringify({ scripts: { typecheck: 'tsc', lint: 'eslint .', test: 'vitest run' } }), 'pnpm-lock.yaml': '' }), 'app');
    expect(d).toMatchObject({ ecosystem: 'node', name: 'app', hasTests: true });
    expect(d.toolchain).toBeUndefined();
    expect(d.commands.install).toBe('pnpm install --frozen-lockfile');
    expect(d.commands.l0).toBe('pnpm run typecheck && pnpm run lint');
    expect(d.commands.l1).toBe('pnpm test');
  });

  it('says so when a Node repo has no tests, no static scripts or no lockfile', () => {
    const d = detectRepo(repo({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }));
    expect(d.hasTests).toBe(false);
    expect(d.notes.join(' ')).toMatch(/No test script/);
    expect(d.notes.join(' ')).toMatch(/level 0 checks nothing/);
    expect(d.notes.join(' ')).toMatch(/No lockfile/);
  });

  it('writes "not configured" for a check the repo does not have, never a command that exits 0', () => {
    const none = detectRepo(repo({ 'package.json': JSON.stringify({ name: 'x' }), 'pnpm-lock.yaml': '' }));
    expect(none.commands.l0).toBe(NOT_CONFIGURED);
    expect(none.commands.l1).toBe(NOT_CONFIGURED);
    expect(none.commands.testFiles).toBe(NOT_CONFIGURED);
    expect(isConfigured(none.commands.l0)).toBe(false);
    const py = detectRepo(repo({ 'requirements.txt': 'flask\n', 'app.py': '' }));
    expect(py.commands.l1).toBe(NOT_CONFIGURED);
    // A repo that does have them keeps real commands.
    const full = detectRepo(repo({ 'package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'vitest run' } }), 'pnpm-lock.yaml': '' }));
    expect(isConfigured(full.commands.l0) && isConfigured(full.commands.l1)).toBe(true);
  });

  it('reads Python, Go and Rust repos and gives each its toolchain', () => {
    const py = detectRepo(repo({ 'requirements.txt': 'pytest\n', 'tests/test_a.py': '' }));
    expect(py).toMatchObject({ ecosystem: 'python', toolchain: 'python', hasTests: true });
    expect(py.commands.l1).toContain('pytest');
    const go = detectRepo(repo({ 'go.mod': 'module x\n', 'a_test.go': 'package x\n' }));
    expect(go).toMatchObject({ ecosystem: 'go', toolchain: 'go', hasTests: true });
    expect(go.commands.l1).toBe('go test ./...');
    const rs = detectRepo(repo({ 'Cargo.toml': '[package]\nname="x"\n', 'src/lib.rs': '' }));
    expect(rs).toMatchObject({ ecosystem: 'rust', toolchain: 'rust' });
  });

  it('does not guess about a language it does not know', () => {
    const d = detectRepo(repo({ 'pom.xml': '<project/>' }));
    expect(d.ecosystem).toBe('unknown');
    expect(d.notes.join(' ')).toContain('Supported so far');
  });
});

describe('a React component library', () => {
  const next = (extra: Record<string, string> = {}) =>
    repo({ 'package.json': JSON.stringify({ dependencies: { next: '15', react: '19' }, scripts: { test: 'vitest run', 'build-storybook': 'storybook build' } }), 'pnpm-lock.yaml': '', 'components/ui/button.tsx': 'export function Button(){return null}', 'components.json': '{}', '.storybook/main.ts': '', ...extra });

  it('is found, with the Storybook build as the design comparison', () => {
    const d = detectRepo(next(), 'web');
    expect(d.ui).toEqual({ componentDirs: ['components'], visual: { build: 'pnpm run build-storybook', outDir: 'storybook-static' } });
    expect(d.notes.join(' ')).toMatch(/shadcn is configured/);
  });

  it('goes into a service-map entry the schema accepts', () => {
    const dir = next();
    const entry = serviceMapEntry(detectRepo(dir, 'web'), dir, join(dir, '..'));
    expect(ServiceMapSchema.parse({ repos: { web: entry } }).repos.web!.ui?.visual?.build).toBe('pnpm run build-storybook');
  });

  it('warns when stories are required but Storybook is missing, and ignores a non-UI repo', () => {
    const noStories = detectRepo(repo({ 'package.json': JSON.stringify({ dependencies: { react: '19' } }), 'components/a.tsx': '' }), 'web');
    expect(noStories.ui?.visual).toBeUndefined();
    expect(noStories.notes.join(' ')).toMatch(/No \.storybook folder/);
    expect(detectRepo(repo({ 'package.json': JSON.stringify({ dependencies: { express: '4' } }) }), 'api').ui).toBeUndefined();
  });
});

describe('service map entry', () => {
  it('produces an entry the service-map schema accepts, with no stack and a relative path', () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-'));
    const dir = repo({ 'go.mod': 'module x\n', 'a_test.go': '' });
    const entry = serviceMapEntry({ ...detectRepo(dir, 'svc'), defaultBranch: 'main' }, dir, ws);
    expect(String(entry.path)).toMatch(/^\.\.?\//);
    const parsed = ServiceMapSchema.parse({ repos: { svc: entry } });
    expect(parsed.repos.svc!.stack).toBeUndefined();
    expect(parsed.repos.svc!.toolchain).toBe('go');
  });

  it('adds to a service map without losing its comments, and refuses a repo that is already there', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'sm-')), 'service-map.yaml');
    writeFileSync(file, '# my workspace\nrepos: {}\n#  example: ...\n');
    const dir = repo({ 'requirements.txt': 'pytest\n', 'tests/test_a.py': '' });
    const entry = serviceMapEntry(detectRepo(dir, 'svc'), dir, join(file, '..'));
    addToServiceMap(file, 'svc', entry);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('# my workspace');
    expect(Object.keys(ServiceMapSchema.parse(parse(text)).repos)).toEqual(['svc']);
    expect(() => addToServiceMap(file, 'svc', entry)).toThrow(/already in/);
  });
});

import { describe, expect, it } from 'vitest';
import { GUARD_NAME, parseUnused, removableFlags, unusedCounts, unusedFlags, type UnusedRun } from '../src/verify/unused.js';

/** What knip 5 printed for a small project with an orphan file, two unused packages, one unlisted import and an unused guard-like export. */
const KNIP_REAL = JSON.stringify({
  issues: [
    { file: 'src/orphan.ts', binaries: [], dependencies: [], devDependencies: [], duplicates: [], exports: [], files: [{ name: 'src/orphan.ts' }], types: [], unlisted: [], unresolved: [] },
    { file: 'package.json', binaries: [], dependencies: [{ name: 'is-odd', line: 6, col: 37, pos: 119 }], devDependencies: [{ name: 'left-pad', line: 7, col: 48, pos: 186 }], duplicates: [], exports: [], files: [], types: [], unlisted: [], unresolved: [] },
    { file: 'src/index.ts', binaries: [], dependencies: [], devDependencies: [], duplicates: [], exports: [], files: [], types: [], unlisted: [{ name: 'chalk', line: 2, col: 19, pos: 39 }], unresolved: [] },
    { file: 'src/used.ts', binaries: [], dependencies: [], devDependencies: [], duplicates: [], exports: [{ name: 'validateToken', line: 2, col: 14, pos: 42 }], files: [], types: [{ name: 'Unused', line: 3, col: 13, pos: 99 }], unlisted: [], unresolved: [] },
  ],
});

const ok = (collected: string): UnusedRun => ({ exitCode: 0, timedOut: false, tail: '', collected });
const report = (o: { files?: string[]; deps?: string[]; unlisted?: string[]; exports?: string[] }): string =>
  JSON.stringify({
    issues: [
      ...(o.files ?? []).map((f) => ({ file: f, files: [{ name: f }] })),
      ...(o.deps ?? []).map((d) => ({ file: 'package.json', dependencies: [{ name: d }] })),
      ...(o.unlisted ?? []).map((u) => ({ file: 'src/a.ts', unlisted: [{ name: u }] })),
      ...(o.exports ?? []).map((e) => ({ file: 'src/a.ts', exports: [{ name: e }] })),
    ],
  });
const lim = { timeoutMinutes: 10 };

describe('reading knip\'s report', () => {
  it('reads the real knip shape', () => {
    const { report: r, problem } = parseUnused(KNIP_REAL);
    expect(problem).toBeUndefined();
    expect(r).toEqual({
      files: ['src/orphan.ts'],
      dependencies: ['package.json::is-odd', 'package.json::left-pad'],
      unlisted: ['src/index.ts::chalk'],
      exports: ['src/used.ts::validateToken'],
      typeExports: 1,
      duplicates: 0,
    });
    expect(unusedCounts(r!)).toBe('1 unused file(s), 2 unused package(s), 1 unlisted import(s), 1 unused export(s), 1 unused type(s)');
  });

  it('reads an older report with files at the top level, and duplicate groups', () => {
    const { report: r } = parseUnused(JSON.stringify({ files: ['./old.ts'], issues: [{ file: 'a.ts', duplicates: [[{ name: 'x' }, { name: 'y' }]] }] }));
    expect(r?.files).toEqual(['old.ts']);
    expect(r?.duplicates).toBe(2);
  });

  it('says what is wrong with a result that is not a report', () => {
    expect(parseUnused(null).problem).toContain('no result file');
    expect(parseUnused('').problem).toContain('no result file');
    expect(parseUnused('not json').problem).toContain('no readable result file');
    expect(parseUnused('[]').problem).toContain('not a report object');
    expect(parseUnused('{"hello":1}').problem).toContain('not a knip report');
  });

  it('treats an empty issue list as a clean report, not as a failure', () => {
    expect(parseUnused('{"issues":[]}').report).toEqual({ files: [], dependencies: [], unlisted: [], exports: [], typeExports: 0, duplicates: 0 });
  });
});

describe('what the change introduced', () => {
  it('says nothing when the candidate has no more than the base', () => {
    const same = report({ files: ['src/old.ts'], deps: ['is-odd'], exports: ['validateToken'] });
    const { flags } = unusedFlags('web', ok(same), ok(same), lim);
    expect(flags).toEqual([]);
  });

  it('flags a package nothing imports that the change added or left behind', () => {
    const { flags } = unusedFlags('web', ok(report({})), ok(report({ deps: ['is-odd'] })), lim);
    expect(flags.map((f) => f.kind)).toEqual(['unused-dependency-added']);
    expect(flags[0]!.detail).toContain('is-odd (package.json)');
    expect(flags[0]!.repo).toBe('web');
  });

  it('flags an import that package.json does not list', () => {
    const { flags } = unusedFlags('web', ok(report({})), ok(report({ unlisted: ['chalk'] })), lim);
    expect(flags.map((f) => f.kind)).toEqual(['unlisted-dependency']);
    expect(flags[0]!.detail).toContain('chalk');
  });

  it('flags a new guard that is never called, and ignores an ordinary new unused export', () => {
    const { flags } = unusedFlags('web', ok(report({})), ok(report({ exports: ['requireAdmin', 'formatDate', 'validateToken'] })), lim);
    expect(flags.map((f) => f.kind)).toEqual(['auth-export-unused-added']);
    expect(flags[0]!.detail).toContain('requireAdmin');
    expect(flags[0]!.detail).toContain('validateToken');
    expect(flags[0]!.detail).not.toContain('formatDate');
  });

  it('flags a new file that nothing imports', () => {
    const { flags } = unusedFlags('web', ok(report({})), ok(report({ files: ['src/new.ts'] })), lim);
    expect(flags.map((f) => f.kind)).toEqual(['unused-file-added']);
  });

  it('does not flag what was already there, even when the report grows by something else', () => {
    const base = report({ deps: ['is-odd'], exports: ['validateToken'], files: ['src/old.ts'] });
    const cand = report({ deps: ['is-odd'], exports: ['validateToken'], files: ['src/old.ts'], unlisted: ['chalk'] });
    expect(unusedFlags('web', ok(base), ok(cand), lim).flags.map((f) => f.kind)).toEqual(['unlisted-dependency']);
  });

  it('keeps the same name in two files as two findings', () => {
    const base = report({ exports: [] });
    const cand = JSON.stringify({ issues: [{ file: 'a.ts', exports: [{ name: 'checkAuth' }] }, { file: 'b.ts', exports: [{ name: 'checkAuth' }] }] });
    expect(unusedFlags('web', ok(base), ok(cand), lim).flags[0]!.detail).toContain('2 new export(s)');
  });

  it('caps what it names and never prints an email address', () => {
    const many = Array.from({ length: 12 }, (_, i) => `pkg-${i}`);
    const { flags } = unusedFlags('web', ok(report({})), ok(report({ deps: [...many, 'someone@example.invalid'] })), lim);
    expect(flags[0]!.detail).toContain('and 5 more');
    expect(flags[0]!.detail).not.toContain('@example.invalid');
  });

  it('matches the guard names the owner listed', () => {
    for (const n of ['requireAuth', 'verifyToken', 'sessionGuard', 'hasPermission', 'roleCheck', 'isAdmin', 'csrfProtect', 'corsOptions', 'sanitizeHtml', 'escapeSql', 'validateInput']) expect(GUARD_NAME.test(n)).toBe(true);
    for (const n of ['formatDate', 'buildTable', 'parseCsv']) expect(GUARD_NAME.test(n)).toBe(false);
  });
});

describe('a run that could not finish is never "clean"', () => {
  const good = ok(report({}));
  it('flags a failed candidate command with its reason', () => {
    const { flags } = unusedFlags('web', good, { exitCode: 3, timedOut: false, tail: 'tool exploded', collected: null }, lim);
    expect(flags).toHaveLength(1);
    expect(flags[0]!.kind).toBe('unused-not-run');
    expect(flags[0]!.detail).toContain('exit 3');
    expect(flags[0]!.detail).toContain('candidate');
  });

  it('flags a timeout', () => {
    const { flags } = unusedFlags('web', good, { exitCode: 124, timedOut: true, tail: '', collected: null }, { timeoutMinutes: 7 });
    expect(flags[0]!.detail).toContain('7 minutes');
  });

  it('flags an unreadable candidate report and an unreadable base report', () => {
    expect(unusedFlags('web', good, ok('nope'), lim).flags[0]!.kind).toBe('unused-not-run');
    const b = unusedFlags('web', ok('nope'), good, lim).flags[0]!;
    expect(b.kind).toBe('unused-not-run');
    expect(b.detail).toContain('cannot be told from what was already there');
  });

  it('flags a base run that failed instead of flagging every old finding as new', () => {
    const { flags } = unusedFlags('web', { exitCode: 1, timedOut: false, tail: 'x', collected: null }, ok(report({ deps: ['is-odd'] })), lim);
    expect(flags.map((f) => f.kind)).toEqual(['unused-not-run']);
  });
});

describe('a bump for a package nothing imports', () => {
  const adv = [{ id: 'GHSA-1', package: 'is-odd', severity: 'high', title: 't' }, { id: 'GHSA-2', package: 'next', severity: 'high', title: 't' }];
  const r = (deps: string[]) => parseUnused(report({ deps }))!.report;

  it('says removal fixes it without an upgrade, when the candidate still carries the package', () => {
    const flags = removableFlags('web', adv, r(['is-odd']), r(['is-odd']));
    expect(flags).toHaveLength(1);
    expect(flags[0]!.kind).toBe('unused-dependency-removable');
    expect(flags[0]!.detail).toContain('is-odd');
    expect(flags[0]!.detail).toContain('not imported by the code');
    expect(flags[0]!.detail).toContain('removing it fixes the advisory without an upgrade');
    expect(flags[0]!.detail).not.toContain('next');
  });

  it('says nothing when the change already removed it, when the package is used, or without a report', () => {
    expect(removableFlags('web', adv, r(['is-odd']), r([]))).toEqual([]);
    expect(removableFlags('web', adv, r([]), r([]))).toEqual([]);
    expect(removableFlags('web', adv, undefined, r(['is-odd']))).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { introduced, parseSast, sastCounts, sastFlags, type SastRun } from '../src/verify/sast.js';

/** One Semgrep result in the shape `semgrep scan --json` prints (no login: the matched source is withheld). */
const result = (rule: string, path: string, line: number, severity = 'ERROR', message = 'a message from the rule') => ({
  check_id: rule,
  path,
  start: { line, col: 5, offset: 100 },
  end: { line, col: 20, offset: 115 },
  extra: { message, severity, metadata: { category: 'security', confidence: 'HIGH' }, lines: 'requires login', fingerprint: 'requires login', is_ignored: false },
});
const report = (results: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ version: '1.99.0', results, errors: [], paths: { scanned: ['app.py', 'server.js'], skipped: [] }, ...extra });
const ok = (collected: string | null): SastRun => ({ exitCode: 0, timedOut: false, tail: '', collected });
const lim = { timeoutMinutes: 10 };

describe('reading a Semgrep report', () => {
  it('reads rule, severity, file and line, and withholds the code', () => {
    const { report: r } = parseSast(report([result('python.eval', './app.py', 11), result('js.exec', 'server.js', 6, 'WARNING', 'Detected   child process')]));
    expect(r!.findings).toEqual([
      { rule: 'python.eval', severity: 'high', file: 'app.py', line: 11, message: 'a message from the rule' },
      { rule: 'js.exec', severity: 'medium', file: 'server.js', line: 6, message: 'detected child process' },
    ]);
    expect(JSON.stringify(r)).not.toContain('requires login');
  });

  it('skips a finding a person has marked ignored', () => {
    const ignored = { ...result('python.eval', 'app.py', 3), extra: { ...result('x', 'y', 1).extra, is_ignored: true } };
    expect(parseSast(report([ignored])).report!.findings).toEqual([]);
  });

  it('says what is wrong with something that is not a report, instead of reading it as clean', () => {
    expect(parseSast(null).problem).toContain('no result file');
    expect(parseSast('   ').problem).toContain('no result file');
    expect(parseSast('{not json').problem).toContain('no readable result file');
    expect(parseSast('[]').problem).toContain('not a report object');
    expect(parseSast('{"issues": []}').problem).toContain('no `results` list');
    expect(parseSast(report([], { paths: { scanned: [] } })).problem).toContain('scanned no files');
  });

  it('counts files the tool could not scan', () => {
    const r = parseSast(report([], { errors: [{ type: 'Timeout' }, { type: 'Timeout' }] })).report!;
    expect(r.errors).toBe(2);
    expect(sastCounts(r)).toContain('2 file(s) the tool could not scan');
  });
});

describe('what a change introduced', () => {
  const rep = (...r: ReturnType<typeof result>[]) => parseSast(report(r)).report!;

  it('does not count a finding that moved to another line', () => {
    expect(introduced(rep(result('r', 'a.py', 3)), rep(result('r', 'a.py', 90)))).toEqual([]);
  });

  it('counts a second finding of the same rule in the same file as new', () => {
    const added = introduced(rep(result('r', 'a.py', 3)), rep(result('r', 'a.py', 3), result('r', 'a.py', 40)));
    expect(added).toHaveLength(1);
    expect(added[0]!.line).toBe(40);
  });

  it('counts a finding in another file, or of another rule, as new, worst first', () => {
    const added = introduced(rep(result('r', 'a.py', 3)), rep(result('r', 'a.py', 3), result('low', 'b.py', 2, 'INFO'), result('r', 'b.py', 5), result('other', 'a.py', 9, 'WARNING')));
    expect(added.map((f) => `${f.rule}@${f.file}`)).toEqual(['r@b.py', 'other@a.py', 'low@b.py']);
  });

  it('is empty when the candidate has fewer findings than the base', () => {
    expect(introduced(rep(result('r', 'a.py', 3), result('s', 'a.py', 4)), rep(result('r', 'a.py', 3)))).toEqual([]);
  });
});

describe('the flags the plane gets', () => {
  it('has none when nothing was introduced', () => {
    const same = report([result('r', 'a.py', 3)]);
    expect(sastFlags('api', ok(same), ok(same), lim).flags).toEqual([]);
  });

  it('flags what the change introduced with the rule, severity and place, five at most', () => {
    const cand = report(Array.from({ length: 8 }, (_, i) => result(`rule-${i}`, `f${i}.py`, i + 1)));
    const { flags } = sastFlags('api', ok(report([])), ok(cand), lim);
    expect(flags).toHaveLength(1);
    expect(flags[0]!.kind).toBe('sast-finding-added');
    expect(flags[0]!.detail).toContain('8 finding(s)');
    expect(flags[0]!.detail).toContain('rule-0 (high) in f0.py:1');
    expect(flags[0]!.detail).toContain('and 3 more');
    expect(flags[0]!.detail).not.toContain('rule-7');
  });

  it('never prints an email address or a credential-shaped path or rule', () => {
    const cand = report([result('rule', 'secrets/who@example.com/key.py', 4)]);
    const detail = sastFlags('api', ok(report([])), ok(cand), lim).flags[0]!.detail;
    expect(detail).not.toContain('who@example.com');
  });

  it('is `sast-not-run`, never clean, when either run failed, timed out or wrote no report', () => {
    const good = ok(report([]));
    const failed: SastRun = { exitCode: 3, timedOut: false, tail: 'semgrep exploded', collected: null };
    const timedOut: SastRun = { exitCode: 0, timedOut: true, tail: '', collected: null };
    expect(sastFlags('api', good, failed, lim).flags[0]!.detail).toContain('failed on the candidate commits (exit 3)');
    expect(sastFlags('api', failed, good, lim).flags[0]!.detail).toContain('cannot be told from what was already there');
    expect(sastFlags('api', good, timedOut, lim).flags[0]!.detail).toContain('did not finish on the candidate commits in 10 minutes');
    for (const bad of [ok(null), ok('nonsense'), ok('{"issues":[]}')]) {
      const flags = sastFlags('api', good, bad, lim).flags;
      expect(flags.map((f) => f.kind)).toEqual(['sast-not-run']);
    }
  });

  it('mentions files the tool could not scan', () => {
    const cand = report([result('r', 'a.py', 1)], { errors: [{ type: 'Timeout' }] });
    expect(sastFlags('api', ok(report([])), ok(cand), lim).flags[0]!.detail).toContain('could not scan 1 file(s)');
  });
});

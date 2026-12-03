import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseOsv } from '../src/security/osv.js';
import { introduced, parseSast, sastCounts } from '../src/verify/sast.js';

/**
 * The reports in test/fixtures/scan-captures were printed by the real tools on the fixtures in fixtures/scan-samples:
 * Semgrep 1.187.0 (`semgrep scan --config p/default --json --quiet --metrics=off .`) and OSV-Scanner 2.7.1
 * (`osv-scanner scan -r --format json .`, with the folder rewritten to /src as a Docker run prints it, and each record's references and
 * long details removed to keep the file small). Everything else is as the tools printed it.
 */
const capture = (name: string): string => readFileSync(join(__dirname, 'fixtures', 'scan-captures', name), 'utf8');

describe('the real Semgrep report', () => {
  const { report, problem } = parseSast(capture('semgrep-1.187.0.json'));

  it('is read as a report', () => {
    expect(problem).toBeUndefined();
    expect(report!.errors).toBe(0);
    expect(report!.scanned).toBe(2);
  });

  it('finds the deliberate weaknesses by rule, file and line, with Semgrep severities mapped to high, medium and low', () => {
    const by = (rule: string) => report!.findings.find((f) => f.rule === rule)!;
    expect(report!.findings).toHaveLength(8);
    expect(by('python.flask.security.injection.user-eval.eval-injection')).toMatchObject({ file: 'app.py', line: 11, severity: 'high' });
    expect(by('python.lang.security.audit.eval-detected.eval-detected')).toMatchObject({ file: 'app.py', line: 11, severity: 'medium' });
    expect(by('javascript.lang.security.detect-child-process.detect-child-process')).toMatchObject({ file: 'server.js', line: 7, severity: 'high' });
    expect(by('javascript.express.security.audit.express-check-csurf-middleware-usage.express-check-csurf-middleware-usage')).toMatchObject({ severity: 'low' });
  });

  it('carries no source code: without a login Semgrep withholds it, and the reader would not copy it anyway', () => {
    expect(JSON.stringify(report)).not.toContain('requires login');
    expect(JSON.stringify(report)).not.toContain('request.args');
  });

  it('counts by severity for the log', () => {
    expect(sastCounts(report!)).toBe('8 finding(s) (5 high, 2 medium, 1 low)');
  });

  it('sees nothing introduced when the same report is the base and the candidate, and everything when the base is empty', () => {
    expect(introduced(report!, report!)).toEqual([]);
    expect(introduced({ findings: [], errors: 0 }, report!)).toHaveLength(8);
  });
});

describe('the real OSV-Scanner report', () => {
  const { advisories, problem } = parseOsv(capture('osv-scanner-2.7.1.json'));
  const pick = (pkg: string, folder = '.') => advisories!.filter((a) => a.package === pkg && a.folder === folder);

  it('is read as a report', () => {
    expect(problem).toBeUndefined();
    expect(advisories!.length).toBeGreaterThan(10);
  });

  it('lists one advisory per group, not one per record, named by its GitHub id when it has one', () => {
    const requests = pick('requests');
    expect(requests.map((a) => a.id)).toContain('GHSA-x84v-xcm2-53pg');
    expect(requests.map((a) => a.id)).not.toContain('PYSEC-2018-28');
    expect(requests.find((a) => a.id === 'GHSA-x84v-xcm2-53pg')!.aliases).toEqual(expect.arrayContaining(['PYSEC-2018-28', 'CVE-2018-18074']));
    expect(new Set(requests.map((a) => a.id)).size).toBe(requests.length);
  });

  it('reads the severity from GitHub when a record has it and from the CVSS score when it does not', () => {
    expect(pick('minimist').find((a) => a.id === 'GHSA-vh95-rmgr-6w4m')!.severity).toBe('moderate');
    expect(pick('requests').find((a) => a.id === 'GHSA-x84v-xcm2-53pg')!.severity).toBe('high');
  });

  it('never offers a git commit as the version to raise to, and picks the fix above the installed version', () => {
    for (const a of advisories!) if (a.fixedIn) expect(a.fixedIn).not.toMatch(/^[0-9a-f]{40}$/);
    expect(pick('minimist').find((a) => a.id === 'GHSA-vh95-rmgr-6w4m')!.fixedIn).toMatch(/^1\./);
  });

  it('takes the title from the summary, or from the details when a record has none', () => {
    expect(pick('minimist').find((a) => a.id === 'GHSA-vh95-rmgr-6w4m')!.title).toBe('Prototype Pollution in minimist');
    for (const a of advisories!) expect(a.title.length).toBeGreaterThan(0);
  });

  it('reports the same advisory in one folder once even when a file is listed twice (as a lock file and as resolved)', () => {
    const keys = advisories!.map((a) => `${a.folder}|${a.package}|${a.id}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('puts the lock file at the root of the scanned folder in folder "."', () => {
    expect(new Set(advisories!.map((a) => a.folder))).toEqual(new Set(['.']));
  });
});

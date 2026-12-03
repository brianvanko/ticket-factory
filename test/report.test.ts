import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeEvidenceFiles } from '../src/verify/report.js';
import { PLAN, manifest } from './helpers.js';

function bundleDir(): string {
  const out = mkdtempSync(join(tmpdir(), 'factory-test-report-'));
  const shots = join(out, 'logs', 'screenshots', 'L3-x-journeys');
  mkdirSync(shots, { recursive: true });
  for (const f of ['001-login-01-open-login.jpg', '001-login-02-fill-email.jpg', '001-login.webm', '001-login.trace.zip', '002-list-failed-full-page.jpg']) writeFileSync(join(shots, f), 'x');
  writeFileSync(join(out, 'logs', 'stack.log'), 'secret-looking log line');
  return out;
}

describe('review bundle', () => {
  const m = manifest({ ticket: PLAN.ticket, round: 0, plan: PLAN, repos: [{ name: 'api', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }], pinned: {}, outDir: '' } as never, { flags: [{ kind: 'browser-errors-seen', detail: 'saw <script>alert(1)</script>' }] });

  it('writes evidence, a page that groups each journey, and a zip of the evidence only', () => {
    const out = bundleDir();
    const saved = writeEvidenceFiles(out, m);
    const html = readFileSync(saved.html, 'utf8');
    expect(html).toContain('<h2>001-login</h2>');
    expect(html).toContain('<h2>002-list</h2>');
    expect(html).toContain('<video controls src="logs/screenshots/L3-x-journeys/001-login.webm">');
    expect(html).toContain('001-login.trace.zip');
    expect(html).toContain('Gate: <b>flagged</b>');
    // Text from the run is escaped, never injected into the page.
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(saved.zip && existsSync(saved.zip)).toBe(true);
    const names = execFileSync('unzip', ['-Z1', saved.zip!], { encoding: 'utf8' });
    expect(names).toContain('review.html');
    expect(names).toContain('001-login.webm');
    expect(names).not.toContain('stack.log');
  });
});

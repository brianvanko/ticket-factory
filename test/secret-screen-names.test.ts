import { describe, expect, it } from 'vitest';
import { findSecrets, screenAddedLines } from '../src/sandbox/secret-screen.js';

// Made-up values with the spread of characters a real secret has. None contains a placeholder word.
const V = 'q8Zk3Lm9Xv2Np7Rt5Yb1Cd4Fg6H';
const AWS_LIKE = 'wJalrXUtnFEMI/K7MDENG/bPxRf1CYz9Qw3K';
const kinds = (line: string) => findSecrets(line).map((h) => h.kind);

describe('the secret screen reads names written the way real code writes them', () => {
  const flagged = [
    `AWS_SECRET_ACCESS_KEY="${AWS_LIKE}"`,
    `DB_PASSWORD = "${V}"`,
    `GITHUB_TOKEN="${V}"`,
    `clientSecret: "${V}"`,
    `const apiToken = "${V}"`,
    `STRIPE_SECRET_KEY="${V}"`,
    `SECRET_KEY='${V}'`,
    `export const accessKey = \`${V}\``,
    `"authToken": "${V}"`,
  ];
  for (const line of flagged) {
    it(`flags ${line.split(/[=:]/)[0]!.trim()}`, () => {
      expect(kinds(line)).toContain('a secret assigned to a long literal');
    });
  }

  it('flags a Stripe style key and a bearer token', () => {
    expect(kinds(`key = "sk_live_${V}"`)).toContain('a Stripe style key');
    expect(kinds(`sk_test_${V}`)).toContain('a Stripe style key');
    expect(kinds(`Authorization: Bearer ${V}${V}`)).toContain('a bearer token');
    expect(kinds(`headers: { Authorization: \`Bearer ${V}${V}\` }`)).toContain('a bearer token');
  });

  it('keeps flagging what it flagged before', () => {
    expect(kinds(`api_key = "${V}"`)).toContain('a secret assigned to a long literal');
    expect(kinds('AKIAIOSFODNN7QWERTYU')).toContain('an AWS access key id');
  });
});

describe('the secret screen does not block ordinary work', () => {
  const clean = [
    'const tokenizer = new Tokenizer("abc")',
    'password: string',
    'const secretsList = secrets.map((s) => s.name)',
    'token = process.env.GITHUB_TOKEN',
    'GITHUB_TOKEN="${GITHUB_TOKEN}"',
    'password = "changeme"',
    'const apiKey = "<your api key>"',
    'secret: "your-secret-goes-here-please-change"',
    'Authorization: Bearer ${token}',
    'Authorization: `Bearer ${this.token}`',
    'headers["Authorization"] = "Bearer " + token',
    '    "integrity": "sha512-Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ub3BxcnN0dXZ3eHl6QUJDREVGR0g=",',
    '    "resolved": "https://registry.npmjs.org/token-types/-/token-types-5.0.1.tgz",',
    'const tokenCount = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
    'secretName: "database/credentials/production-readonly"',
    'passwordField: "/etc/app/secrets/password-file-location"',
  ];
  for (const line of clean) {
    it(`leaves alone: ${line.slice(0, 60)}`, () => {
      expect(kinds(line)).toEqual([]);
    });
  }
});

describe('screening a diff', () => {
  const hunk = (body: string, path = 'src/a.ts') => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n${body}\n`;

  it('reads an added line whose text begins with "++ " as a line, not as a file header', () => {
    expect(screenAddedLines(hunk('+++ AKIAIOSFODNN7QWERTYU'))).toEqual([{ path: 'src/a.ts', kind: 'an AWS access key id' }]);
  });

  it('keeps the right file when an added line looks like a header', () => {
    const diff = hunk('+++ b/other.txt\n+AKIAIOSFODNN7QWERTYU');
    expect(screenAddedLines(diff)).toEqual([{ path: 'src/a.ts', kind: 'an AWS access key id' }]);
  });

  it('attributes hits in later files to those files', () => {
    const diff = hunk('+ok', 'one.ts') + hunk(`+token = "${V}"`, 'two.ts');
    expect(screenAddedLines(diff)).toEqual([{ path: 'two.ts', kind: 'a secret assigned to a long literal' }]);
  });

  it('still ignores removed and context lines', () => {
    expect(screenAddedLines(hunk('-AKIAIOSFODNN7QWERTYU'))).toEqual([]);
  });
});

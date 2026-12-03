import { describe, expect, it } from 'vitest';
import { validatePatch } from '../src/sandbox/patch-validate.js';
import { findSecrets, screenAddedLines, secretRejection } from '../src/sandbox/secret-screen.js';
import { makeWorld, patchFor, sh, writeFiles } from './helpers.js';

// Every credential-shaped value below is assembled at run time from pieces, so this file holds no credential-shaped literal.
const join = (...parts: string[]): string => parts.join('');
const mixed = (n: number): string => 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC2eF4hJ6kL8nP0rS2uV4xY6'.slice(0, n);
const REAL = {
  'a private key': join('-----BEGIN ', 'RSA PRIVATE', ' KEY-----'),
  'an AWS access key id': join('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
  'a GitHub token': join('gh', 'p_', mixed(36)),
  'an Anthropic or OpenAI style key': join('sk', '-ant-', mixed(40)),
  'a Slack token': join('xo', 'xb-', '1234567890-abcdefghij'),
  'a JWT': join('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'ey', 'Jzb21ldGhpbmdlbHNl', '.', mixed(30)),
} as const;

describe('the secret-in-patch screen', () => {
  it('names the kind of every credential-shaped string it finds', () => {
    for (const [kind, value] of Object.entries(REAL)) expect(findSecrets(`const k = '${value}';`).map((h) => h.kind), kind).toContain(kind);
  });

  it('finds a database URL with a real-looking password, and a secret assigned to a long literal', () => {
    const url = join('postgres', 'ql://app:', mixed(24), '@db.internal:5432/app');
    expect(findSecrets(`DSN = "${url}"`).map((h) => h.kind)).toContain('a password in a database URL');
    expect(findSecrets(`api_key = "${mixed(32)}"`).map((h) => h.kind)).toContain('a secret assigned to a long literal');
    expect(findSecrets(`{"password": "${mixed(30)}"}`).map((h) => h.kind)).toContain('a secret assigned to a long literal');
  });

  it('does not trip on the markers the factory itself uses, on placeholders or on references to a secret held elsewhere', () => {
    const fine = [
      'DB_DSN: postgresql://postgres:factory-test@db:5432/appdb',
      'JWT_SECRET: synthetic-test-secret-not-real',
      'DB_DSN=postgresql://u:p@127.0.0.1:1/x',
      'const key = "sandbox-placeholder-not-a-key"',
      `url = "${join('postgres', 'ql://user:changeme@localhost/db')}"`,
      `url = "${join('postgres', 'ql://user:password@localhost/db')}"`,
      `url = "${join('postgres', 'ql://user:xxxx@localhost/db')}"`,
      `url = "${join('postgres', 'ql://user:example@localhost/db')}"`,
      'password = "${DB_PASSWORD_FROM_THE_ENVIRONMENT}"',
      'token = os.environ["GITHUB_TOKEN_FOR_THE_RELEASE_JOB"]',
      'secret = "paste-your-secret-here-0123456789"',
      'login: admin@example.invalid',
      'const secret = "a plain sentence about the thing in a string"',
      'password = "short"',
      `token = "${'a'.repeat(30)}"`,
    ];
    for (const line of fine) expect(findSecrets(line), line).toEqual([]);
  });

  it('screens only added lines, by file, and never repeats the text', () => {
    const value = REAL['a GitHub token'];
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      `-const old = '${value}';`,
      ` const context = '${REAL['an AWS access key id']}';`,
      "+const ok = 'nothing here';",
      'diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/b.ts',
      '+++ b/src/b.ts',
      '@@ -0,0 +1 @@',
      `+const t = '${value}';`,
    ].join('\n');
    const hits = screenAddedLines(diff);
    expect(hits).toEqual([{ path: 'src/b.ts', kind: 'a GitHub token' }]);
    const message = secretRejection(hits[0]!);
    expect(message).toContain('src/b.ts');
    expect(message).toContain('a GitHub token');
    expect(message).not.toContain(value);
    expect(message).not.toContain(mixed(20));
  });
});

describe('the screen in patch validation', () => {
  const world = makeWorld();
  const rules = { ...world.ctx.config.patch, allowedPaths: ['**'] };
  const base = sh(world.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
  const check = (patch: string) => validatePatch(world.repos.api, base, patch, rules);

  it('rejects an otherwise good patch that adds a credential-shaped string, naming the file and the kind only', async () => {
    const value = REAL['an Anthropic or OpenAI style key'];
    const patch = patchFor(world.repos.api, (d) => writeFiles(d, { 'src/order.ts': 'export const totalCents = 12999;\n', 'src/client.ts': `export const key = '${value}';\n` }));
    const v = await check(patch);
    expect(v.ok).toBe(false);
    expect(v.errors.join()).toContain('src/client.ts');
    expect(v.errors.join()).toContain('an Anthropic or OpenAI style key');
    expect(v.errors.join()).not.toContain(value);
  });

  it('accepts the same patch without it, and with a synthetic marker in its place', async () => {
    expect((await check(patchFor(world.repos.api, (d) => writeFiles(d, { 'src/order.ts': 'export const totalCents = 12999;\n' })))).ok).toBe(true);
    const synthetic = patchFor(world.repos.api, (d) => writeFiles(d, { 'src/order.ts': 'export const totalCents = 12999;\n', 'src/client.ts': "export const key = 'sandbox-placeholder-not-a-key';\n" }));
    expect((await check(synthetic)).ok).toBe(true);
  });
});

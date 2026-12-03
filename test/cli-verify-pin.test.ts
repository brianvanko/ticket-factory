import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Pins what `factory verify` and `factory republish` do before they reach Docker: the argument checks and the plan checks. They run the
 * real command line against the built-in demo workspace, so they hold before and after the verify-request construction moves out of
 * cli.ts. None of them starts a container.
 */
const root = join(__dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'cli-verify-pin-'));

function factory(...args: string[]): { code: number | null; err: string } {
  const env = { ...process.env };
  delete env.FACTORY_WORKSPACE;
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'src/cli.ts'), ...args], { cwd: root, env, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status, err: r.stderr };
}

const write = (name: string, body: unknown): string => {
  const p = join(dir, name);
  writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
  return p;
};

describe('factory verify: what it checks before it runs anything', () => {
  it('names the three ways in when given none', () => {
    const r = factory('verify');
    expect(r.code).toBe(1);
    expect(r.err).toContain('usage: factory verify <TICKET-ID> | --request <file.json> | --plan <file.json> --repo name=<base>..<head>');
  });

  it('refuses a --repo that is not name=<base-sha>..<head-sha>', () => {
    const plan = write('plan.json', {});
    for (const bad of ['notaspec', 'a=abc..def', 'a=ABCDEF1..abcdef2', 'a b=abcdef1..abcdef2', 'a=abcdef1...abcdef2']) {
      const r = factory('verify', '--plan', plan, '--repo', bad);
      expect(r.code).toBe(1);
      expect(r.err).toContain(`--repo must look like name=<base-sha>..<head-sha>, got ${bad}`);
    }
  });

  it('accepts a well-formed --repo and then judges the plan file', () => {
    const plan = write('empty-plan.json', {});
    const r = factory('verify', '--plan', plan, '--repo', 'my-app=abcdef1..abcdef2');
    expect(r.code).toBe(1);
    expect(r.err).not.toContain('--repo must look like');
  });

  it('reports a plan or request file that is missing or not JSON', () => {
    expect(factory('verify', '--plan', join(dir, 'missing.json')).err).toMatch(/ENOENT/);
    expect(factory('verify', '--request', write('broken.json', '{ not json')).err).toMatch(/JSON/);
  });

  it('judges a request file against the request schema', () => {
    const r = factory('verify', '--request', write('request.json', { ticket: 'T-1' }));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/plan|repos/);
  });
});

describe('factory republish', () => {
  it('needs a ticket id', () => {
    const r = factory('republish');
    expect(r.code).toBe(1);
    expect(r.err).toContain('usage: factory republish <TICKET-ID> [--force]');
  });
});

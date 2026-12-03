import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..');
const bin = join(root, 'bin', 'factory');
const ticket = join(root, 'fixtures', 'tickets', 'BUG-1.json');

/** Runs the real command from a folder that is not a git repository, with every user-level place pointed at a temp folder. */
function factory(args: string[], extra: NodeJS.ProcessEnv = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cli-flags-')));
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, HOME: home, FACTORY_HOME: join(home, '.factory'), FACTORY_NO_KEYCHAIN: '1', ...extra };
  delete env.FACTORY_WORKSPACE;
  const r = spawnSync('sh', [bin, ...args], { cwd: home, env, encoding: 'utf8', timeout: 90_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('the command line, as a person types it', () => {
  it('a typo in a flag is an error and never starts the real agents', () => {
    const r = factory(['run', ticket, '--runnr', 'fake:human-fix']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/unknown flag --runnr for `run`/);
    expect(r.out).not.toMatch(/Running BUG-1/);
  });

  it('--runner=value is read, so the fake runner is chosen and not the real one', () => {
    const r = factory(['run', ticket, '--runner=fake:no-such-variant']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/unknown variant "no-such-variant"/);
  });

  it('--budget=value is read and checked', () => {
    const r = factory(['run', ticket, '--runner=fake:human-fix', '--budget=-1']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/--budget must be a positive number/);
  });

  it('--workspace=dir is read', () => {
    const r = factory(['status', '--workspace=/no/such/workspace']);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/workspace folder does not exist: \/no\/such\/workspace/);
  });

  it('a switch before a path no longer swallows the path', () => {
    const r = factory(['add', '--no-check']);
    expect(r.out).toMatch(/usage: factory add/);
    const r2 = factory(['onboard', '--check', '/no/such/repo']);
    expect(r2.out).toMatch(/not a git repository root/);
  });
});

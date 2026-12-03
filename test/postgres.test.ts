import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RepoSchema } from '../src/config.js';
import { PG_DB, ThrowawayPostgres, type PostgresConfig } from '../src/verify/postgres.js';

const cfg: PostgresConfig = { image: 'postgres:16-alpine', startTimeoutSeconds: 2, timeoutMinutes: 5 };

/**
 * A stand-in `docker` on PATH. It writes every call to a file and answers from a mode file next to it: the plane runs Docker with
 * a sanitized environment, so the fake cannot be steered through variables.
 */
function fakeDocker(mode: string): { calls: () => string[][]; setMode: (m: string) => void; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  const script = `#!/bin/sh
dir="$(dirname "$0")"
echo "$*" >> "$dir/calls.log"
mode="$(cat "$dir/mode")"
case "$1" in
  network) [ "$mode" = "no-network" ] && { echo "network denied" >&2; exit 1; }; exit 0 ;;
  run) [ "$mode" = "no-image" ] && { echo "pull access denied for postgres" >&2; exit 125; }; echo abc123; exit 0 ;;
  exec)
    case "$*" in
      *pg_isready*) [ "$mode" = "never-ready" ] && exit 2; exit 0 ;;
      *psql*) [ "$mode" = "reset-fails" ] && { echo "database is being accessed" >&2; exit 1; }; exit 0 ;;
    esac ;;
esac
exit 0
`;
  writeFileSync(join(dir, 'docker'), script);
  chmodSync(join(dir, 'docker'), 0o755);
  writeFileSync(join(dir, 'mode'), mode);
  return {
    dir,
    setMode: (m) => writeFileSync(join(dir, 'mode'), m),
    calls: () => {
      try {
        return readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(' '));
      } catch {
        return [];
      }
    },
  };
}

let oldPath: string | undefined;
beforeEach(() => {
  oldPath = process.env.PATH;
});
afterEach(() => {
  process.env.PATH = oldPath;
});
const useFake = (mode: string) => {
  const f = fakeDocker(mode);
  process.env.PATH = `${f.dir}:${oldPath}`;
  return f;
};

describe('the throwaway Postgres', () => {
  it('starts on a private internal network with its data in memory, and waits for TCP, not the socket', async () => {
    const f = useFake('ok');
    const pg = new ThrowawayPostgres(cfg);
    expect(await pg.start()).toEqual({ ok: true });
    const calls = f.calls();
    expect(calls[0]!.slice(0, 4)).toEqual(['network', 'create', '--internal', pg.network]);
    const run = calls.find((c) => c[0] === 'run')!.join(' ');
    expect(run).toContain(`--network ${pg.network}`);
    expect(run).toContain('--tmpfs /var/lib/postgresql');
    expect(run).toContain('postgres:16-alpine');
    expect(run).not.toContain('-p ');
    expect(run).not.toContain('--publish');
    const ready = calls.find((c) => c.includes('pg_isready'))!;
    expect(ready).toContain('127.0.0.1');
  });

  it('says why it could not start, and never throws', async () => {
    useFake('no-image');
    const noImage = await new ThrowawayPostgres(cfg).start();
    expect(noImage.ok).toBe(false);
    expect(noImage.ok === false && noImage.reason).toContain('could not start postgres:16-alpine');
    expect(noImage.ok === false && noImage.reason).toContain('pull access denied');

    useFake('no-network');
    const noNet = await new ThrowawayPostgres(cfg).start();
    expect(noNet.ok === false && noNet.reason).toContain('private network');

    useFake('never-ready');
    const never = await new ThrowawayPostgres({ ...cfg, startTimeoutSeconds: 1 }).start();
    expect(never.ok === false && never.reason).toContain('did not accept connections within 1 seconds');
  });

  it('resets the database with one statement per -c and fails loudly if it cannot', async () => {
    const f = useFake('ok');
    const pg = new ThrowawayPostgres(cfg);
    await pg.reset();
    const psql = f.calls().find((c) => c.includes('psql'))!.join(' ');
    expect(psql).toContain('DROP DATABASE IF EXISTS');
    expect(psql).toContain(PG_DB);
    f.setMode('reset-fails');
    await expect(pg.reset()).rejects.toThrow('could not reset the throwaway database');
  });

  it('removes the database and its network, and only removes a network it made', async () => {
    const f = useFake('ok');
    const pg = new ThrowawayPostgres(cfg);
    await pg.start();
    await pg.stop();
    const stops = f.calls().filter((c) => (c[0] === 'rm') || (c[0] === 'network' && c[1] === 'rm'));
    expect(stops.map((c) => c.join(' '))).toEqual([`rm -f ${pg.host}`, `network rm ${pg.network}`]);

    const g = useFake('no-network');
    const failed = new ThrowawayPostgres(cfg);
    await failed.start();
    await failed.stop();
    expect(g.calls().some((c) => c[0] === 'network' && c[1] === 'rm')).toBe(false);
  });

  it('gives the command synthetic settings that differ per run, and keeps the password out of what is cached', () => {
    const a = new ThrowawayPostgres(cfg);
    const b = new ThrowawayPostgres(cfg);
    const env = a.env();
    expect(env.DB_BACKEND).toBe('postgresql');
    expect(env.PG_INTEGRATION_TEST).toBe('1');
    expect(env.DB_DSN).toMatch(/^postgresql:\/\/postgres:[0-9a-f]{24}@db:5432\/factory_test$/);
    expect(env.AUTH_DB_DSN).toBe(env.DB_DSN);
    expect(b.env().DB_DSN).not.toBe(env.DB_DSN);
    const fixed = ThrowawayPostgres.fixedEnv();
    expect(JSON.stringify(fixed)).not.toContain('postgres:');
    expect(Object.keys(fixed).some((k) => k.endsWith('DSN'))).toBe(false);
    expect(a.network).not.toBe(b.network);
  });
});

describe('joining a bench to the database network', () => {
  it('connects once, tolerates an already-connected container, and disconnects before the network is removed', async () => {
    const { Workbench } = await import('../src/verify/docker.js');
    const f = useFake('ok');
    const bench = new Workbench('img', mkdtempSync(join(tmpdir(), 'checkout-')), '256m');
    await bench.joinNetwork('factory-pg-test');
    await bench.joinNetwork('factory-pg-test');
    expect(f.calls().filter((c) => c[0] === 'network' && c[1] === 'connect')).toHaveLength(1);
    await bench.leaveNetwork('factory-pg-test');
    await bench.leaveNetwork('factory-pg-test');
    expect(f.calls().filter((c) => c[0] === 'network' && c[1] === 'disconnect')).toHaveLength(1);
    await bench.stop();
  });
});

describe('commands.postgres in the service map', () => {
  const base = { path: '/x', service: 'x', commands: { install: 'i', l0: 'l', l1: 'u', testFiles: 't' } };
  it('is optional', () => {
    expect(RepoSchema.parse(base).commands.postgres).toBeUndefined();
    expect(RepoSchema.parse({ ...base, commands: { ...base.commands, postgres: 'python -m pytest tests/test_pg.py' } }).commands.postgres).toContain('pytest');
  });
});

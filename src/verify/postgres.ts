import { randomBytes } from 'node:crypto';
import { run } from '../util/exec.js';
import { planeEnv } from './env.js';

/**
 * A throwaway Postgres for the plane's P1 check (`commands.postgres`).
 *
 * Many bugs only show on Postgres: a boolean compared with an integer, a placeholder style, a missing cast. A repo whose unit
 * tests run on SQLite or fakes cannot see them. When a repo gives `commands.postgres`, the plane starts this database, runs that
 * command with the connection settings in its environment, and removes the database again.
 *
 * What it holds: nothing real. The database is empty, the password is random and used once, the data is on tmpfs, and the
 * network is `--internal`, so the database can reach nothing and nothing but the verification container joins it. The settings
 * the command receives are synthetic. They go to the container with `docker exec -e`, not through `planeEnv` (which screens
 * what the plane itself runs Docker with), and they are never put in a cache key.
 */
export const PG_DB = 'factory_test';
export const PG_USER = 'postgres';

export interface PostgresConfig {
  /** The image, pinned in config. */
  image: string;
  /** How long to wait for the database to accept connections. */
  startTimeoutSeconds: number;
  /** How long the repo's command may run. */
  timeoutMinutes: number;
}

export type PostgresStart = { ok: true } | { ok: false; reason: string };

const rand = (): string => randomBytes(5).toString('hex');
const dock = (args: string[], timeoutMs = 120_000) => run('docker', args, { env: planeEnv(), timeoutMs });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 240);

export class ThrowawayPostgres {
  readonly network = `factory-pg-${rand()}`;
  readonly host = `factory-pg-db-${rand()}`;
  private readonly password = randomBytes(12).toString('hex');
  private created = false;

  constructor(private readonly config: PostgresConfig) {}

  /** Starts the database and waits until it accepts connections over TCP. Never throws: a database that could not start is a reason, not a failure of the change. */
  async start(): Promise<PostgresStart> {
    try {
      const net = await dock(['network', 'create', '--internal', this.network]);
      if (net.code !== 0) return { ok: false, reason: `could not create a private network: ${oneLine(net.stderr)}` };
      this.created = true;
      const started = await dock([
        'run', '-d', '--name', this.host, '--network', this.network, '--network-alias', 'db',
        '--memory', '768m', '--pids-limit', '256', '--tmpfs', '/var/lib/postgresql',
        '-e', `POSTGRES_PASSWORD=${this.password}`, '-e', `POSTGRES_DB=${PG_DB}`,
        this.config.image,
      ]);
      if (started.code !== 0) return { ok: false, reason: `could not start ${this.config.image}: ${oneLine(started.stderr || started.stdout)}` };
      const deadline = Date.now() + this.config.startTimeoutSeconds * 1000;
      // TCP, not the socket: while the image initialises it runs a temporary server that listens on the socket only.
      while (Date.now() < deadline) {
        const ready = await dock(['exec', this.host, 'pg_isready', '-h', '127.0.0.1', '-U', PG_USER, '-d', PG_DB], 20_000);
        if (ready.code === 0) return { ok: true };
        await sleep(500);
      }
      return { ok: false, reason: `${this.config.image} did not accept connections within ${this.config.startTimeoutSeconds} seconds` };
    } catch (err) {
      return { ok: false, reason: oneLine((err as Error).message) };
    }
  }

  /** An empty database again, so a run on the candidate leaves nothing for the run on the base commits. */
  async reset(): Promise<void> {
    const r = await dock([
      'exec', this.host, 'psql', '-h', '127.0.0.1', '-U', PG_USER, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1',
      '-c', `DROP DATABASE IF EXISTS ${PG_DB} WITH (FORCE)`, '-c', `CREATE DATABASE ${PG_DB}`,
    ]);
    if (r.code !== 0) throw new Error(`could not reset the throwaway database: ${oneLine(r.stderr)}`);
  }

  /** What the repo's command sees. Synthetic: a random password for a database that is deleted when the check ends. */
  env(): Record<string, string> {
    const dsn = `postgresql://${PG_USER}:${this.password}@db:5432/${PG_DB}`;
    return { DB_BACKEND: 'postgresql', DB_DSN: dsn, AUTH_DB_BACKEND: 'postgresql', AUTH_DB_DSN: dsn, SCRIPT_QUEUE_DB_BACKEND: 'postgresql', PG_INTEGRATION_TEST: '1' };
  }

  /** The settings that go in the cache key: the same for every run, because the random password must not be in it. */
  static fixedEnv(): Record<string, string> {
    return { DB_BACKEND: 'postgresql', AUTH_DB_BACKEND: 'postgresql', SCRIPT_QUEUE_DB_BACKEND: 'postgresql', PG_INTEGRATION_TEST: '1' };
  }

  /** Removes the database and its network. Safe to call when `start` failed part way. */
  async stop(): Promise<void> {
    await dock(['rm', '-f', this.host], 60_000);
    if (this.created) await dock(['network', 'rm', this.network], 60_000);
  }
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/log/eventlog.js';
import type { RunResult } from '../src/orchestrator.js';
import { KNOWN_SECRETS } from '../src/secrets.js';
import { renderHealthExtras, collectHealthExtras } from '../src/service/health.js';
import { Queue, readQueueSummary, summariseJobs } from '../src/service/queue.js';
import { Service, type ServiceHooks } from '../src/service/service.js';
import { LOCATION_ENV, locationEnv, renderLaunchd, renderSystemd, renderUnit, type UnitInput } from '../src/service/unit.js';
import { FileTracker } from '../src/intake/tracker.js';
import { makeWorld } from './helpers.js';

const result = (ticket: string, over: Partial<RunResult> = {}): RunResult => ({ ticket, outcome: 'prs-open', prs: [], rounds: 1, ...over });

function setup(hooks: Partial<ServiceHooks> = {}, config: Record<string, unknown> = {}) {
  const world = makeWorld();
  world.ctx.paths = { ...world.ctx.paths, workspace: join(world.dir, 'workspace') };
  Object.assign(world.ctx.config.service, { retro: true, alerts: { channels: [{ type: 'command', command: 'notify', args: [] }], repeatHours: 6, budgetWarnAt: 0.8, stallSeconds: 300 } }, config);
  let t = Date.parse('2026-01-01T00:00:00Z');
  const alerts: string[] = [];
  const lines: string[] = [];
  const make = () =>
    new Service(
      world.ctx,
      {
        wire: () => world.deps({}),
        runTicket: async (_d, id) => result(id),
        maintain: async () => ({ repo: 'api', sha: 'a'.repeat(40), outcome: 'clean', dir: '', newRoutes: [], goneRoutes: [], journeys: [], tickets: [] }),
        now: () => t,
        say: (l) => lines.push(l),
        alertDeps: { now: () => t, run: async (_c, _a, env) => void alerts.push(env.FACTORY_ALERT_TITLE ?? '') },
        ...hooks,
      },
      join(world.dir, 'tickets'),
    );
  const log = new EventLog(join(world.ctx.paths.state, 'events.db'));
  return { world, make, alerts, lines, log, now: () => t, advance: (ms: number) => (t += ms) };
}

const retroFile = (workspace: string, id: string): string => join(workspace, 'memory', 'proposed', `retro-${id}.md`);

describe('the retro after a ticket finishes', () => {
  it('writes memory/proposed/retro-<TICKET>.md once, for a ticket that has a record', async () => {
    const s = setup();
    s.log.append({ key: 'intake:BUG-1', type: 'intake', ticket: 'BUG-1', payload: {} });
    const svc = s.make();
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' }, s.now());
    await svc.tick();
    const file = retroFile(s.world.ctx.paths.workspace, 'BUG-1');
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toContain('BUG-1');
    expect(s.log.get('retro:BUG-1:0:prs-open')).toBeDefined();
    // Taken away by hand, it is not written again by a restarted service: the log says it was done.
    writeFileSync(file, 'owner edited this');
    svc.close();
    const again = s.make();
    again.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' }, s.now());
    s.advance(60_000);
    await again.tick();
    expect(readFileSync(file, 'utf8')).toBe('owner edited this');
    again.close();
  });

  it('writes nothing for a ticket with no record, and nothing at all when service.retro is false', async () => {
    const quiet = setup({}, { retro: false });
    quiet.log.append({ key: 'intake:BUG-1', type: 'intake', ticket: 'BUG-1', payload: {} });
    const a = quiet.make();
    a.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' }, quiet.now());
    await a.tick();
    expect(existsSync(retroFile(quiet.world.ctx.paths.workspace, 'BUG-1'))).toBe(false);
    a.close();

    const empty = setup();
    const b = empty.make();
    b.queue.enqueue({ kind: 'ticket', target: 'NOREC-1', source: 'human' }, empty.now());
    await b.tick();
    expect(existsSync(retroFile(empty.world.ctx.paths.workspace, 'NOREC-1'))).toBe(false);
    expect(b.queue.list('done')).toHaveLength(1);
    b.close();
  });

  it('is written for a gate failure and for a question, and a ticket that finishes again after an answer gets a new one', async () => {
    let outcome: RunResult['outcome'] = 'needs-info';
    const s = setup({ runTicket: async (_d, id) => result(id, { outcome, reason: 'Which column?' }) });
    s.log.append({ key: 'intake:BUG-1', type: 'intake', ticket: 'BUG-1', payload: {} });
    const svc = s.make();
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' }, s.now());
    await svc.tick();
    expect(s.log.get('retro:BUG-1:0:needs-info')).toBeDefined();
    // The owner answers; the ticket then ends at the gate.
    outcome = 'gate-failed';
    new FileTracker(join(s.world.dir, 'tickets'), s.world.ctx.paths.state).addReply('BUG-1', 'The first one.', new Date(s.advance(60_000)).toISOString());
    s.advance(60_000);
    await svc.tick();
    s.advance(60_000);
    await svc.tick();
    expect(s.log.get('retro:BUG-1:1:gate-failed')).toBeDefined();
    svc.close();
  });

  it('never fails the job when the retro cannot be written', async () => {
    const s = setup();
    s.log.append({ key: 'intake:BUG-1', type: 'intake', ticket: 'BUG-1', payload: {} });
    // The workspace is a file, so the folder under it cannot be made.
    mkdirSync(s.world.dir, { recursive: true });
    const blocked = join(s.world.dir, 'blocked');
    writeFileSync(blocked, 'a file');
    s.world.ctx.paths = { ...s.world.ctx.paths, workspace: blocked };
    const svc = s.make();
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' }, s.now());
    await svc.tick();
    expect(svc.queue.list('done')).toHaveLength(1);
    expect(s.lines.some((l) => l.includes('retro failed'))).toBe(true);
    svc.close();
  });
});

describe('alerts for what needs the owner', () => {
  it('says once that a ticket failed the gate, and once that a question has waited a day, and not again after a restart', async () => {
    const s = setup({ runTicket: async (_d, id) => (id === 'GATE-1' ? result(id, { outcome: 'gate-failed', reason: 'L1 failed' }) : result(id, { outcome: 'needs-info', reason: 'Which table?' })) });
    const svc = s.make();
    svc.queue.enqueue({ kind: 'ticket', target: 'GATE-1', source: 'human' }, s.now());
    svc.queue.enqueue({ kind: 'ticket', target: 'ASK-1', source: 'human' }, s.now());
    await svc.tick();
    await svc.tick();
    expect(s.alerts).toEqual(['Factory: GATE-1 did not pass the gate']);
    // Half a day: nothing. Past a day: one nudge, and not another on the next tick or after a restart.
    s.advance(12 * 3_600_000);
    await svc.tick();
    expect(s.alerts).toHaveLength(1);
    s.advance(13 * 3_600_000);
    await svc.tick();
    await svc.tick();
    expect(s.alerts).toEqual(['Factory: GATE-1 did not pass the gate', 'Factory: ASK-1 is waiting for your answer']);
    svc.close();
    const again = s.make();
    s.advance(7 * 3_600_000);
    await again.tick();
    expect(s.alerts).toHaveLength(2);
    again.close();
  });

  it('says when a question is closed without an answer', async () => {
    const s = setup({ runTicket: async (_d, id) => result(id, { outcome: 'needs-info', reason: 'Which table?' }) }, { waitingTimeoutHours: 30 });
    const svc = s.make();
    svc.queue.enqueue({ kind: 'ticket', target: 'ASK-1', source: 'human' }, s.now());
    await svc.tick();
    s.advance(31 * 3_600_000);
    await svc.tick();
    expect(s.alerts).toContain('Factory: ASK-1 was closed without an answer');
    expect(svc.queue.list('failed')).toHaveLength(1);
    svc.close();
  });
});

describe('the queue as the owner sees it', () => {
  it('counts what is waiting to run, the oldest wait for an answer, and failures in the last day', () => {
    const now = 10 * 86_400_000;
    const sum = summariseJobs(
      [
        { status: 'queued', target: 'A', updatedAt: now },
        { status: 'pending-approval', target: 'B', updatedAt: now },
        { status: 'waiting', target: 'C', updatedAt: now - 5 * 3_600_000 },
        { status: 'waiting', target: 'D', updatedAt: now - 30 * 3_600_000 },
        { status: 'failed', target: 'E', updatedAt: now - 3_600_000 },
        { status: 'failed', target: 'F', updatedAt: now - 3 * 86_400_000 },
        { status: 'done', target: 'G', updatedAt: now },
      ],
      now,
    );
    expect(sum).toMatchObject({ depth: 2, oldestWaitingTarget: 'D', oldestWaitingMs: 30 * 3_600_000, failedLast24h: 1 });
    expect(sum.byStatus).toMatchObject({ queued: 1, waiting: 2, failed: 2, done: 1 });
    expect(summariseJobs([], now)).toMatchObject({ depth: 0, oldestWaitingMs: null, failedLast24h: 0 });
  });

  it('reads a queue file without writing to it, and says there is none when the file is missing', () => {
    const s = setup();
    const file = join(s.world.ctx.paths.state, 'queue.db');
    expect(readQueueSummary(file)).toBeNull();
    expect(existsSync(file)).toBe(false);
    const q = new Queue(file);
    q.enqueue({ kind: 'ticket', target: 'T-1', source: 'human' }, 1000);
    expect(readQueueSummary(file, 2000)).toMatchObject({ depth: 1 });
    q.close();
  });

  it('prints it for `factory health`, with today\'s spend against the daily budget', () => {
    const s = setup();
    const q = new Queue(join(s.world.ctx.paths.state, 'queue.db'));
    q.enqueue({ kind: 'ticket', target: 'T-1', source: 'human' }, s.now());
    q.close();
    const extras = collectHealthExtras(s.world.ctx, s.now());
    const lines = renderHealthExtras(extras);
    expect(lines[0]).toBe('queue: 1 to do (1 queued)');
    expect(lines).toContain('waiting for an answer: nothing');
    expect(lines).toContain('failed in the last 24 hours: 0');
    expect(lines.at(-1)).toMatch(/^spent today: \$0\.00 of \$\d+/);
    expect(renderHealthExtras({ queue: null, spentUsd: 1.5, dailyUsd: 50 })).toEqual(['queue: no queue file yet', 'spent today: $1.50 of $50']);
    const waiting = summariseJobs([{ status: 'waiting', target: 'ASK-1', updatedAt: 0 }], 90 * 60_000);
    expect(renderHealthExtras({ queue: waiting, spentUsd: 0, dailyUsd: 50 })[1]).toBe('waiting for an answer: oldest is ASK-1 for 1.5 h');
  });
});

describe('a supervisor unit', () => {
  const input: UnitInput = { platform: 'systemd', workspace: '/srv/factory/workspace', engineRoot: '/srv/factory/engine', nodePath: '/usr/local/node24/bin/node', home: '/var/lib/factory', locations: { FACTORY_SECRETS_SSM_PATH: '/factory/prod', AWS_REGION: 'us-east-1' }, user: 'factory' };

  it('prints a systemd unit that starts this Node on the engine, with the workspace and home, a stop timeout that matches the service, and no credential', () => {
    const u = renderSystemd(input);
    expect(u).toContain('ExecStart="/usr/local/node24/bin/node" "/srv/factory/engine/node_modules/tsx/dist/cli.mjs" "/srv/factory/engine/src/cli.ts" "serve"');
    expect(u).toContain('Environment="FACTORY_WORKSPACE=/srv/factory/workspace"');
    expect(u).toContain('Environment="FACTORY_HOME=/var/lib/factory"');
    expect(u).toContain('Environment="FACTORY_SECRETS_SSM_PATH=/factory/prod"');
    expect(u).toContain('Environment="PATH=/usr/local/node24/bin:');
    expect(u).toContain('User=factory');
    expect(u).toContain('TimeoutStopSec=300');
    expect(u).toContain('Restart=always');
    expect(renderUnit(input)).toBe(u);
  });

  it('is consistent with the unit the cloud guide ships', () => {
    const shipped = readFileSync(join(__dirname, '..', 'deploy', 'cloud', 'factory.service'), 'utf8');
    for (const line of ['Restart=always', 'RestartSec=10', 'TimeoutStopSec=300', 'NoNewPrivileges=true', 'PrivateTmp=true', 'WantedBy=multi-user.target']) {
      expect(shipped).toContain(line);
      expect(renderSystemd(input)).toContain(line);
    }
  });

  it('prints a launchd plist with the Node folder first on the PATH, escaped values, and a stop wait', () => {
    const u = renderLaunchd({ ...input, platform: 'launchd', workspace: '/Users/me/My & Work/ws', engineRoot: '/Users/me/factory', nodePath: '/opt/homebrew/opt/node@24/bin/node', home: '/Users/me/.factory' });
    expect(u).toContain('<key>Label</key><string>com.factory.serve</string>');
    expect(u).toContain('<string>/opt/homebrew/opt/node@24/bin/node</string>');
    expect(u).toContain('<string>/Users/me/factory/node_modules/tsx/dist/cli.mjs</string>');
    expect(u).toContain('<key>PATH</key><string>/opt/homebrew/opt/node@24/bin:');
    expect(u).toContain('<key>FACTORY_WORKSPACE</key><string>/Users/me/My &amp; Work/ws</string>');
    expect(u).toContain('<key>KeepAlive</key><true/>');
    expect(u).toContain('<key>ExitTimeOut</key><integer>300</integer>');
    expect(u).toContain('<key>StandardOutPath</key><string>/Users/me/.factory/serve.log</string>');
  });

  it('notes in a plist that a folder macOS hides from launchd agents is in use', () => {
    const u = renderLaunchd({ ...input, platform: 'launchd', workspace: join(homedir(), 'Desktop', 'projects', 'ws'), engineRoot: '/Users/me/factory', nodePath: '/opt/homebrew/opt/node@24/bin/node', home: '/Users/me/.factory' });
    expect(u).toContain('Full Disk Access');
  });

  it('carries no credential: not by name, not by value from the environment, and it refuses to be given one', () => {
    process.env.GITHUB_TOKEN = 'ghp_value_that_must_not_appear';
    try {
      for (const p of ['systemd', 'launchd'] as const) {
        const u = renderUnit({ ...input, platform: p, locations: locationEnv(process.env) });
        for (const name of KNOWN_SECRETS) expect(u).not.toContain(name);
        expect(u).not.toContain('ghp_value_that_must_not_appear');
      }
    } finally {
      delete process.env.GITHUB_TOKEN;
    }
    expect(locationEnv({ GITHUB_TOKEN: 'x', ANTHROPIC_API_KEY: 'y', AWS_REGION: 'eu-west-1', AWS_SECRET_ACCESS_KEY: 'z' })).toEqual({ AWS_REGION: 'eu-west-1' });
    expect([...LOCATION_ENV]).toEqual(['FACTORY_SECRETS_DIR', 'FACTORY_SECRETS_SSM_PATH', 'AWS_REGION']);
    expect(() => renderSystemd({ ...input, locations: { GITHUB_TOKEN: 'x' } })).toThrow(/credential/);
    expect(() => renderSystemd({ ...input, locations: { SOMETHING: 'x' } })).toThrow(/not a location/);
    expect(() => renderSystemd({ ...input, workspace: 'a\nb' })).toThrow(/one non-empty line/);
  });
});

describe('stableNodePath', () => {
  it('uses the stable Homebrew link instead of the versioned folder, when it exists', async () => {
    const { stableNodePath } = await import('../src/service/unit.js');
    const cellar = '/opt/homebrew/Cellar/node@24/24.18.1/bin/node';
    expect(stableNodePath(cellar, () => true)).toBe('/opt/homebrew/opt/node@24/bin/node');
    expect(stableNodePath(cellar, () => false)).toBe(cellar);
    expect(stableNodePath('/usr/local/node24/bin/node', () => true)).toBe('/usr/local/node24/bin/node');
  });
});

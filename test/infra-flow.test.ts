import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/log/eventlog.js';
import { flaggedStatusText } from '../src/prset/plain.js';
import { runTicket, type RunResult } from '../src/orchestrator.js';
import { Service, type ServiceHooks } from '../src/service/service.js';
import { feedbackFor, type EvidenceManifest } from '../src/verify/evidence.js';
import { FakeVerifier, PLAN, makeWorld, manifest } from './helpers.js';

const approve = { verdict: 'approve', reliedOn: 'all', comments: ['Fixes the cause.'], followUps: [] };
const input = { ticket: 'BUG-1', round: 0, repos: [], plan: PLAN } as never;

describe('a Docker problem is not a failed gate', () => {
  it('leaves L3 and L4 as not run, and the gate flagged, never failed', () => {
    const m = manifest(input, { infra: true });
    expect(m.gate).toBe('flagged');
    expect(m.levels.find((l) => l.level === 'L3')?.status).toBe('not_run');
    expect(m.reasons.join(' ')).toContain('infrastructure-fault');
    expect(m.reasons.join(' ')).not.toMatch(/L3 failed/);
  });

  it('keeps an infrastructure check, and the flag about it, out of what a coder is told to fix', () => {
    const m = manifest(input, { infra: true });
    const text = feedbackFor(m);
    expect(text).not.toContain('L3:check');
    expect(text).not.toContain('Docker');
    expect(text).not.toContain('infrastructure-fault');
  });

  it('still tells the coder about a real failure that happens next to a Docker problem', () => {
    const m = manifest(input, { infra: true });
    const l1 = m.levels.find((l) => l.level === 'L1')!;
    l1.status = 'failed';
    l1.checks = [{ id: 'L1:api:unit', command: 'npm test', exitCode: 1, passed: false, durationMs: 1, note: 'one test failed' }];
    const text = feedbackFor(m as EvidenceManifest);
    expect(text).toContain('L1 check failed: L1:api:unit');
    expect(text).not.toContain('Docker');
  });

  it('does not use a repair round or send the coder feedback, and opens the PR with a plain sentence about it', async () => {
    const world = makeWorld();
    world.ctx.config.verification.repairRounds = 1;
    const verifier = new FakeVerifier({ infraRounds: [0, 1] });
    const deps = world.deps({ reviews: [approve] }, verifier);
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(r.evidence?.gate).toBe('flagged');
    expect(r.rounds).toBe(1);
    expect(verifier.calls).toHaveLength(1);
    for (const c of deps.runner.calls.filter((x) => x.role === 'coder')) expect(c.feedback).toBeUndefined();
    const body = deps.codehost.all('api')[0]!.body;
    expect(body).toContain('Docker problem');
    expect(body).toContain('factory verify BUG-1');
    expect(body).toContain('could not run because of a Docker problem');
  });

  it('says it first among the things that need a human look, and in the status text', async () => {
    const world = makeWorld();
    const deps = world.deps({ reviews: [approve] }, new FakeVerifier({ infraRounds: [0] }));
    await runTicket(deps, 'BUG-1');
    const pr = deps.codehost.all('api')[0]!;
    const eye = pr.body.split('### Needs your eye')[1] ?? '';
    expect(eye.trimStart().startsWith('- Part of this change')).toBe(true);
    expect(pr.checks[0]?.conclusion).toBe('flagged');
    const review = { round: 0, valid: true, problems: [], review: { verdict: 'approve', reliedOn: ['L0:api:static'], comments: [], fixable: [], followUps: [] } } as never;
    const status = flaggedStatusText(manifest(input, { infra: true }), review);
    expect(status.startsWith('Needs a human look (')).toBe(true);
    expect(status).toContain('Docker problem');
    expect(status.length).toBeLessThanOrEqual(140);
  });
});

const infraResult = (ticket: string): RunResult => ({ ticket, outcome: 'prs-open', prs: [], rounds: 1, evidence: manifest({ ...(input as object), ticket } as never, { infra: true }) });
const cleanEvidence = (ticket: string): EvidenceManifest => manifest({ ...(input as object), ticket } as never);

function setup(hooks: Partial<ServiceHooks>) {
  const world = makeWorld();
  world.ctx.paths = { ...world.ctx.paths, workspace: join(mkdtempSync(join(tmpdir(), 'infra-ws-')), 'workspace') };
  let t = Date.parse('2026-01-01T00:00:00Z');
  const svc = new Service(world.ctx, { wire: () => world.deps({}), runTicket: async (_d, id) => infraResult(id), maintain: async () => ({}) as never, now: () => t, say: () => undefined, ...hooks }, join(world.dir, 'tickets'));
  return { world, svc, advance: (ms: number) => (t += ms) };
}

const republishJobs = (svc: Service) => svc.queue.list().filter((j) => j.kind === 'republish');

describe('the service verifies again after a Docker problem', () => {
  it('queues a re-verification ten minutes later, runs it then, and is done when the checks run', async () => {
    let calls = 0;
    const { svc, advance } = setup({ republish: async (_c, id) => (calls++, { evidence: cleanEvidence(id) }) });
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' });
    await svc.tick();
    const [job] = republishJobs(svc);
    expect(job).toMatchObject({ target: 'BUG-1', status: 'queued', notBefore: Date.parse('2026-01-01T00:10:00Z') });
    await svc.tick();
    expect(calls).toBe(0);
    advance(10 * 60_000 + 1000);
    await svc.tick();
    expect(calls).toBe(1);
    expect(svc.queue.get(job!.id)).toMatchObject({ status: 'done' });
    expect(svc.queue.get(job!.id)!.note).toContain('re-verified');
    expect(republishJobs(svc)).toHaveLength(1);
  });

  it('tries three times ten minutes apart while the problem lasts, then alerts the owner once and stops', async () => {
    let calls = 0;
    const { svc, world, advance } = setup({ republish: async (_c, id) => (calls++, { evidence: infraResult(id).evidence }) });
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' });
    await svc.tick();
    for (let i = 0; i < 6; i++) {
      advance(10 * 60_000 + 1000);
      await svc.tick();
    }
    expect(calls).toBe(3);
    expect(republishJobs(svc)).toHaveLength(3);
    expect(republishJobs(svc).every((j) => j.status === 'done')).toBe(true);
    expect(republishJobs(svc).at(-1)!.note).toContain('left for you');
    const log = new EventLog(join(world.ctx.paths.state, 'events.db'));
    expect(log.get('alert:infra-blocked:BUG-1')).toBeTruthy();
    log.close();
  });

  it('does not queue anything when the checks all ran', async () => {
    const { svc } = setup({ runTicket: async (_d, id) => ({ ticket: id, outcome: 'prs-open', prs: [], rounds: 1, evidence: cleanEvidence(id) }) });
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' });
    await svc.tick();
    expect(republishJobs(svc)).toHaveLength(0);
  });

  it('writes a docker note into service.json while a fast Docker command is stuck, so factory health shows it', async () => {
    const { svc, world } = setup({});
    svc.queue.enqueue({ kind: 'ticket', target: 'BUG-1', source: 'human' });
    await svc.tick();
    const { collectHealthExtras, renderHealthExtras } = await import('../src/service/health.js');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(world.ctx.paths.state, 'service.json'), JSON.stringify({ at: new Date().toISOString(), pid: 1, state: 'running', dockerNote: 'docker seems hung: docker info has been running for over five minutes' }));
    const lines = renderHealthExtras(collectHealthExtras(world.ctx));
    expect(lines.some((l) => l.startsWith('docker: docker seems hung'))).toBe(true);
  });
});

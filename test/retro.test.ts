import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/log/eventlog.js';
import { analyse, classify, navigationFindings, renderRetro, writeRetro } from '../src/memory/retro.js';
import { runTicket } from '../src/orchestrator.js';
import { containsEmail } from '../src/util/pii.js';
import { FakeVerifier, makeWorld, patchFor, writeFiles } from './helpers.js';

const approve = { verdict: 'approve', reliedOn: 'all', comments: ['Fixes the cause.'], followUps: [] };

describe('retro', () => {
  it('has nothing to propose for a ticket that ran clean', async () => {
    const world = makeWorld();
    const deps = world.deps({ reviews: [approve] });
    await runTicket(deps, 'BUG-1');
    const retro = analyse({ ticket: 'BUG-1', log: deps.log, stateDir: world.ctx.paths.state });
    expect(retro.findings).toEqual([]);
    expect(retro.numbers).toMatchObject({ ticket: 'BUG-1', rounds: 1, finalGate: 'pass' });
    expect(renderRetro(retro)).toContain('Nothing to propose');
  });

  it('turns a failed round and a reviewer fix into proposals, sorted into mechanical and judgement', async () => {
    const world = makeWorld();
    const api1 = patchFor(world.repos.api, (d) => writeFiles(d, { 'src/order.ts': 'export const totalCents = 12999;\nexport const again = 1;\n' }));
    const patches = { api: [world.patches.api, api1], web: world.patches.web };
    const reviews = [
      { verdict: 'request_changes', reliedOn: 'all', comments: [], fixable: ['src/order.ts: add a test where the total is zero', 'src/order.ts: say in a comment why cents are used'], followUps: ['No documented rule against floats for money.'] },
      approve,
    ];
    // Round 0 fails the gate, round 1 passes and is reviewed, and the review asks for a fix that buys round 2.
    const deps = world.deps({ patches, reviews, costUsd: 0.1 }, new FakeVerifier({ failRounds: [0] }));
    await runTicket(deps, 'BUG-1');
    const retro = analyse({ ticket: 'BUG-1', log: deps.log, stateDir: world.ctx.paths.state });

    const by = (c: string) => retro.findings.filter((f) => f.category === c);
    expect(by('missing-check')).toHaveLength(1);
    expect(by('missing-check')[0]!.kind).toBe('mechanical');
    expect(by('missing-check')[0]!.title).toContain('Round 1 failed the gate');
    expect(by('reviewer-found').map((f) => f.kind).sort()).toEqual(['judgement', 'mechanical']);
    expect(by('unwritten-rule')).toHaveLength(1);
    expect(retro.numbers.rounds).toBe(3);
    expect(retro.numbers.costUsd).toBeGreaterThan(0);
    expect(retro.numbers.byRole.coder!.runs).toBeGreaterThan(0);

    const text = renderRetro(retro);
    expect(text).toContain('## Mechanical: build a check');
    expect(text).toContain('## Judgement: write it down');
    expect(text).toContain('Agents never read this file');
  });

  it('writes the file under memory/proposed, scrubbed of secrets and email addresses', () => {
    const addr = ['someone', 'example.invalid'].join('@');
    const secret = `sk-${'a1'.repeat(14)}`;
    const retro = {
      numbers: { ticket: 'BUG-9', events: 1, duration: '1s', rounds: 1, costUsd: 0, byRole: {}, finalGate: 'pass', finalReached: 'L4' },
      findings: [{ category: 'reviewer-found' as const, kind: 'judgement' as const, title: 'A finding', detail: `Mentions ${addr} and ${secret}.` }],
    };
    const text = renderRetro(retro);
    expect(containsEmail(text)).toBe(false);
    expect(text).not.toContain(secret);

    const world = makeWorld();
    const file = writeRetro(world.dir, retro);
    expect(file).toBe(join(world.dir, 'memory', 'proposed', 'retro-BUG-9.md'));
    expect(existsSync(file)).toBe(true);
    expect(containsEmail(readFileSync(file, 'utf8'))).toBe(false);
  });

  it('flags a cold prompt cache only on runs that cost money', () => {
    const world = makeWorld();
    const log = new EventLog(':memory:');
    const receipt = (n: number, costUsd: number, cacheReadShare: number) =>
      log.append({ key: `receipt:${n}`, type: 'receipt', ticket: 'BUG-5', payload: { runId: String(n), role: 'coder', model: 'm', costUsd, cacheReadShare } });
    receipt(1, 0, 0);
    receipt(2, 0, 0);
    expect(analyse({ ticket: 'BUG-5', log, stateDir: world.ctx.paths.state }).findings).toEqual([]);
    receipt(3, 0.4, 0.05);
    receipt(4, 0.4, 0.1);
    const all = analyse({ ticket: 'BUG-5', log, stateDir: world.ctx.paths.state }).findings;
    const cold = all.filter((f) => f.title.includes('prompt cache'));
    expect(cold).toHaveLength(1);
    expect(cold[0]).toMatchObject({ category: 'cost', kind: 'mechanical' });
    expect(cold[0]!.title).toContain('8%');
    // Four coder runs that are all of the spend are a finding of their own.
    expect(all.some((f) => f.title.includes('The coder ran 4 times'))).toBe(true);
  });

  it('sorts keyword patterns as mechanical and everything else as judgement', () => {
    expect(classify('add a test for the zero case')).toBe('mechanical');
    expect(classify('remove the unused import')).toBe('mechanical');
    expect(classify('the refund policy should not apply to trials')).toBe('judgement');
  });

  it('notices a long search before the first edit, and a file read over and over', () => {
    const search = Array.from({ length: 26 }, (_, i) => ({ tool: 'Grep', detail: `pattern ${i}` }));
    const found = navigationFindings('coder', [...search, { tool: 'Edit', detail: 'src/a.ts' }]);
    expect(found[0]!.title).toContain('26 actions before its first edit');
    const repeated = navigationFindings('coder', [{ tool: 'Edit', detail: 'x' }, ...Array.from({ length: 3 }, () => ({ tool: 'Read', detail: 'src/big.ts' }))]);
    expect(repeated.map((f) => f.title).join(' ')).toContain('three or more times');
    expect(repeated[0]!.detail).toContain('src/big.ts (3 times)');
    expect(navigationFindings('coder', [{ tool: 'Read', detail: 'a' }, { tool: 'Edit', detail: 'a' }])).toEqual([]);
  });
});

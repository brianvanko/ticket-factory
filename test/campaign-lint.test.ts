import { describe, expect, it } from 'vitest';
import { approve, newCampaign, stepTicket } from '../src/campaign/engine.js';
import { lintCampaign, renderLint, SOFT_MAX_STEPS } from '../src/campaign/lint.js';
import { CampaignSchema, type Campaign } from '../src/campaign/model.js';
import { FakeRunner } from '../src/agents/fake-runner.js';
import { runTicket } from '../src/orchestrator.js';
import { makeWorld } from './helpers.js';

const make = (over: Partial<Campaign> = {}): Campaign =>
  CampaignSchema.parse({
    id: 'MIG-1',
    title: 'Move to the new client',
    goal: 'No code calls the old client.',
    repos: ['api'],
    invariants: [{ name: 'tests', repo: 'api', command: 'true' }],
    doneChecks: [{ name: 'no old client', repo: 'api', command: '! grep -R oldClient src' }],
    steps: [
      { title: 'Add the new client', task: 'Add it beside the old one. Done when: `new_client()` exists and its test passes.' },
      { title: 'Switch the callers', task: 'Switch them. Done when: no caller of `old_client` is left in `api/`.', dependsOn: [1] },
      { title: 'Backfill the table', task: 'A person runs the backfill, then checks the row count matches.', irreversible: true, rehearse: true, dependsOn: [2] },
    ],
    ...over,
  });

describe('campaign lint', () => {
  it('finds nothing wrong with a plan that follows the playbook', () => {
    expect(lintCampaign(make())).toEqual({ problems: [], warnings: [] });
    expect(renderLint({ problems: [], warnings: [] })).toEqual([]);
  });

  it('blocks a step that depends on itself, on a later step, or on one that does not exist', () => {
    const c = make({
      steps: [
        { title: 'a', task: 'x. Done when: y.', dependsOn: [1], kind: 'chore', irreversible: false, rehearse: false },
        { title: 'b', task: 'x. Done when: y.', dependsOn: [3], kind: 'chore', irreversible: false, rehearse: false },
        { title: 'c', task: 'x. Done when: y.', dependsOn: [], kind: 'chore', irreversible: false, rehearse: false },
      ],
    });
    const { problems } = lintCampaign(c);
    expect(problems.some((p) => p.includes('step 1') && p.includes('depends on itself'))).toBe(true);
    expect(problems.some((p) => p.includes('step 2') && p.includes('comes later'))).toBe(true);
    expect(problems).toHaveLength(2);
  });

  it('blocks a step or a check that names a repo the campaign does not cover', () => {
    const c = make({
      steps: [{ title: 'a', task: 'x. Done when: y.', repo: 'web', kind: 'chore', irreversible: false, rehearse: false, dependsOn: [] }],
      invariants: [{ name: 'web tests', repo: 'web', command: 'true' }],
    });
    const { problems } = lintCampaign(c);
    expect(problems.join(' ')).toContain('step 1 ("a") names repo web');
    expect(problems.join(' ')).toContain('the check "web tests" runs in web');
  });

  it('warns, without blocking, about a missing done-when, an unverifiable person step, duplicates, size and missing checks', () => {
    const steps = Array.from({ length: SOFT_MAX_STEPS + 1 }, (_, i) => ({ title: i === 1 ? 'Step 0' : `Step ${i}`, task: 'Do the thing.', kind: 'chore' as const, irreversible: false, rehearse: false, dependsOn: [] }));
    steps[2] = { ...steps[2]!, irreversible: true, rehearse: true, task: 'A person does it.' };
    const l = lintCampaign(make({ steps, invariants: [], doneChecks: [] }));
    expect(l.problems).toEqual([]);
    const w = l.warnings.join('\n');
    expect(w).toContain('no "Done when:" sentence');
    expect(w).toContain('does not say how they can check it worked');
    expect(w).toContain('two steps are both called "step 0"');
    expect(w).toContain(`${SOFT_MAX_STEPS + 1} steps is more than`);
    expect(w).toContain('no invariants');
    expect(w).toContain('no done checks');
  });

  it('warns when every step is for a person', () => {
    const c = make({ steps: [{ title: 'only', task: 'A person runs it and checks it.', irreversible: true, rehearse: true, kind: 'chore', dependsOn: [] }] });
    expect(lintCampaign(c).warnings.join(' ')).toContain('the factory would build nothing');
  });

  it('refuses to approve a plan with problems, unless forced, and approves one with only warnings', () => {
    const bad = make({ steps: [{ title: 'a', task: 'x', dependsOn: [2], kind: 'chore', irreversible: false, rehearse: false }, { title: 'b', task: 'y', dependsOn: [], kind: 'chore', irreversible: false, rehearse: false }] });
    const s = newCampaign(bad);
    expect(() => approve(s)).toThrow(/has problems the owner should read first/);
    expect(s.status).toBe('draft');
    approve(s, { force: true });
    expect(s.status).toBe('running');

    const warned = newCampaign(make({ invariants: [], doneChecks: [] }));
    approve(warned);
    expect(warned.status).toBe('running');
  });

  it('tells the step what it builds on', () => {
    const s = newCampaign(make());
    expect(stepTicket(s, 1).description).toContain('builds on step 1, which is already merged');
    expect(stepTicket(s, 0).description).not.toContain('builds on');
  });

  it('refuses an irreversible step that is not rehearsed, and one whose repo cannot rehearse', () => {
    const plain = make({ steps: [{ title: 'Backfill', task: 'A person runs it and checks the count.', irreversible: true, rehearse: false, kind: 'chore', dependsOn: [] }] });
    expect(lintCampaign(plain).problems.join(' ')).toContain('is irreversible and is not rehearsed');
    const rehearsed = make();
    expect(lintCampaign(rehearsed).problems).toEqual([]);
    expect(lintCampaign(rehearsed, { rehearsable: new Set(['api']) }).problems).toEqual([]);
    expect(lintCampaign(rehearsed, { rehearsable: new Set() }).problems.join(' ')).toContain('api has no commands.rehearse');
  });

  it('wants a repo named for a rehearsed step when the campaign has several', () => {
    const two = make({ repos: ['api', 'web'], invariants: [], doneChecks: [], steps: [{ title: 'Backfill', task: 'A person runs it and checks.', irreversible: true, rehearse: true, kind: 'chore', dependsOn: [] }] });
    expect(lintCampaign(two).problems.join(' ')).toContain('names none');
    const named = make({ repos: ['api', 'web'], invariants: [], doneChecks: [], steps: [{ title: 'Backfill', task: 'A person runs it and checks.', irreversible: true, rehearse: true, repo: 'web', kind: 'chore', dependsOn: [] }] });
    expect(lintCampaign(named, { rehearsable: new Set(['web']) }).problems).toEqual([]);
  });

  it('keeps approve from starting a campaign with an unrehearsed irreversible step, unless forced', () => {
    const s = newCampaign(make({ steps: [{ title: 'Backfill', task: 'A person runs it and checks.', irreversible: true, rehearse: false, kind: 'chore', dependsOn: [] }] }));
    expect(() => approve(s)).toThrow(/not rehearsed/);
    approve(s, { force: true });
    expect(s.status).toBe('running');
  });

  it('puts the warnings under the draft the owner reads on the ticket', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    const plan = { ticket: 'BUG-1', kind: 'chore', summary: 'Move', repos: [], campaign: { repos: ['api'], goal: 'g', steps: [{ title: 't', task: 'no done-when here' }] } };
    const runner = new FakeRunner({ plan, patches: world.patches });
    await runTicket({ ...deps, runner }, 'BUG-1');
    const body = deps.tracker.comments('BUG-1')[0]!.body;
    expect(body).toContain('Warnings:');
    expect(body).toContain('no "Done when:" sentence');
  });
});

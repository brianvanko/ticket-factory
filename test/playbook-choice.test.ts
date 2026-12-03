import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { choiceRows, renderChoices } from '../src/agents/choices-report.js';
import { choiceAttention, choiceLine, resolveChoice, triageSection } from '../src/agents/playbook-choice.js';
import { listPlaybooks, playbookSection, triageFor, writeTriageFiles } from '../src/agents/playbooks.js';
import { renderTrace } from '../src/trace.js';
import { PlanSchema } from '../src/plan/schema.js';
import { runTicket } from '../src/orchestrator.js';
import { makeWorld, PLAN, writeFiles } from './helpers.js';

const pbs = () => listPlaybooks(mkdtempSync(join(tmpdir(), 'pbc-')));
const SKILLS = ['tdd', 'diagnosing-bugs'];
const resolve = (labels: string[], plan: Record<string, unknown> | null, mode: 'agent' | 'label-only' = 'agent', kind: 'bug' | 'feature' | 'chore' = 'bug', skillNames: string[] | null = null) =>
  resolveChoice({ ticket: { kind, labels }, plan: plan as never, playbooks: pbs(), mode, skillNames });
const PROC = { steps: ['write the check', 'change it'], proves: ['the new vitest spec fails before and passes after'], wontTouch: ['config'], risks: ['none'] };

describe('playbook choice: precedence', () => {
  it("an owner's playbook label always wins; the agent's choice is recorded and ignored", () => {
    const c = resolve(['playbook:perf-issue'], { repos: [{}], playbook: 'refactoring', playbookWhy: 'cleanup' });
    expect(c).toMatchObject({ used: 'perf-issue', source: 'label', agentChoice: 'refactoring', engineRule: 'perf-issue' });
    expect(c.notes.join(' ')).toContain('was ignored');
  });

  it("uses the agent's valid choice over the ticket kind", () => {
    const c = resolve([], { repos: [{}], playbook: 'perf-issue', playbookWhy: 'it is slow' });
    expect(c).toMatchObject({ used: 'perf-issue', source: 'agent', why: 'it is slow', engineRule: 'bug-fix', engineSource: 'kind' });
  });

  it('falls back to the ticket kind, with a note, for an unknown, reference-only or wrong-role playbook', () => {
    for (const [name, words] of [['no-such', 'does not exist'], ['hillclimb', 'cannot be run yet'], ['investigation', 'writes no code']] as const) {
      const c = resolve([], { repos: [{}], playbook: name });
      expect(c, name).toMatchObject({ used: 'bug-fix', source: 'kind', agentChoice: name });
      expect(c.notes.join(' '), name).toContain(words);
    }
  });

  it('lets a planning-only playbook through when the plan changes no code', () => {
    expect(resolve([], { repos: [], playbook: 'investigation' })).toMatchObject({ used: 'investigation', source: 'agent' });
  });

  it('keeps the floor: a security-bump, security-fix or ui ticket cannot be moved to a lighter playbook', () => {
    expect(resolve(['security-bump'], { repos: [{}], playbook: 'bug-fix' })).toMatchObject({ used: 'dependency-bump', source: 'floor', agentChoice: 'bug-fix' });
    expect(resolve(['security-fix'], { repos: [{}], playbook: 'feature' })).toMatchObject({ used: 'security-fix', source: 'floor' });
    expect(resolve(['ui'], { repos: [{}], playbook: 'bug-fix' }, 'agent', 'feature')).toMatchObject({ used: 'ui-feature', source: 'floor' });
  });

  it('label-only mode records the agent choice and never uses it', () => {
    const c = resolve([], { repos: [{}], playbook: 'perf-issue' }, 'label-only');
    expect(c).toMatchObject({ used: 'bug-fix', source: 'kind', agentChoice: 'perf-issue', mode: 'label-only' });
  });

  it('accepts figure-it-out only with a procedure, and then marks it designed', () => {
    expect(resolve([], { repos: [{}], playbook: 'figure-it-out', procedure: PROC, playbookWhy: 'odd ticket' })).toMatchObject({ used: 'figure-it-out', source: 'agent', designed: true });
    expect(resolve([], { repos: [{}], playbook: 'figure-it-out' })).toMatchObject({ used: 'bug-fix', designed: false });
  });

  it('keeps only skills that exist, at most when skills are on, and ignores them with a note when off', () => {
    const on = resolve([], { repos: [{}], playbook: 'bug-fix', skills: ['tdd', 'ghost'] }, 'agent', 'bug', SKILLS);
    expect(on.skills).toEqual(['tdd']);
    expect(on.notes.join(' ')).toContain('ghost');
    const off = resolve([], { repos: [{}], playbook: 'bug-fix', skills: ['tdd'] });
    expect(off.skills).toEqual([]);
    expect(off.notes.join(' ')).toContain('skills are off');
  });
});

describe('playbook choice: what the investigator and coder see', () => {
  const ctx = (mode: 'agent' | 'label-only') => ({ paths: { workspace: mkdtempSync(join(tmpdir(), 'pbw-')) }, config: { agent: { playbookChoice: mode } } }) as never;

  it('shows the investigator an index built from the playbooks, with reference ones marked not runnable', () => {
    const text = triageFor(ctx('agent'), { kind: 'bug', labels: [] }, [{ name: 'tdd', description: 'test first' }]);
    expect(text).toContain('How to work this ticket');
    expect(text).toContain('`bug-fix`: ');
    expect(text).toContain('`figure-it-out`: ');
    expect(text).toMatch(/Not runnable yet \(do not choose\): .*`hillclimb`/);
    expect(text).toContain('`tdd`: test first');
    expect(text).toContain('"playbook"');
  });

  it('omits the skills index when skills are off, and the whole section for a label, a floor or label-only', () => {
    expect(triageSection(pbs(), null, 'bug-fix')).not.toContain('Skills (');
    expect(triageFor(ctx('agent'), { kind: 'bug', labels: ['playbook:feature'] }, null)).toBe('');
    expect(triageFor(ctx('agent'), { kind: 'bug', labels: ['security-fix'] }, null)).toBe('');
    expect(triageFor(ctx('label-only'), { kind: 'bug', labels: [] }, null)).toBe('');
  });

  it('writes the runnable playbooks for the investigator to read', () => {
    const ws = mkdtempSync(join(tmpdir(), 'pbf-'));
    const names = writeTriageFiles(ctx('agent'), ws, { kind: 'bug', labels: [] });
    expect(names).toContain('bug-fix');
    expect(names).toContain('figure-it-out');
    expect(names).not.toContain('hillclimb');
    expect(writeTriageFiles(ctx('label-only'), mkdtempSync(join(tmpdir(), 'pbf-')), { kind: 'bug', labels: [] })).toEqual([]);
  });

  it("pastes the chosen playbook into the coder's brief, and the investigator's procedure for figure-it-out; the reviewer gets none", () => {
    const c = ctx('agent');
    const chosen = resolve([], { repos: [{}], playbook: 'perf-issue' });
    expect(playbookSection(c, { kind: 'bug', labels: [] }, 'coder', undefined, chosen)).toContain('Playbook: perf-issue');
    const designed = resolve([], { repos: [{}], playbook: 'figure-it-out', procedure: PROC });
    const text = playbookSection(c, { kind: 'bug', labels: [] }, 'coder', undefined, designed);
    expect(text).toContain('designed by the investigator for this ticket, not a reviewed playbook');
    expect(text).toContain('1. write the check');
    expect(playbookSection(c, { kind: 'bug', labels: [] }, 'reviewer', undefined, chosen)).toBe('');
  });

  it('says plainly when the agent designed its own approach, and shows how the playbook was chosen', () => {
    const designed = resolve([], { repos: [{}], playbook: 'figure-it-out', procedure: PROC, playbookWhy: 'a one-off data fix' });
    expect(choiceAttention(designed)[0]).toContain('No playbook fit this ticket; the agent designed its own approach: a one-off data fix. Review it in the plan.');
    expect(choiceAttention(resolve([], { repos: [{}], playbook: 'bug-fix' }))).toEqual([]);
    expect(choiceLine(resolve(['playbook:feature'], null))).toContain('(by your label)');
    expect(choiceLine(resolve([], { repos: [{}], playbook: 'bug-fix', playbookWhy: 'plain bug' }))).toBe('Playbook: `bug-fix` (chosen by the agent) — plain bug');
    expect(choiceLine(resolve([], null))).toContain('(by ticket kind)');
  });
});

describe('plan schema: playbook fields', () => {
  const base = { ...PLAN, requirements: undefined };
  it('accepts a plan with no playbook fields', () => expect(PlanSchema.safeParse(base).success).toBe(true));

  it('cuts skills to four instead of rejecting', () => {
    const r = PlanSchema.parse({ ...base, playbook: 'bug-fix', skills: ['a', 'b', 'c', 'd', 'e'] });
    expect(r.skills).toHaveLength(4);
  });

  it('accepts figure-it-out with a verifiable check, and rejects it without a procedure or a check, in plain words', () => {
    expect(PlanSchema.safeParse({ ...base, playbook: 'figure-it-out', procedure: PROC }).success).toBe(true);
    const none = PlanSchema.safeParse({ ...base, playbook: 'figure-it-out' });
    expect(none.success ? '' : none.error.message).toContain('needs a procedure');
    const vague = PlanSchema.safeParse({ ...base, playbook: 'figure-it-out', procedure: { ...PROC, proves: ['it will look right to me'] } });
    expect(vague.success ? '' : vague.error.message).toContain('names no check the verification plane can run');
  });
});

describe('playbook choice: through the orchestrator', () => {
  const setLabels = (world: ReturnType<typeof makeWorld>, labels: string[]) =>
    writeFiles(world.dir, { 'tickets/BUG-1.json': JSON.stringify({ id: 'BUG-1', title: 'Order total is wrong', description: 'The order page shows $1.30.', kind: 'bug', labels }) });

  it("gives the coder the agent's chosen playbook and records the comparison for the ticket", async () => {
    const world = makeWorld();
    const deps = world.deps({ plan: { ...PLAN, playbook: 'perf-issue', playbookWhy: 'it is slow' } });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    const coders = deps.runner.calls.filter((c) => c.role === 'coder');
    expect(coders.length).toBeGreaterThan(0);
    for (const c of coders) expect(c.playbookChoice).toMatchObject({ used: 'perf-issue', source: 'agent' });
    const events = deps.log.all('BUG-1').filter((e) => e.type === 'playbook-choice');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ agentChoice: 'perf-issue', engineRule: 'bug-fix', used: 'perf-issue' });
    const body = deps.codehost.all('web')[0]!.body;
    expect(body).toContain('Playbook: `perf-issue` (chosen by the agent) — it is slow');
  });

  it('records a choice for every ticket, even when the agent named nothing', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    await runTicket(deps, 'BUG-1');
    const e = deps.log.all('BUG-1').filter((x) => x.type === 'playbook-choice');
    expect(e).toHaveLength(1);
    expect(e[0]!.payload).toMatchObject({ agentChoice: null, used: 'bug-fix', source: 'kind' });
  });

  it("keeps the owner's label over the agent, and reports it in the PR", async () => {
    const world = makeWorld();
    setLabels(world, ['playbook:feature']);
    const deps = world.deps({ plan: { ...PLAN, playbook: 'perf-issue' } });
    await runTicket(deps, 'BUG-1');
    for (const c of deps.runner.calls.filter((x) => x.role === 'coder')) expect(c.playbookChoice).toMatchObject({ used: 'feature', source: 'label' });
    expect(deps.codehost.all('web')[0]!.body).toContain('(by your label)');
  });

  it('label-only mode ignores the agent', async () => {
    const world = makeWorld();
    world.ctx.config.agent.playbookChoice = 'label-only';
    const deps = world.deps({ plan: { ...PLAN, playbook: 'perf-issue' } });
    await runTicket(deps, 'BUG-1');
    for (const c of deps.runner.calls.filter((x) => x.role === 'coder')) expect(c.playbookChoice).toMatchObject({ used: 'bug-fix', source: 'kind', agentChoice: 'perf-issue' });
  });

  it('a bad choice falls back with a note in the PR and never fails the ticket', async () => {
    const world = makeWorld();
    const deps = world.deps({ plan: { ...PLAN, playbook: 'hillclimb' } });
    const r = await runTicket(deps, 'BUG-1');
    expect(r.outcome).toBe('prs-open');
    expect(deps.codehost.all('web')[0]!.body).toContain('cannot be run yet');
  });

  it('shows the figure-it-out summary under "Needs your eye" and gives the coder the procedure', async () => {
    const world = makeWorld();
    const deps = world.deps({ plan: { ...PLAN, playbook: 'figure-it-out', playbookWhy: 'a one-off fix', procedure: PROC } });
    await runTicket(deps, 'BUG-1');
    const body = deps.codehost.all('web')[0]!.body;
    expect(body).toContain('No playbook fit this ticket; the agent designed its own approach: a one-off fix. Review it in the plan.');
    expect(deps.runner.calls.find((c) => c.role === 'coder')!.playbookChoice?.procedure?.steps).toEqual(PROC.steps);
  });

  it('sends a rejected figure-it-out plan back for a second try with the plain schema error', async () => {
    const world = makeWorld();
    const deps = world.deps({ plan: { ...PLAN, playbook: 'figure-it-out' } });
    await runTicket(deps, 'BUG-1').catch(() => undefined);
    const tries = deps.runner.calls.filter((c) => c.role === 'investigator');
    expect(tries).toHaveLength(2);
    expect(tries[1]!.previousError).toContain('needs a procedure');
  });

  it('prints the comparison with ticket ids only, counts disagreements, and appears in the trace', async () => {
    const world = makeWorld();
    const deps = world.deps({ plan: { ...PLAN, playbook: 'perf-issue' } });
    await runTicket(deps, 'BUG-1');
    const rows = choiceRows(deps.log);
    expect(rows).toHaveLength(1);
    const text = renderChoices(rows).join('\n');
    expect(text).toContain('BUG-1');
    expect(text).toContain('perf-issue');
    expect(text).toContain('on 1 (BUG-1)');
    expect(text).not.toContain('Order total is wrong');
    expect(renderTrace(deps.ctx.paths.state, deps.log, 'BUG-1').join('\n')).toContain('Playbook: `perf-issue` (chosen by the agent)');
  });
});

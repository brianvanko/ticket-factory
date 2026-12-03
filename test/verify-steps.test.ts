import { describe, expect, it } from 'vitest';
import { PlanSchema } from '../src/plan/schema.js';
import { MAX_AGENT_STEPS, MAX_STEP_CHARS, agentSteps, machineSteps, screenSteps, verifySection } from '../src/prset/verify-steps.js';
import { renderPrBody, type RenderInput } from '../src/prset/render.js';
import type { AgentNote, EvidenceManifest } from '../src/verify/evidence.js';
import { manifest, PLAN } from './helpers.js';

// Built from parts so this file holds no address and no credential-shaped string of its own.
const EMAIL = ['someone', 'host.test'].join('@');
const TOKEN = ['sk', 'Zq8rT2vLmN4xK7pW9bY3cD6fGh'].join('-');

const planWith = (extra: Record<string, unknown> = {}) => PlanSchema.parse({ ...PLAN, ...extra });
const noSteps = () => planWith({ verifySteps: undefined });
const note = (verifySteps?: string[]): AgentNote => ({ criteria: [], design: [], proofs: [], doneMeans: '', shownBy: [], notProvenYet: [], dataRequests: [], verifySteps }) as unknown as AgentNote;

const check = (id: string, command: string, passed = true) => ({ id, command, exitCode: passed ? 0 : 1, passed, durationMs: 1 });
const base = manifest({ ticket: 'BUG-1', round: 0, plan: planWith(), repos: [{ name: 'api', baseSha: 'a1b2c3d4e5f6', headSha: '9f8e7d6c5b4a' }], pinned: {}, outDir: '' });
const evidenceWith = (over: Partial<EvidenceManifest> = {}): EvidenceManifest => ({
  ...base,
  levels: [
    { level: 'L0', status: 'passed', checks: [check('L0:api:install', 'npm ci'), check('L0:api:static', 'pnpm lint && pnpm typecheck')] },
    { level: 'L1', status: 'passed', checks: [check('L1:api:unit', 'pnpm test'), check('P1:api:postgres', 'pytest tests/pg', false)] },
    { level: 'L4', status: 'passed', checks: [check('L4:stack:journeys', 'journeys')] },
  ],
  repro: { grade: 'R1', failedOnBase: true, passedOnCandidate: true, detail: 'new tests fail on the base', checks: [check('R1:api:new-tests-fail-on-base', 'npx vitest run src/order.test.ts', false), check('R1:api:new-tests-pass-on-candidate', 'npx vitest run src/order.test.ts')] },
  sealed: { status: 'passed', total: 4, passed: 4, failedCases: [] },
  ...over,
});

describe('screening the steps an agent wrote', () => {
  it('keeps plain steps, in order, and cuts a long one at a word to 200 characters', () => {
    const long = `Open the page and look at the table, then ${'scroll to the bottom and check the totals row '.repeat(8)}`;
    const r = screenSteps(['Run `npm test`; it passes.', long]);
    expect(r.steps).toHaveLength(2);
    expect(r.steps[0]).toBe('Run `npm test`; it passes.');
    expect(r.steps[1]!.length).toBeLessThanOrEqual(MAX_STEP_CHARS);
    expect(r.steps[1]!.endsWith('…')).toBe(true);
    expect(r.dropped).toEqual([]);
  });

  it('drops a step with an email-looking string, and says so without repeating it', () => {
    const r = screenSteps(['Open the app', `Sign in as ${EMAIL} and see the list`, 'Click Save']);
    expect(r.steps).toEqual(['Open the app', 'Click Save']);
    expect(r.dropped).toEqual(['a check step was left out: it contained an email address']);
    expect(JSON.stringify(r)).not.toContain(EMAIL);
  });

  it('drops a step with a token-looking string, and says so without repeating it', () => {
    const r = screenSteps([`Run curl -H "Authorization: Bearer ${TOKEN}" localhost:8000`, 'Run `npm test`']);
    expect(r.steps).toEqual(['Run `npm test`']);
    expect(r.dropped).toEqual(['a check step was left out: it looked like it contained a secret']);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
  });

  it('keeps at most eight steps, ignores anything that is not text, and survives a missing list', () => {
    const r = screenSteps(Array.from({ length: 12 }, (_, i) => `step ${i + 1}`));
    expect(r.steps).toHaveLength(MAX_AGENT_STEPS);
    expect(r.dropped).toEqual([`only the first ${MAX_AGENT_STEPS} check steps are shown`]);
    expect(screenSteps([1, null, '', '   ', 'real step']).steps).toEqual(['real step']);
    expect(screenSteps(undefined)).toEqual({ steps: [], dropped: [] });
  });
});

describe('which steps are shown', () => {
  it('prefers the coder\'s own steps over the investigator\'s', () => {
    expect(agentSteps(planWith({ verifySteps: ['plan step'] }), note(['coder step'])).steps).toEqual(['coder step']);
  });

  it('falls back to the investigator\'s when the coder wrote none, or only steps that were dropped', () => {
    expect(agentSteps(planWith({ verifySteps: ['plan step'] }), note()).steps).toEqual(['plan step']);
    const r = agentSteps(planWith({ verifySteps: ['plan step'] }), note([`mail ${EMAIL}`]));
    expect(r.steps).toEqual(['plan step']);
    expect(r.dropped).toHaveLength(1);
  });

  it('has none when neither wrote any', () => {
    expect(agentSteps(noSteps(), null).steps).toEqual([]);
  });
});

describe('what the engine itself knows', () => {
  it('lists the commands the plane ran once each, the journeys, the hidden cases and the failing-before, passing-after proof', () => {
    const steps = machineSteps(evidenceWith(), planWith(), 'api', ['checkout', 'sign in']);
    expect(steps).toContain('Run `pnpm lint && pnpm typecheck` in api (static checks); it exits 0, as it did for the plane.');
    expect(steps).toContain('Run `pnpm test` in api (unit tests); it exits 0, as it did for the plane.');
    expect(steps).toContain('Journeys that ran in a browser against a throwaway stack and passed: checkout, sign in.');
    expect(steps).toContain('4 of 4 hidden cases passed. They are sealed, so the count is what the plane recorded; you cannot run them yourself.');
    expect(steps).toContain('See the fix work: run `npx vitest run src/order.test.ts` on the base commit a1b2c3d (the new tests fail), then on this branch 9f8e7d6 (they pass).');
  });

  it('leaves out installs, a failed check and the same command twice', () => {
    const ev = evidenceWith();
    ev.levels[1]!.checks.push(check('L1:api:unit-again', 'pnpm test'));
    const text = machineSteps(ev, planWith(), 'api').join('\n');
    expect(text).not.toContain('npm ci');
    expect(text).not.toContain('pytest tests/pg');
    expect(text.match(/Run `pnpm test`/g)).toHaveLength(1);
  });

  it('says nothing about a proof for a change that is not a bug, and nothing about hidden cases that did not run', () => {
    const ev = evidenceWith({ sealed: { status: 'did_not_run', total: 0, passed: 0, failedCases: [], reason: 'no stack' } });
    const text = machineSteps(ev, planWith({ kind: 'feature' }), 'api').join('\n');
    expect(text).not.toContain('See the fix work');
    expect(text).not.toContain('hidden cases');
  });
});

describe('the section', () => {
  it('numbers the agent steps, then the machine block, and is never empty', () => {
    expect(verifySection(['a', 'b'], ['c']).join('\n')).toBe('\n### How to check it yourself\n\n1. a\n2. b\n3. c');
    expect(verifySection([], []).join('\n')).toContain('Nothing to run');
  });
});

describe('in the PR', () => {
  const ticket = { id: 'BUG-1', title: 'Order total is wrong', description: 'd', kind: 'bug', labels: [] } as unknown as RenderInput['ticket'];
  const member = { repo: 'api', number: 4, branch: 'factory/BUG-1', headSha: 'c'.repeat(40) };
  const input = (o: Partial<RenderInput> = {}): RenderInput => ({
    ticket,
    plan: planWith(),
    evidence: evidenceWith(),
    review: { valid: true, review: { verdict: 'approve', reliedOn: ['L4:check'], comments: [], fixable: [], followUps: [] }, problems: [] },
    members: [member],
    mergeOrder: ['api'],
    claims: {},
    ...o,
  });
  const section = (body: string): string => body.slice(body.indexOf('### How to check it yourself'), body.indexOf('### Needs your eye'));

  it('puts "How to check it yourself" right after Evidence, before Needs your eye, outside any fold', () => {
    const evidenceFolder = { api: { sha: 'e'.repeat(40), folder: 'factory-evidence/BUG-1', notes: [], files: [{ path: 'factory-evidence/BUG-1/gifs/home.gif', kind: 'gif' as const, url: 'https://h/home.gif' }] } };
    const body = renderPrBody(input({ evidenceFolder }), 'api');
    expect(body.indexOf('### Evidence')).toBeLessThan(body.indexOf('### How to check it yourself'));
    expect(body.indexOf('### How to check it yourself')).toBeLessThan(body.indexOf('### Needs your eye'));
    expect(body.indexOf('### How to check it yourself')).toBeLessThan(body.indexOf('<details>'));
    expect(section(body)).toContain('1. Start the app with `npm run dev` and open http://localhost:3000/orders/1.');
    expect(section(body)).toContain('Run `pnpm test` in api');
    expect(body).toMatch(/### Needs your eye\n\nNothing outstanding\./);
  });

  it('uses the coder\'s steps when it wrote them', () => {
    const body = renderPrBody(input({ claims: { api: note(['Open /orders/7 and read the total.', 'Run `npm test`; 12 pass.']) } }), 'api');
    expect(section(body)).toContain('1. Open /orders/7 and read the total.');
    expect(section(body)).not.toContain('npm run dev');
  });

  it('falls back to what the engine knows and flags that no manual steps were written', () => {
    const body = renderPrBody(input({ plan: noSteps() }), 'api');
    expect(section(body)).toContain('Run `pnpm test` in api');
    expect(section(body)).not.toContain('npm run dev');
    const needs = body.slice(body.indexOf('### Needs your eye'), body.indexOf('<details>'));
    expect(needs).toContain('- no manual check steps were written');
    expect(body.split('\n')[2]).toContain('Needs your eye');
  });

  it('drops a step with an address or a secret, records that in the technical details, and never prints it', () => {
    const body = renderPrBody(input({ claims: { api: note([`Sign in as ${EMAIL}`, `Send ${TOKEN} in the header`, 'Run `npm test`']) } }), 'api');
    expect(body).not.toContain(EMAIL);
    expect(body).not.toContain(TOKEN);
    expect(section(body)).toContain('1. Run `npm test`');
    expect(body).toContain('#### Check steps left out');
    expect(body).toContain('a check step was left out: it contained an email address');
    expect(body).toContain('a check step was left out: it looked like it contained a secret');
  });

  it('cuts every agent step at a word to 200 characters', () => {
    const long = `Open the report ${'and read every figure in the totals column carefully '.repeat(10)}`;
    const body = renderPrBody(input({ claims: { api: note([long, 'second', 'third']) } }), 'api');
    const first = section(body).split('\n').find((l) => l.startsWith('1. '))!.slice(3);
    expect(first.length).toBeLessThanOrEqual(MAX_STEP_CHARS);
    expect(first.endsWith('…')).toBe(true);
  });
});

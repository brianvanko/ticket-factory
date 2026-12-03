import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { requirementsBlock } from '../src/agents/requirements-block.js';
import { FACTORY_ROOT } from '../src/config.js';
import { PlanSchema } from '../src/plan/schema.js';
import { containsEmail } from '../src/util/pii.js';
import { PLAN } from './helpers.js';

const brief = (name: string): string => readFileSync(join(FACTORY_ROOT, 'src', 'agents', 'briefs', `${name}.md`), 'utf8');

describe('the requirements each role is told about', () => {
  it('has the investigator list every ask of the ticket, with an id and the ticket words, and keeps the list out of the coder\'s hands', () => {
    const inv = brief('investigator');
    expect(inv).toContain('"requirements": [');
    expect(inv).toContain('Every sentence of the ticket\nthat asks for something becomes one requirement');
    expect(inv).toContain('Do not merge two asks into one');
    expect(inv).toContain('The coder cannot change this list.');
  });

  it('has the coder map each requirement to a proof, and never name a file it did not change', () => {
    const coder = brief('coder');
    expect(coder).toContain('"proofs": [');
    expect(coder).toContain('"kind": "test"');
    expect(coder).toContain('Never name a file you did not change.');
    expect(coder).toContain('claimed only');
  });

  it('has the reviewer give a verdict per requirement and say it is an opinion', () => {
    const rev = brief('reviewer');
    expect(rev).toContain('"requirements": [{ "id": "R-1", "verdict": "met | not_met | cannot_tell"');
    expect(rev).toContain('This is your opinion and is shown to the owner as one');
  });

  it('shows the coder and the reviewer the ids, and nothing when the plan listed none', () => {
    const plan = PlanSchema.parse({ ...PLAN, requirements: [{ id: 'R-1', text: 'a merged quantity above 999 is rejected', source: 'the merged total is not checked' }, { id: 'R-2', text: 'the message names the sku' }] });
    const coder = requirementsBlock(plan, 'coder');
    expect(coder).toContain('- R-1: a merged quantity above 999 is rejected (ticket: "the merged total is not checked")');
    expect(coder).toContain('- R-2: the message names the sku');
    expect(coder).toContain('`proofs`');
    expect(requirementsBlock(plan, 'reviewer')).toContain('Give a verdict for each id');
    expect(requirementsBlock(PlanSchema.parse(PLAN), 'coder')).toBe('');
  });

  it('keeps the new brief text free of email addresses', () => {
    for (const name of ['investigator', 'coder', 'reviewer']) expect(containsEmail(brief(name))).toBe(false);
  });

  it('accepts a plan with requirements, rejects a malformed id, and still accepts a plan from before the field existed', () => {
    expect(PlanSchema.safeParse({ ...PLAN, requirements: [{ id: 'R-1', text: 'x' }] }).success).toBe(true);
    expect(PlanSchema.safeParse({ ...PLAN, requirements: [{ id: 'one', text: 'x' }] }).success).toBe(false);
    expect(PlanSchema.parse(PLAN).requirements).toBeUndefined();
  });
});

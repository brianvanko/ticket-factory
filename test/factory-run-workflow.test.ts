import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { FACTORY_ROOT } from '../src/config.js';
import { containsEmail } from '../src/util/pii.js';

const file = join(FACTORY_ROOT, '.github', 'workflows', 'factory-run.yml');
const text = readFileSync(file, 'utf8');
const wf = parse(text) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; 'cancel-in-progress': boolean };
  jobs: { run: { 'runs-on': string[]; environment: string; 'timeout-minutes': number; env: Record<string, string>; steps: { name?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown>; if?: string }[] } };
};
const job = wf.jobs.run;

describe('the factory-run workflow', () => {
  it('starts only by hand, never from anything a stranger can open, comment on or label', () => {
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    for (const bad of ['pull_request', 'pull_request_target', 'issues', 'issue_comment', 'push', 'schedule', 'workflow_run']) expect(text).not.toMatch(new RegExp(`^\\s*${bad}:`, 'm'));
  });

  it('runs on a self-hosted runner, behind an environment, with a time limit and a read-only token', () => {
    expect(job['runs-on']).toEqual(['self-hosted', 'factory']);
    expect(job.environment).toBe('factory');
    expect(job['timeout-minutes']).toBeGreaterThan(0);
    expect(job['timeout-minutes']).toBeLessThanOrEqual(180);
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(JSON.stringify(job['runs-on'])).not.toMatch(/ubuntu|macos-|windows/);
  });

  it('allows one run per ticket at a time and never cancels one that is working', () => {
    expect(wf.concurrency.group).toContain('factory-run-');
    expect(wf.concurrency.group).toContain('inputs.ticket');
    expect(wf.concurrency['cancel-in-progress']).toBe(false);
  });

  it('checks the ticket key first and never pastes the input into a script', () => {
    expect(job.steps[0]!.run).toContain('grep -Eq');
    expect(job.steps[0]!.run).toContain("^[A-Za-z][A-Za-z0-9]*-[0-9]+$");
    expect(job.env.TICKET).toBe('${{ inputs.ticket }}');
    // The only place the input may appear inside a `run:` is as the environment variable.
    for (const s of job.steps) expect(s.run ?? '', s.name ?? s.run).not.toMatch(/\$\{\{\s*inputs\./);
    expect(text.match(/\$\{\{\s*inputs\.ticket\s*\}\}/g)).toHaveLength(2);
  });

  it('puts the credentials on the one step that needs them, and none of a product', () => {
    const withSecrets = job.steps.filter((s) => Object.values(s.env ?? {}).some((v) => v.includes('secrets.')));
    expect(withSecrets).toHaveLength(1);
    expect(withSecrets[0]!.run).toBe('pnpm factory run "$TICKET"');
    const names = Object.keys(withSecrets[0]!.env!).sort();
    expect(names).toEqual(['ANTHROPIC_API_KEY', 'FACTORY_WORKSPACE', 'GITHUB_TOKEN', 'JIRA_API_TOKEN', 'JIRA_EMAIL']);
    expect(text).not.toMatch(/DB_DSN|DATABASE_URL|FLY_API_TOKEN|AWS_/);
    for (const s of job.steps) if (s.uses?.startsWith('actions/checkout')) expect(s.with?.['persist-credentials']).toBe(false);
  });

  it('shows only the ticket\'s status in the job summary, never agent output or a trace', () => {
    const summary = job.steps.find((s) => s.name === 'Summary')!;
    expect(summary.if).toBe('always()');
    expect(summary.run).toContain('factory status');
    expect(summary.run).not.toMatch(/factory (trace|watch|retro)|cat |tail /);
    expect(Object.values(summary.env ?? {}).some((v) => v.includes('secrets.'))).toBe(false);
  });

  it('says in its header that a hosted runner is not supported, and has no email address', () => {
    expect(text).toContain('Do not change `runs-on` to `ubuntu-latest`');
    expect(containsEmail(text)).toBe(false);
  });
});

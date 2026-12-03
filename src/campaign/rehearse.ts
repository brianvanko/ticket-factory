import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { redactEmails } from '../util/pii.js';
import { cloneAt, revParse } from '../util/git.js';
import { Workbench } from '../verify/docker.js';
import { toolchainImage } from '../verify/toolchain.js';
import { rehearsalRepo } from './lint.js';
import type { Campaign, Rehearsal } from './model.js';

/**
 * Runs the repo's own rehearsal command for a step, on a fresh copy of the default branch, in its toolchain container. The
 * install runs first (it needs the network); then the container is taken off every network and the rehearsal runs with none.
 * The command is the owner's: it applies the migration to the synthetic seed and checks the result. The factory never writes it,
 * never points it at a real database (the container has no route to one and holds no credential), and records only its exit
 * status and the last lines it printed, scrubbed.
 */
export async function rehearseStep(ctx: Context, campaign: Campaign, i: number, onStep: (line: string) => void = () => undefined): Promise<Rehearsal> {
  const at = new Date().toISOString();
  const fail = (detail: string): Rehearsal => ({ ok: false, at, detail });
  const step = campaign.steps[i];
  if (!step) return fail(`step ${i + 1} does not exist`);
  const repo = rehearsalRepo(campaign, step);
  const cfg = repo ? ctx.serviceMap.repos[repo] : undefined;
  if (!repo || !cfg) return fail(repo ? `${repo} is not in the service map` : 'the step names no repo');
  const command = cfg.commands.rehearse;
  if (!command) return fail(`${repo} has no commands.rehearse in the service map`);
  const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
  if (!sha) return fail(`branch ${cfg.defaultBranch} not found in ${repo}`);
  const dir = mkdtempSync(join(tmpdir(), 'factory-rehearse-'));
  await cloneAt(cfg.path, sha, dir);
  const bench = new Workbench(await toolchainImage(ctx, cfg.toolchain, onStep), dir, ctx.config.agent.memory);
  try {
    const timeoutMs = ctx.config.verification.commandTimeoutMinutes * 60_000;
    onStep(`${repo}: install`);
    const install = await bench.exec(cfg.commands.install, { timeoutMs });
    if (install.code !== 0) return fail('the install command failed, so the rehearsal could not run');
    if (!(await bench.cutNetwork())) return fail('the container could not be taken off the network, so the rehearsal was not run');
    onStep(`${repo}: rehearse step ${i + 1}`);
    const r = await bench.exec(command, { timeoutMs, env: { FACTORY_REHEARSAL: '1' } });
    if (r.timedOut) return fail('the rehearsal timed out');
    const tail = redactEmails(`${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-3).join(' | ')).slice(0, 300);
    return { ok: r.code === 0, at, detail: r.code === 0 ? 'passed on the synthetic seed' : `exit ${r.code}: ${tail}` };
  } finally {
    await bench.stop();
  }
}

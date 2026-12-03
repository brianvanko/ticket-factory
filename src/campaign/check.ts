import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { cloneAt, revParse } from '../util/git.js';
import { Workbench } from '../verify/docker.js';
import { toolchainImage } from '../verify/toolchain.js';
import type { Campaign } from './model.js';

export interface CheckResult {
  name: string;
  repo: string;
  ok: boolean;
  detail: string;
}

/**
 * Runs invariant or done-check commands on each repo's default branch, in its own toolchain container, on a fresh copy.
 * The commands are the campaign's own, written into a plan the owner approved; they run in the same sandbox as any check.
 */
export async function runChecks(ctx: Context, campaign: Campaign, which: 'invariants' | 'doneChecks', onStep: (line: string) => void = () => undefined): Promise<CheckResult[]> {
  const checks = campaign[which];
  const results: CheckResult[] = [];
  for (const repo of [...new Set(checks.map((c) => c.repo))]) {
    const cfg = ctx.serviceMap.repos[repo];
    if (!cfg) {
      for (const c of checks.filter((x) => x.repo === repo)) results.push({ name: c.name, repo, ok: false, detail: `${repo} is not in the service map` });
      continue;
    }
    const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
    if (!sha) {
      for (const c of checks.filter((x) => x.repo === repo)) results.push({ name: c.name, repo, ok: false, detail: `branch ${cfg.defaultBranch} not found` });
      continue;
    }
    const dir = mkdtempSync(join(tmpdir(), 'factory-campaign-'));
    await cloneAt(cfg.path, sha, dir);
    const image = await toolchainImage(ctx, cfg.toolchain, onStep);
    const bench = new Workbench(image, dir, ctx.config.agent.memory);
    try {
      const timeoutMs = ctx.config.verification.commandTimeoutMinutes * 60_000;
      const install = await bench.exec(cfg.commands.install, { timeoutMs });
      if (install.code !== 0) {
        for (const c of checks.filter((x) => x.repo === repo)) results.push({ name: c.name, repo, ok: false, detail: 'the install command failed, so the check could not run' });
        continue;
      }
      for (const c of checks.filter((x) => x.repo === repo)) {
        onStep(`${repo}: ${c.name}`);
        const r = await bench.exec(c.command, { timeoutMs });
        results.push({ name: c.name, repo, ok: r.code === 0, detail: r.code === 0 ? 'holds' : `exit ${r.code}: ${`${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-3).join(' | ').slice(0, 300)}` });
      }
    } finally {
      await bench.stop();
    }
  }
  return results;
}

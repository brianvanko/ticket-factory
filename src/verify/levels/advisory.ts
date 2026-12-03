import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedFiles } from '../../util/git.js';
import { matchesAny } from '../../util/glob.js';
import { ADVISORY, type Side, tail } from '../check-runner.js';
import { Workbench } from '../docker.js';
import { isConfigured } from '../ladder.js';
import { MUTATION_OUT, mutationFlags } from '../mutation.js';
import { SAST_OUT, sastCounts, sastFlags } from '../sast.js';
import { UNUSED_OUT, unusedCounts, unusedFlags } from '../unused.js';
import { type PlaneRun, safe } from './context.js';

/** M1, U1 and S1: mutation testing, unused code and static analysis. Advisory: they add flags and can never fail the gate. */
export async function advisoryChecks(run: PlaneRun, unitsPassed: boolean): Promise<void> {
  const { changed, flags, unusedReports, logs, work } = run;
  const { config } = run.ctx;
  const checkRunner = run.runner;
  // M1: mutation testing, advisory. Only for a repo that gives a mutation command, and only once its unit tests pass. Surviving
  // mutants and a command that could not run are flags for a person; nothing here can fail the gate or raise it.
  if (unitsPassed) {
    const lim = config.verification.mutation;
    for (const r of changed) {
      const command = r.cfg.commands.mutation;
      if (!command || !isConfigured(command)) continue;
      const files = (await changedFiles(r.dirs.cand, r.baseSha, r.headSha)).filter((f) => f.status !== 'D' && !matchesAny(f.path, r.cfg.testGlobs)).map((f) => f.path);
      if (files.length === 0) continue;
      const { value: v } = await checkRunner.check({
        id: `M1:${r.name}:mutation`,
        repo: r,
        command,
        run: {
          env: { FACTORY_BASE_SHA: r.baseSha, FACTORY_CHANGED_FILES: files.join('\n'), FACTORY_MUTATION_OUT: MUTATION_OUT },
          key: ['m1', files],
          collect: MUTATION_OUT,
          timeoutMs: lim.timeoutMinutes * 60_000,
        },
        on: ADVISORY,
      });
      flags.push(...mutationFlags(r.name, v, lim));
    }
  }

  // U1: unused code and packages, advisory. Only for a repo that gives `commands.unused`, and only once its unit tests pass. Run on the
  // base and the candidate, so only what this change introduced is flagged. A guard written and never called, or a package nothing
  // imports, is a flag for a person; nothing here can fail the gate or raise it.
  if (unitsPassed) {
    const lim = config.verification.unused;
    for (const r of changed) {
      const command = r.cfg.commands.unused;
      if (!command || !isConfigured(command)) continue;
      const runSide = async (side: Side) =>
        (
          await checkRunner.check({
            id: `U1:${r.name}:unused:${side}`,
            repo: r,
            side,
            command,
            run: { env: { FACTORY_BASE_SHA: r.baseSha, FACTORY_UNUSED_SIDE: side, FACTORY_UNUSED_OUT: UNUSED_OUT }, key: ['u1', side], collect: UNUSED_OUT, timeoutMs: lim.timeoutMinutes * 60_000 },
            on: ADVISORY,
          })
        ).value;
      const cand = await runSide('cand');
      const base = await runSide('base');
      await r.benches.base.stop();
      const res = unusedFlags(r.name, base, cand, lim);
      flags.push(...res.flags);
      if (res.cand) run.progress(`U1:${r.name}: ${unusedCounts(res.cand)}`);
      unusedReports.set(r.name, { base: res.base, cand: res.cand });
    }
  }

  // S1: static analysis of the code (SAST), advisory. Only for a repo that gives `commands.sast`, and only once its unit tests pass. Run on
  // the base and the candidate, so only a finding this change introduced is flagged. It never fails the gate and never raises it.
  if (unitsPassed) {
    const lim = config.verification.sast;
    for (const r of changed) {
      const command = r.cfg.commands.sast;
      if (!command || !isConfigured(command)) continue;
      const env = (side: Side) => ({ FACTORY_BASE_SHA: r.baseSha, FACTORY_SAST_SIDE: side, FACTORY_SAST_OUT: SAST_OUT });
      // With `verification.sast.image` the command runs in that tool image (the checkout copied in, the repo's install not run), for
      // a repo whose own toolchain image cannot host the tool. Otherwise it runs in the repo's toolchain like the other checks.
      const inImage = async (side: Side) => {
        const id = `S1:${r.name}:sast:${side}`;
        const bench = new Workbench(lim.image!, r.dirs[side], config.agent.memory);
        try {
          run.progress(`${id}: ${command}`);
          const res = await bench.exec(command, { env: env(side), logFile: join(logs, `${safe(id)}.log`), timeoutMs: lim.timeoutMinutes * 60_000 });
          let collected: string | null = null;
          if (res.code === 0) {
            const out = join(work, 'collected', safe(id));
            if (await bench.copyOut(SAST_OUT, out)) collected = readFileSync(out, 'utf8');
          }
          return { exitCode: res.code, timedOut: res.timedOut, tail: tail(res), collected };
        } finally {
          await bench.stop();
        }
      };
      const runSide = async (side: Side) =>
        lim.image
          ? inImage(side)
          : (
              await checkRunner.check({
                id: `S1:${r.name}:sast:${side}`,
                repo: r,
                side,
                command,
                run: { env: env(side), key: ['s1', side], collect: SAST_OUT, timeoutMs: lim.timeoutMinutes * 60_000 },
                on: ADVISORY,
              })
            ).value;
      const cand = await runSide('cand');
      const base = await runSide('base');
      await r.benches.base.stop();
      const res = sastFlags(r.name, base, cand, lim);
      flags.push(...res.flags);
      if (res.cand) run.progress(`S1:${r.name}: ${sastCounts(res.cand)}`);
    }
  }
}

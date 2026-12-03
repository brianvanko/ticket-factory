import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedFiles } from '../../util/git.js';
import { matchesAny } from '../../util/glob.js';
import { sha256 } from '../cache.js';
import { type PlaneRun, shq } from './context.js';

/** R1: tests the change added or edited must fail on the base commit and pass on the candidate (a bug ticket). */
export async function reproFromTests(run: PlaneRun, unitsPassed: boolean): Promise<void> {
  const { changed, input, r1Tests, reproChecks } = run;
  const checkRunner = run.runner;
  // R1: tests the change added or edited must fail on the base commit.
  if (unitsPassed && input.plan.kind === 'bug') {
    for (const r of changed) {
      const tests = (await changedFiles(r.dirs.cand, r.baseSha, r.headSha)).filter((f) => f.status !== 'D' && matchesAny(f.path, r.cfg.testGlobs)).map((f) => f.path);
      if (tests.length === 0) continue;
      const command = `${r.cfg.commands.testFiles} ${tests.map(shq).join(' ')}`;
      const id = `R1:${r.name}:new-tests-fail-on-base`;
      // Passing means the command FAILED on the base (expectFail): a timeout or a failed install is not a reproduction.
      const onBaseCheck = await checkRunner.check({
        id,
        repo: r,
        command,
        side: 'base',
        run: {
          key: ['r1', tests.map((t) => sha256(readFileSync(join(r.dirs.cand, t))))],
          expectFail: true,
          prepare: async () => {
            for (const t of tests) await r.benches.base.copyIn(join(r.dirs.cand, t), t);
          },
        },
      });
      const failed = onBaseCheck.status === 'passed';
      reproChecks.push(onBaseCheck.check);
      // Failing on base is half of it. The same focused command must pass on the candidate, or a test that merely fails to
      // load on base (and is left out of the candidate's test discovery) would earn the grade.
      let passesOnCandidate = false;
      if (failed) {
        const idC = `R1:${r.name}:new-tests-pass-on-candidate`;
        const onCand = await checkRunner.check({ id: idC, repo: r, command, run: { key: ['r1c', tests.map((t) => sha256(readFileSync(join(r.dirs.cand, t))))] } });
        passesOnCandidate = onCand.status === 'passed';
        reproChecks.push(onCand.check);
      }
      if (failed && passesOnCandidate) {
        run.r1 = true;
        for (const t of tests) r1Tests.push({ repo: r.name, path: t });
      }
      // The base container is only needed here. Stop it now to keep disk use down.
      await r.benches.base.stop();
    }
  }
}

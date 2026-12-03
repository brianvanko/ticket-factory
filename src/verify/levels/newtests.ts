import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedFiles } from '../../util/git.js';
import { matchesAny } from '../../util/glob.js';
import { sha256 } from '../cache.js';
import { type RunResult } from '../check-runner.js';
import { isConfigured } from '../ladder.js';
import { detectRunner } from '../overlay.js';
import { baseVerdict, collectedFrom, readsPerFile, verbosityFor } from '../test-run.js';
import { type PlaneRun, derived, shq } from './context.js';

/** T1: does the repo's own runner run each test file the change added or changed, and for a feature or chore does it fail on the base? Advisory. */
export async function newTests(run: PlaneRun, unitsPassed: boolean): Promise<void> {
  const { changed, flags, input, newTestRuns, reproChecks } = run;
  const checkRunner = run.runner;
  // T1: does the repo's own runner run each test file the change added or changed, and for a feature or chore, does the file fail on the base
  // commit (a new test of new behaviour should)? Read from the runner's own per-file result lines, never from an exit code: "no test files
  // found" is not a pass and not a failure. Advisory: a file the runner skipped is flagged, nothing here can fail the gate or move the
  // reproduction grade (a bug ticket keeps its own R1 check above). Per file, not per test.
  if (unitsPassed) {
    for (const r of changed) {
      const changedTestFiles = (await changedFiles(r.dirs.cand, r.baseSha, r.headSha)).filter((f) => f.status !== 'D' && matchesAny(f.path, r.cfg.testGlobs));
      if (changedTestFiles.length === 0) continue;
      const tests = changedTestFiles.map((f) => f.path);
      const runner = detectRunner(r.cfg, r.dirs.cand);
      if (!readsPerFile(runner) || !isConfigured(r.cfg.commands.testFiles)) {
        for (const t of tests) newTestRuns.push({ repo: r.name, path: t, collected: null, passesOnCandidate: null, base: 'not-checked' });
        reproChecks.push(derived(`T1:${r.name}:tests-collected`, r.name, 'read the runner output per test file', true, `not checked: ${runner ? `the ${runner} runner's output is not read per file` : 'no test runner the factory reads was detected'}`));
        continue;
      }
      const command = `${r.cfg.commands.testFiles}${verbosityFor(runner)} ${tests.map(shq).join(' ')}`;
      const hashes = tests.map((t) => sha256(readFileSync(join(r.dirs.cand, t))));
      const idC = `T1:${r.name}:new-tests-run-on-candidate`;
      const onCandRun = await checkRunner.check({ id: idC, repo: r, command, run: { key: ['t1c', hashes], outcomesFor: { files: tests, runner } } });
      const vc = onCandRun.value;
      const candRan = !vc.installFailed && !vc.timedOut;
      reproChecks.push(onCandRun.check);
      const feature = input.plan.kind !== 'bug';
      let onBase: RunResult | undefined;
      // Only a file the runner really ran on the candidate is worth asking the base about.
      if (feature && candRan && tests.some((t) => vc.outcomes?.[t] === 'passed')) {
        const idB = `T1:${r.name}:new-tests-fail-on-base`;
        // The check is "passed" when it did what it is for: at least one new test fails without the change, read from the runner's
        // per-file lines and not from the exit code. Evidence only, never gated.
        const onBaseCheck = await checkRunner.check({
          id: idB,
          repo: r,
          side: 'base',
          command,
          run: {
            key: ['t1b', hashes],
            expectFail: true,
            outcomesFor: { files: tests, runner },
            prepare: async () => {
              for (const t of tests) await r.benches.base.copyIn(join(r.dirs.cand, t), t);
            },
          },
          passes: (v) => tests.some((t) => baseVerdict(v.outcomes?.[t], !v.installFailed && !v.timedOut) === 'fails'),
        });
        onBase = onBaseCheck.value;
        reproChecks.push(onBaseCheck.check);
        await r.benches.base.stop();
      }
      for (const f of changedTestFiles) {
        const out = vc.outcomes?.[f.path];
        const collected = collectedFrom(out, candRan);
        if (collected === false) {
          flags.push({
            kind: 'test-not-collected',
            repo: r.name,
            file: f.path,
            detail: `The change ${f.status === 'A' ? 'adds' : 'changes'} ${f.path} but the repo's test runner did not run it (its include pattern may not match this file name); the tests in it prove nothing until it is collected.`,
          });
        }
        newTestRuns.push({
          repo: r.name,
          path: f.path,
          collected,
          passesOnCandidate: candRan ? out === 'passed' : null,
          base: !feature ? 'not-checked' : !onBase ? 'could-not-run' : baseVerdict(onBase.outcomes?.[f.path], !onBase.installFailed && !onBase.timedOut),
        });
      }
    }
  }
}

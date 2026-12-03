import { type Check } from '../evidence.js';
import { isConfigured } from '../ladder.js';
import { type PlaneRun } from './context.js';

/** L0: static checks (install, then the repo's own typecheck or lint). */
export function staticLevel(run: PlaneRun): Promise<boolean> {
  const { changed } = run;
  const checkRunner = run.runner;
  return run.level(
    'L0',
    async () => {
      const checks: Check[] = [];
      // A repo with no static check configured has proven nothing at this level: the level is not run, not passed.
      if (changed.some((r) => !isConfigured(r.cfg.commands.l0))) return checks;
      for (const r of changed) {
        const inst = (await checkRunner.check({ id: `L0:${r.name}:install`, repo: r, command: r.cfg.commands.install, run: { isInstall: true } })).check;
        checks.push(inst);
        if (inst.passed) checks.push((await checkRunner.check({ id: `L0:${r.name}:static`, repo: r, command: r.cfg.commands.l0, baseline: 'compare' })).check);
      }
      return checks;
    },
    run.notConfiguredNote(changed, 'l0', 'static check') ?? 'no repos changed',
  );
}

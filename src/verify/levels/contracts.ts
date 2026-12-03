import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../cache.js';
import { type Check } from '../evidence.js';
import { contractApplies, isConfigured } from '../ladder.js';
import { breakingChanges } from '../openapi-diff.js';
import { type PlaneRun, derived } from './context.js';

/** L2: contracts between the changed repos (the provider's generated spec, what it breaks, and what consumers compile against). */
export function contractsLevel(run: PlaneRun): Promise<boolean> {
  const { changed, input, repos, specs } = run;
  const checkRunner = run.runner;
  return run.level(
    'L2',
    async () => {
      const checks: Check[] = [];
      for (const r of Object.values(repos)) {
        if (r.cfg.contract.provides) specs[r.name] = join(r.dirs.base, r.cfg.contract.provides.spec);
      }
      for (const r of changed) {
        const p = r.cfg.contract.provides;
        if (!p) continue;
        // The generator must exit 0 and write the spec: no file is a failed check, not a pass.
        const gen = await checkRunner.check({ id: `L2:${r.name}:spec-generates`, repo: r, command: p.generate, run: { collect: p.spec }, on: { unreadable: 'fail' } });
        checks.push(gen.check);
        const v = gen.value;
        if (v.exitCode !== 0 || v.collected === null) continue;
        const generated = join(input.outDir, 'contract', `${r.name}.openapi.json`);
        mkdirSync(join(input.outDir, 'contract'), { recursive: true });
        writeFileSync(generated, v.collected);
        specs[r.name] = generated;
        const committed = existsSync(join(r.dirs.cand, p.spec)) ? readFileSync(join(r.dirs.cand, p.spec), 'utf8') : '';
        checks.push(derived(`L2:${r.name}:spec-in-sync`, r.name, `compare generated ${p.spec} with the committed file`, committed === v.collected, committed === v.collected ? undefined : `${p.spec} is stale: regenerate and commit it`));
        const breaking = breakingChanges(JSON.parse(readFileSync(join(r.dirs.base, p.spec), 'utf8')), JSON.parse(v.collected));
        checks.push(derived(`L2:${r.name}:no-breaking-change`, r.name, 'OpenAPI breaking-change diff, base vs candidate', breaking.length === 0, breaking.slice(0, 5).join('; ') || undefined));
      }
      for (const r of Object.values(repos)) {
        const c = r.cfg.contract.consumes;
        if (!c || !(r.changed || repos[c.from]?.changed)) continue;
        const spec = specs[c.from];
        if (!spec) continue;
        const command = isConfigured(r.cfg.commands.l0) ? `${c.generate} && ${r.cfg.commands.l0}` : c.generate;
        const id = `L2:${r.name}:compiles-against-${c.from}-spec`;
        const consumed = await checkRunner.check({
          id,
          repo: r,
          command,
          run: {
            env: { [c.specEnv]: '/contract/openapi.json' },
            key: ['spec', sha256(readFileSync(spec))],
            collect: c.output,
            prepare: () => r.benches.cand.copyIn(spec, '/contract/openapi.json'),
          },
        });
        checks.push(consumed.check);
        const v = consumed.value;
        if (v.collected === null && v.exitCode === 0) {
          checks.push(derived(`L2:${r.name}:types-produced`, r.name, `${c.generate} must produce ${c.output}`, false, `${c.output} was not produced`));
        }
        if (v.collected !== null) {
          const same = readFileSync(join(r.dirs.cand, c.output), 'utf8') === v.collected;
          checks.push(derived(`L2:${r.name}:types-in-sync`, r.name, `compare generated ${c.output} with the committed file`, same, same ? undefined : `${c.output} is stale: regenerate it from the ${c.from} spec and commit it`));
        }
      }
      return checks;
    },
    'no contract is defined between the changed repos',
    // A repo that is part of an API relationship but has no contract configured stays a gap; otherwise L2 does not apply.
    contractApplies(
      changed.map((r) => ({ name: r.name, consumes: r.cfg.consumes, contract: r.cfg.contract })),
      Object.values(run.ctx.serviceMap.repos),
    ),
  );
}

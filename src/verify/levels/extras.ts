import { join } from 'node:path';
import { loadBundle } from '../../design/bundle.js';
import { checkCoverage } from '../../design/coverage.js';
import { type RepoScan, scanPair } from '../../security/bump.js';
import { overlayDirs, runOverlay } from '../overlay.js';
import { removableFlags } from '../unused.js';
import { runVisual } from '../visual.js';
import { type PlaneRun } from './context.js';

/** What a person asked for that is not a level: the owner's acceptance overlay, the design comparison, ticket criteria and the vulnerability scan of a bump. */
export async function ownerChecks(run: PlaneRun): Promise<void> {
  const { acceptanceDir, changed, flags, input, overlays, repos, unusedReports } = run;
  const { paths } = run.ctx;
  // Hidden acceptance tests a person wrote as an overlay on the repo's own tests (see verify/overlay.ts).
  for (const o of overlayDirs(acceptanceDir, changed.map((r) => r.name))) {
    run.progress(`running the owner's acceptance tests for ${o.repo}`);
    const res = await runOverlay(run.ctx, repos[o.repo]!.cfg, repos[o.repo]!.dirs.cand, o.dir).catch((e: Error) => ({ passed: null as boolean | null, detail: e.message.slice(0, 200) }));
    overlays.push({ repo: o.repo, passed: res.passed, detail: res.detail });
  }

  // A UI change is compared with the owner's reference images: build Storybook, render the named stories, diff.
  const design = loadBundle(paths.workspace, { id: input.ticket, description: '' });
  if (design && design.images.length > 0) {
    const ui = changed.find((r) => r.cfg.ui?.visual);
    if (!ui) run.visual = { status: 'did_not_run', cases: [], passBelow: 0, failAbove: 0, reason: 'the ticket has reference images but no changed repo has ui.visual configured' };
    else {
      run.progress(`comparing ${ui.name}'s stories with the reference design`);
      run.visual = await runVisual(run.ctx, ui.cfg, ui.dirs.cand, design, input.design ?? [], join(input.outDir, 'visual')).catch((e: Error) => ({ status: 'did_not_run' as const, cases: [], passBelow: 0, failAbove: 0, reason: e.message.slice(0, 200) }));
    }
  }

  // Every acceptance criterion in the ticket must be tied to a test or story that exists in the candidate.
  if (input.criteria && input.criteria.texts.length > 0) {
    run.criteriaResult = checkCoverage(input.criteria.texts, input.criteria.claims, changed.map((r) => r.dirs.cand));
  }

  // A dependency bump is also judged by a vulnerability scan of the base and the candidate, run here, not by the agent.
  if (input.bump) {
    const scans: RepoScan[] = [];
    for (const r of changed) {
      run.progress(`scanning ${r.name} for known vulnerabilities (before and after)`);
      scans.push(await scanPair(run.ctx, r.name, r.dirs.base, r.dirs.cand));
    }
    run.security = { repos: scans };
    // An advisory against a package the code never imports is fixed by removing it, not by upgrading it.
    for (const sc of scans) {
      const u = unusedReports.get(sc.repo);
      if (u) flags.push(...removableFlags(sc.repo, sc.before.filter((a) => (input.bump!.advisories.length === 0 ? true : input.bump!.advisories.includes(a.id))), u.base, u.cand));
    }
  }
}

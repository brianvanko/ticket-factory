import { changedFiles, pathsWithAddedEmail } from '../../util/git.js';
import { matchesAny } from '../../util/glob.js';
import { containsEmail } from '../../util/pii.js';
import { gateConfigFlagsFor } from '../gate-config-read.js';
import { type PlaneRun } from './context.js';

/** What the patch touched, read from git before the checkouts are removed, for the requirements table and for edits to what the checks run. */
export async function changeFacts(run: PlaneRun, unitsPassed: boolean): Promise<void> {
  const { changed, flags, input } = run;
  // What the patch touched, read before the checkouts are removed: the requirements table needs it to decide what is shown.
  const touched: { repo: string; path: string }[] = [];
  const touchedTests: { repo: string; path: string }[] = [];
  // For a requirement tagged with a constraint: every path the patch touched (a deleted file counts) and, only if one asks, the paths
  // that gained an email address. Read from git here, so no claim can stand in for it.
  const touchedAll: { repo: string; path: string }[] = [];
  const emailAdds: { repo: string; path: string }[] = [];
  const wantsEmailCheck = (input.plan.requirements ?? []).some((q) => q.constraint?.kind === 'no-email-added');
  for (const r of changed) {
    const changedList = await changedFiles(r.dirs.cand, r.baseSha, r.headSha);
    // Edits to what the checks run (a test script, a test runner's config) are flagged for a person to read first. Advisory.
    flags.push(...(await gateConfigFlagsFor(r.name, r.dirs.cand, r.baseSha, r.headSha, changedList)));
    for (const f of changedList) {
      touchedAll.push({ repo: r.name, path: f.path });
      if (f.status === 'D') continue;
      touched.push({ repo: r.name, path: f.path });
      if (matchesAny(f.path, r.cfg.testGlobs)) touchedTests.push({ repo: r.name, path: f.path });
    }
    if (wantsEmailCheck) for (const path of await pathsWithAddedEmail(r.dirs.cand, r.baseSha, r.headSha, containsEmail)) emailAdds.push({ repo: r.name, path });
  }
  run.reqFacts = { changed: touched, changedTests: touchedTests, unitsPassed, patch: { touched: touchedAll, emailAdds } };
}

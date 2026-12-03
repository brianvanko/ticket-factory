import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildFixtures, variantPatch } from '../../fixtures/build-fixtures.js';
import { FakeRunner } from '../agents/fake-runner.js';
import type { Context } from '../config.js';
import { runTicket, type RunResult } from '../orchestrator.js';
import { wire } from '../wiring.js';
import { approveSealed } from './commands.js';
import { draftSealed } from './draft.js';
import { liveCaseFiles } from './paths.js';

/**
 * Selftest for drafted hidden cases. It uses the fake runner for the drafter (no model) and the real stack for everything else: the
 * drafts are run on the demo API's base commit, then the plane runs the canned bug ticket twice, before and after the owner approves.
 */

/** Points the live sealed folder at an empty folder of this scenario and puts the quarantine beside it, so nothing outside the scenario's state is touched. */
export function sealedDraftPaths(ctx: Context): void {
  const root = join(ctx.paths.state, 'sealed-ws');
  ctx.paths.sealed = join(root, 'cases');
  ctx.paths.sealedProposed = join(root, 'proposed');
  mkdirSync(ctx.paths.sealed, { recursive: true });
}

/** One run of the canned bug ticket with the known fix, on its own state and its own copy of the fixture repos. */
async function cannedFix(ctx: Context, tag: string, progress: (line: string) => void): Promise<RunResult> {
  const c = structuredClone(ctx);
  c.paths.state = join(ctx.paths.state, tag);
  mkdirSync(c.paths.state, { recursive: true });
  const fixtures = join(c.paths.state, 'repos');
  buildFixtures(fixtures);
  for (const [name, repo] of Object.entries(c.serviceMap.repos)) repo.path = join(fixtures, name);
  Object.assign(c.config.adapters, { tracker: 'file', codehost: 'local' });
  c.config.verification.repairRounds = 0;
  const plan = JSON.parse(readFileSync(join(c.paths.root, 'fixtures/plans', 'BUG-1.json'), 'utf8')) as { ticket: string; repos: { name: string; dependsOn?: string[] }[] };
  const patches = Object.fromEntries(Object.keys(c.serviceMap.repos).flatMap((repo) => {
    const patch = variantPatch(fixtures, repo, 'human-fix');
    return patch === null ? [] : [[repo, patch]];
  }));
  plan.repos = plan.repos.filter((r) => r.name in patches).map((r) => ({ ...r, dependsOn: (r.dependsOn ?? []).filter((d) => d in patches) }));
  const wired = wire(c, new FakeRunner({ plan, patches }), { ticketsDir: join(c.paths.root, 'fixtures/tickets'), plane: { useCache: true, onProgress: progress } });
  try {
    return await runTicket(wired, 'BUG-1');
  } finally {
    wired.log.close();
  }
}

const COVERS_CUSTOMER = { slug: 'customer-name-on-order', why: 'The order detail names the customer who placed it.', case: { name: 'Order detail names the customer', steps: [{ target: 'api', path: '/orders/1', expect: { status: 200, json: { customer: 'Ada Lovelace' } } }] } };
// The demo API reports the total in dollars on the base commit, and in cents only after the known fix, so this draft cannot pass on the base.
const TOTAL_IN_CENTS = { slug: 'total-in-cents', why: 'The API reports an order total in whole cents.', case: { name: 'Order total is in cents', steps: [{ target: 'api', path: '/orders/1', expect: { status: 200, json: { totalCents: 12999 } } }] } };

export async function sealedDraftQuarantine(ctx: Context, progress: (line: string) => void): Promise<string[]> {
  const p: string[] = [];
  const want = (ok: boolean, message: string): void => void (ok || p.push(message));
  const quarantine = join(ctx.paths.sealedProposed, 'api');

  // 1. The drafter (fake) drafts two cases. Each is run on the base commit of the demo API in a real throwaway stack.
  const drafted = await draftSealed(ctx, new FakeRunner({ plan: {}, patches: {}, sealedDraft: { cases: [COVERS_CUSTOMER, TOTAL_IN_CENTS] } }), 'api');
  want(drafted.ok && drafted.drafted === 2, `drafting: ${JSON.stringify(drafted)}`);
  want(drafted.passing === 1 && drafted.notPassing === 1, `the base run should pass one draft and fail the other: ${JSON.stringify(drafted)}`);
  want(JSON.stringify(drafted).includes('Ada') === false, 'the result of drafting carries case text');
  const files = readdirSync(quarantine).sort();
  want(files.join() === '01-customer-name-on-order.json,02-total-in-cents.json,INDEX.md,drafts.json', `the quarantine holds ${files.join(', ')}`);
  want((liveCaseFiles(ctx.paths.sealed) ?? []).length === 0, 'a draft reached the live sealed folder');

  // 2. A real run of the plane sees no live case: the drafts are not run and not counted.
  const before = (await cannedFix(ctx, 'run-before', progress)).evidence;
  want(before?.sealed.status === 'did_not_run' && before.sealed.total === 0, `sealed before approval: ${JSON.stringify(before?.sealed)}`);
  want(Boolean(before?.reasons.some((x) => x.includes('sealed cases did NOT run'))), `reasons before approval: ${before?.reasons.join('; ')}`);
  want(before?.gate === 'flagged', `gate before approval is ${before?.gate}`);

  // 3. The owner approves. The draft that did not pass on the current code stays a draft without --force.
  const refused = approveSealed(ctx, 'api', { cases: ['02'], who: 'selftest' });
  want(refused.moved.length === 0 && refused.refused.length === 1, `approving a failing draft: ${JSON.stringify(refused)}`);
  const approved = approveSealed(ctx, 'api', { cases: ['01'], who: 'selftest' });
  want(approved.moved.length === 1 && approved.moved[0]?.file === '01-customer-name-on-order.json', `approving a passing draft: ${JSON.stringify(approved)}`);
  want(liveCaseFiles(ctx.paths.sealed)?.join() === '01-customer-name-on-order.json', `live folder: ${liveCaseFiles(ctx.paths.sealed)?.join()}`);

  // 4. The next run counts exactly the approved case. The draft left in the quarantine is still not counted.
  const after = (await cannedFix(ctx, 'run-after', progress)).evidence;
  want(after?.sealed.total === 1 && after.sealed.status === 'passed', `sealed after approval: ${JSON.stringify(after?.sealed)}`);
  want(readdirSync(quarantine).includes('02-total-in-cents.json'), 'the unapproved draft left the quarantine');
  return p;
}

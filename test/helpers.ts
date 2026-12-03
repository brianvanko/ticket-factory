import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FakeRunner, type FakeScript } from '../src/agents/fake-runner.js';
import { Limits } from '../src/budget/limits.js';
import { FACTORY_ROOT, loadContext, type Context } from '../src/config.js';
import { FileTracker } from '../src/intake/tracker.js';
import { EventLog } from '../src/log/eventlog.js';
import type { Deps } from '../src/orchestrator.js';
import { LocalCodeHost } from '../src/prset/local-codehost.js';
import type { Recap } from '../src/primitives/recap.js';
import { decideGate, type EvidenceManifest, type Flag, type LevelResult } from '../src/verify/evidence.js';
import type { Verifier, VerifyInput } from '../src/verify/verifier.js';
import { gitEnv } from '../src/util/git.js';

const ENV = gitEnv({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' });

export function sh(cwd: string, cmd: string, args: string[], input?: string, allowFailure = false): string {
  try {
    return execFileSync(cmd, args, { cwd, env: ENV, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    if (allowFailure) return '';
    throw err;
  }
}

export function makeRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  sh(dir, 'git', ['init', '-q', '-b', 'main']);
  writeFiles(dir, files);
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '-m', 'base']);
  return sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** Builds a patch by editing a throwaway clone of `repo`. */
export function patchFor(repo: string, edit: (dir: string) => void): string {
  const work = mkdtempSync(join(tmpdir(), 'factory-test-patch-'));
  sh(work, 'git', ['clone', '-q', repo, '.']);
  edit(work);
  sh(work, 'git', ['add', '-A']);
  return sh(work, 'git', ['diff', '--cached', '--binary']);
}

export const PLAN = {
  ticket: 'BUG-1',
  kind: 'bug',
  summary: 'Order total is wrong',
  rootCause: 'The API returns dollars where the contract says cents.',
  repos: [
    { name: 'web', task: 'Read totalCents', criteria: [] },
    { name: 'api', task: 'Return totalCents', criteria: [] },
  ],
  repro: { name: 'order page', steps: [{ target: 'web', path: '/orders/1', expect: { status: 200, bodyContains: ['$129.99'] } }] },
  targetLevel: 'L4',
  doneMeans: 'The order page shows $129.99.',
  verifySteps: [
    'Start the app with `npm run dev` and open http://localhost:3000/orders/1.',
    'The order total reads $129.99.',
    'Run `curl -s localhost:8000/orders/1`; the JSON has totalCents 12999.',
  ],
};

export interface World {
  dir: string;
  ctx: Context;
  repos: { api: string; web: string };
  patches: { api: string; web: string };
  open(): { log: EventLog; tracker: FileTracker; codehost: LocalCodeHost; limits: Limits };
  deps(script: Partial<FakeScript>, verifier?: Verifier): Deps & { runner: FakeRunner; tracker: FileTracker; codehost: LocalCodeHost };
}

/** Two small git repos, a ticket, a service map and an empty state directory. No Docker. */
export function makeWorld(budgets?: Partial<Context['config']['budgets']>): World {
  const dir = mkdtempSync(join(tmpdir(), 'factory-test-'));
  const repos = { api: join(dir, 'repos', 'api'), web: join(dir, 'repos', 'web') };
  makeRepo(repos.api, { 'src/order.ts': 'export const total = 129.99;\n', 'src/order.spec.ts': "expect(total).toBe(129.99);\nexpect(1).toBe(1);\n", '.github/workflows/ci.yml': 'name: ci\n' });
  makeRepo(repos.web, { 'src/page.ts': 'export const show = (o: any) => o.total;\n' });
  writeFiles(dir, {
    'tickets/BUG-1.json': JSON.stringify({ id: 'BUG-1', title: 'Order total is wrong', description: 'The order page shows $1.30.', kind: 'bug' }),
    'service-map.yaml': ['api', 'web']
      .map(
        (n) =>
          `  ${n}:\n    path: ${repos[n as 'api' | 'web']}\n    service: ${n}\n    consumes: [${n === 'web' ? 'api' : ''}]\n    commands: { install: "true", l0: "true", l1: "true", testFiles: "true" }\n    stack: { dockerfile: none, imageEnv: ${n.toUpperCase()}_IMAGE, l3: { profile: ${n}, journeys: l3-${n} } }\n`,
      )
      .join('')
      .replace(/^/, 'repos:\n'),
  });
  const ctx = loadContext({ root: FACTORY_ROOT, state: join(dir, 'state'), serviceMapFile: join(dir, 'service-map.yaml') });
  ctx.config = structuredClone(ctx.config);
  // A test that wants the retro after a ticket turns it on and gives the service its own workspace folder; by default nothing is written into the demo workspace.
  ctx.config.service.retro = false;
  Object.assign(ctx.config.budgets, budgets ?? {});
  const patches = {
    api: patchFor(repos.api, (d) => writeFiles(d, { 'src/order.ts': 'export const totalCents = 12999;\n' })),
    web: patchFor(repos.web, (d) => writeFiles(d, { 'src/page.ts': 'export const show = (o: any) => o.totalCents / 100;\n' })),
  };
  const open = () => {
    const log = new EventLog(join(ctx.paths.state, 'events.db'));
    return {
      log,
      tracker: new FileTracker(join(dir, 'tickets'), ctx.paths.state),
      codehost: new LocalCodeHost(ctx.serviceMap, ctx.paths.state),
      limits: new Limits(log, ctx.config.budgets),
    };
  };
  return {
    dir,
    ctx,
    repos,
    patches,
    open,
    deps(script, verifier = new FakeVerifier()) {
      const runner = new FakeRunner({ plan: PLAN, patches, ...script });
      return { ctx, ...open(), runner, verifier };
    },
  };
}

export interface FakeVerifierOptions {
  /** Return a failing L1 for these rounds. */
  failRounds?: number[];
  /** For these rounds L3 and L4 could not run because of a Docker problem (not run, flagged), as the plane reports it. */
  infraRounds?: number[];
  flags?: Flag[];
  /** A recap to put in the manifest, as the plane does for a repo with a primitive map. */
  recap?: Recap[];
}

export class FakeVerifier implements Verifier {
  calls: VerifyInput[] = [];
  constructor(private readonly opts: FakeVerifierOptions = {}) {}

  async verify(input: VerifyInput): Promise<EvidenceManifest> {
    this.calls.push(input);
    return manifest(input, { failL1: this.opts.failRounds?.includes(input.round) ?? false, infra: this.opts.infraRounds?.includes(input.round) ?? false, flags: this.opts.flags ?? [], recap: this.opts.recap });
  }
}

export function manifest(input: VerifyInput, o: { failL1?: boolean; infra?: boolean; flags?: Flag[]; recap?: Recap[] } = {}): EvidenceManifest {
  const check = (id: string, passed = true) => ({ id, command: 'true', exitCode: passed ? 0 : 1, passed, durationMs: 1 });
  const levels: LevelResult[] = [
    { level: 'L0', status: 'passed', checks: [check('L0:api:static')] },
    { level: 'L1', status: o.failL1 ? 'failed' : 'passed', checks: [check('L1:api:unit', !o.failL1)] },
    ...(['L2', 'L3', 'L4'] as const).map((level) => ({
      level,
      status: o.failL1 || (o.infra && level !== 'L2') ? ('not_run' as const) : ('passed' as const),
      checks: o.failL1 ? [] : o.infra && level !== 'L2' ? [{ ...check(`${level}:check`, false), infra: 'Docker could not read registry credentials (its credential helper hung or was killed)' }] : [check(`${level}:check`)],
    })),
  ];
  const repro = o.failL1
    ? { grade: 'R0' as const, failedOnBase: null, passedOnCandidate: null, detail: 'not run' }
    : { grade: 'R2' as const, failedOnBase: true, passedOnCandidate: true, detail: 'journey failed on base and passed on candidate' };
  const sealed = o.failL1 || o.infra
    ? { status: 'did_not_run' as const, total: 0, passed: 0, failedCases: [], reason: o.infra ? 'infrastructure: the stack could not be started' : 'stack was not started' }
    : { status: 'passed' as const, total: 2, passed: 2, failedCases: [] };
  const flags = [...(o.flags ?? []), ...(o.infra ? [{ kind: 'infrastructure-fault', detail: 'could not be checked because of a Docker problem, not because of the change (Docker could not read registry credentials); run `factory verify ' + input.ticket + '` again once Docker is working' }] : [])];
  return {
    schema: 1,
    ticket: input.ticket,
    round: input.round,
    repos: input.repos,
    target: input.plan.targetLevel,
    repro,
    levels,
    sealed,
    ...(o.recap ? { recap: o.recap } : {}),
    flags,
    ...decideGate({ plan: input.plan, levels, repro, sealed, flags }),
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

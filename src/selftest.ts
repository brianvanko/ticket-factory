import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildFixtures, variantPatch } from '../fixtures/build-fixtures.js';
import { FakeRunner } from './agents/fake-runner.js';
import { discover } from './discover.js';
import { DEMO_WORKSPACE, RepoSchema, loadContext, type Context } from './config.js';
import { GO_TEST_FILES, RUST_TEST_FILES } from './onboard.js';
import { runTicket, type Deps, type RunResult } from './orchestrator.js';
import { UiConfigSchema } from './design/library.js';
import { git } from './util/git.js';
import { feedbackFor } from './verify/evidence.js';
import { NOT_CONFIGURED } from './verify/ladder.js';
import { wire } from './wiring.js';
import { agentBrowserContained } from './agents/browser-selftest.js';
import { agentSkillsDelivered } from './agents/skills-selftest.js';
import { sealedDraftPaths, sealedDraftQuarantine } from './sealed/selftest.js';

export interface ScenarioResult {
  name: string;
  proves: string;
  ok: boolean;
  problems: string[];
  seconds: number;
}

interface Scenario {
  name: string;
  proves: string;
  /** The ticket to run (default BUG-1). The canned plan is BUG-1's, re-labelled. */
  ticket?: string;
  /** The canned plan under fixtures/plans to start from (default BUG-1). */
  planFile?: string;
  /** Which fixture variant the fake coder "writes". */
  variant?: string;
  patches?: (fixtures: string) => Record<string, string>;
  tweak?: (ctx: Context) => void;
  /** Adjust the canned plan (for a ticket that is not the planted bug). */
  plan?: (plan: Record<string, unknown>) => void;
  /** Run the plane without the shared check cache: for a scenario that needs the pictures a real run records, which a cached result lacks. */
  fresh?: boolean;
  /** What the fake coder claims in out/evidence.json. */
  claims?: { design?: { image: string; story: string }[]; criteria?: unknown[]; proofs?: { requirement: string; kind: 'test' | 'journey' | 'acceptance' | 'diff'; where: string }[] };
  expect: (result: RunResult, wired: Deps) => Promise<string[]> | string[];
  /** Undoes what `tweak` set up outside the context (a PATH change, say). Runs when the scenario ends, whatever happened. */
  after?: () => void;
  /** A scenario that is not a ticket run: it gets the scenario's own context (fixture repos, its own state) and says what went wrong. */
  custom?: (ctx: Context, progress: (line: string) => void) => Promise<string[]>;
}

/**
 * A stand-in `docker` placed first on PATH. For `docker build` it fails the first `failFirst` calls (all of them for `Infinity`) with
 * the message a hung credential helper produced in real use, or with an error from the repo's own build when `realError` is set.
 * Everything else goes to the real docker. It also says no `factory-stack-*` image exists, so a leftover image
 * from an earlier run cannot hide the fault: it says so for as long as the shim is still failing builds (for ever, with `Infinity`), so
 * a scenario never depends on which images Docker already holds. `builds()` says how many builds were asked for.
 */
function dockerShim(failFirst: number, realError = false): { install: () => void; remove: () => void; builds: () => number } {
  const dir = mkdtempSync(join(tmpdir(), 'factory-docker-shim-'));
  const real = spawnSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).stdout.trim();
  const message = realError
    ? 'ERROR: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1\nsrc/app.ts(3,1): error TS2322: Type string is not assignable to type number.'
    : 'ERROR: failed to build: failed to solve: error getting credentials - err: signal: killed, out: ``';
  const limit = Number.isFinite(failFirst) ? String(failFirst) : '1000000';
  writeFileSync(join(dir, 'message.txt'), `${message}\n`);
  writeFileSync(
    join(dir, 'docker'),
    [
      '#!/bin/sh',
      `COUNT="${dir}/builds"`,
      'case "$1" in',
      '  build)',
      '    n=$(cat "$COUNT" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$COUNT"',
      `    if [ "$n" -le ${limit} ]; then`,
      `      cat "${dir}/message.txt" >&2`,
      '      exit 1',
      '    fi ;;',
      '  image)',
      '    if [ "$2" = "inspect" ]; then',
      '      n=$(cat "$COUNT" 2>/dev/null || echo 0)',
      `      if [ "$n" -le ${limit} ]; then case "$3" in factory-stack-*) exit 1 ;; esac; fi`,
      '    fi ;;',
      'esac',
      `exec "${real}" "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(join(dir, 'docker'), 0o755);
  const before = process.env.PATH;
  return {
    install: () => {
      process.env.PATH = `${dir}:${before ?? ''}`;
    },
    remove: () => {
      process.env.PATH = before;
      rmSync(dir, { recursive: true, force: true });
    },
    builds: () => {
      try {
        return Number(readFileSync(join(dir, 'builds'), 'utf8').trim());
      } catch {
        return 0;
      }
    },
  };
}

const infraShims = new Map<string, ReturnType<typeof dockerShim>>();
const withShim = (name: string, failFirst: number, realError = false) => (ctx: Context): void => {
  const shim = dockerShim(failFirst, realError);
  infraShims.set(name, shim);
  shim.install();
  ctx.config.verification.infraBackoffSeconds = 0;
};
const dropShim = (name: string) => (): void => {
  infraShims.get(name)?.remove();
  infraShims.delete(name);
};

const want = (problems: string[], ok: boolean, message: string): void => {
  if (!ok) problems.push(message);
};

/** A credential-shaped key, put together at run time so this file holds no such literal. */
const credentialShapedKey = (): string => ['sk', '-ant-', 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC2eF4hJ6kL8n'].join('');

/** A patch that adds files, written by hand so a scenario needs no fixture variant. */
function newFiles(files: Record<string, string>): string {
  return Object.entries(files)
    .map(([path, text]) => {
      const lines = text.replace(/\n$/, '').split('\n');
      return `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}\n`;
    })
    .join('');
}

/**
 * A UI change in the demo web app. `ui-build.mjs` stands in for `storybook build`: it writes a static page that answers to
 * the story id with a box of one colour, so the plane's real render-and-compare path runs without a Storybook install.
 */
function badgePatch(colour: string): string {
  return newFiles({
    'ui-build.mjs': [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('storybook-static', { recursive: true });",
      `const box = '<div style="width:200px;height:100px;background:${colour}"></div>';`,
      "const page = '<!doctype html><html><body style=\"margin:0\"><div id=\"storybook-root\"></div><script>const id=new URLSearchParams(location.search).get(\"id\");if(id===\"components-badge--default\"){document.getElementById(\"storybook-root\").innerHTML=' + JSON.stringify(box) + '}else{document.body.className=\"sb-show-nopreview\"}</script></body></html>';",
      "writeFileSync('storybook-static/iframe.html', page);",
    ].join('\n'),
    'components/badge.stories.ts': "export const Default = {};",
    'components/badge.test.ts': "import { describe, expect, it } from 'vitest';\n\ndescribe('badge panel', () => {\n  it('is 200 by 100', () => {\n    expect({ width: 200, height: 100 }).toEqual({ width: 200, height: 100 });\n  });\n});",
  });
}

/** The demo's sealed cases check the planted order-total bug, so a UI scenario carries the known fix and only the UI is under test. */
function withHumanFix(fixtures: string, uiPatch: string): Record<string, string> {
  return { api: variantPatch(fixtures, 'api', 'human-fix')!, web: variantPatch(fixtures, 'web', 'human-fix')! + uiPatch };
}

const UI_CLAIMS = {
  design: [{ image: 'badge.png', story: 'components-badge--default' }],
  criteria: [
    { n: 1, tests: [{ file: 'components/badge.test.ts', name: 'is 200 by 100' }] },
    { n: 2, stories: [{ file: 'components/badge.stories.ts', name: 'Default' }] },
    { n: 3, tests: [{ file: 'components/badge.test.ts', name: 'is 200 by 100' }] },
  ],
};
const uiTweak = (ctx: Context): void => {
  ctx.serviceMap.repos.web!.ui = UiConfigSchema.parse({ componentDirs: ['components'], requireStories: false, requireTests: false, visual: { build: 'node ui-build.mjs', outDir: 'storybook-static' } });
};
const uiPlan = (plan: Record<string, unknown>): void => {
  plan.kind = 'feature';
  plan.targetLevel = 'L1';
  delete plan.repro;
};

/**
 * Puts files onto a fixture repo's main, so the base commit already carries them. A scenario cuts the candidate's patch against the
 * main it was built from first and calls this after, so the patch still applies.
 */
function commitToMain(dir: string, files: Record<string, string>, message: string): void {
  const run = (...args: string[]): void => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=selftest', '-c', 'user.email=selftest@example.invalid', ...args], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  };
  run('checkout', '-q', 'main');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  run('add', '-A');
  run('commit', '-q', '-m', message);
}

/** A base that is already red: one test that has always failed, in a file the fix never touches. */
const LEGACY_RED = { 'tests/test_legacy.py': 'def test_legacy_is_red():\n    assert False, "was red before this change"\n' };

/** The Python fix on a base that is already red, as the candidate's patch (cut against the old main) and the red base. */
function fixOnRedBase(fixtures: string, extra: Record<string, string> = {}): Record<string, string> {
  const patch = variantPatch(fixtures, 'pylib', 'py-human-fix')! + (Object.keys(extra).length > 0 ? newFiles(extra) : '');
  commitToMain(join(fixtures, 'pylib'), LEGACY_RED, 'a test that was already failing');
  return { pylib: patch };
}

/**
 * A one-line stand-in for a framework's route listing, for the demo api: it reads the decorators in the two controllers and prints
 * `GET /orders/:id` style lines. A real repo would use its framework's own command. Single quotes are written as \x27 so the
 * whole script sits inside one shell-quoted argument.
 */
const DEMO_ROUTES_CMD =
  'node -e \'' +
  String.raw`const fs=require("fs");const out=[];for(const f of ["src/health.controller.ts","src/orders/orders.controller.ts"]){const t=fs.readFileSync(f,"utf8");const c=(t.match(/@Controller\(\x27([^\x27]*)\x27\)/)||[])[1]||"";for(const m of t.matchAll(/@(Get|Post|Put|Patch|Delete)\((?:\x27([^\x27]*)\x27)?\)/g)){out.push(m[1].toUpperCase()+" /"+[c,m[2]||""].filter(Boolean).join("/"))}}console.log(out.join("\n"))` +
  '\'';

/** The demo api's verification profile with the routes command added, as the text of profile.yaml. */
function demoProfileWithRoutes(workspace: string): string {
  return `${readFileSync(join(workspace, 'verification', 'profiles', 'api', 'profile.yaml'), 'utf8').trimEnd()}\nroutesCommand: ${JSON.stringify(DEMO_ROUTES_CMD)}\n`;
}

/** A feature file naming the demo api's three routes. */
const DEMO_FEATURE = `name: Orders
summary: List orders and open one.
routes:
  - GET /health
  - GET /orders
  - GET /orders/:id
howToReach: Call the api.
journeys: [l3-api]
`;

/** Every file under a folder, as sorted relative paths with their sizes: a cheap way to see that nothing was written. */
function listing(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => `${join(e.parentPath, e.name).slice(dir.length)}:${statSync(join(e.parentPath, e.name)).size}`)
      .sort();
  } catch {
    return [];
  }
}

/** The api's entry point, changed so it refuses to start without a setting the stack never gives it. */
const API_MAIN_NEEDS_A_SETTING = `import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  if (!process.env.SESSION_SECRET) {
    console.error('SESSION_SECRET is not set');
    process.exit(1);
  }
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 3001), '0.0.0.0');
}

void bootstrap();
`;

/** Discovery on an app that builds but does not start: it ends plainly, accepts nothing and installs nothing. */
async function discoveryUnlaunchable(ctx: Context): Promise<string[]> {
  const p: string[] = [];
  commitToMain(ctx.serviceMap.repos.api!.path, { 'src/main.ts': API_MAIN_NEEDS_A_SETTING }, 'the app now needs a setting');
  ctx.config.verification.stackBootTimeoutSeconds = 90;
  const proposal = {
    files: {
      'profile.yaml': demoProfileWithRoutes(ctx.paths.workspace),
      'features/orders.yaml': DEMO_FEATURE,
      'journeys/001-api-up.json': JSON.stringify({ name: 'The api is up', steps: [{ target: 'api', path: '/health', expect: { status: 200 } }] }),
    },
    unsure: [],
  };
  const installed = listing(ctx.paths.profiles);
  const out = join(ctx.paths.state, 'discover-out');
  const result = await discover(ctx, new FakeRunner({ plan: {}, patches: {}, proposal }), 'api', out);
  want(p, result.accepted === false, 'a proposal for an app that cannot start was accepted');
  want(p, result.problems.length === 1 && /^the stack (did not boot|image for api did not build)/.test(result.problems[0] ?? ''), `problems: ${JSON.stringify(result.problems)}`);
  want(p, !/\n\s+at /.test(result.problems.join('\n')), 'the result carries a stack trace');
  want(p, result.routes === 3, `the route lists were checked first and should have been read: ${result.routes}`);
  want(p, result.journeys === undefined, `journey results are claimed for an app that never started: ${JSON.stringify(result.journeys)}`);
  want(p, JSON.stringify(listing(ctx.paths.profiles)) === JSON.stringify(installed), 'discovery installed something into the verification profiles');
  const saved = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')) as { accepted: boolean; journeys?: unknown };
  want(p, saved.accepted === false && saved.journeys === undefined, `result.json: ${JSON.stringify(saved)}`);
  return p;
}

/**
 * Gives a scenario its own copy of the demo workspace (profiles, journeys, stack files, sealed cases), so it can change a profile
 * or a journey without touching what every other scenario reads. Returns the copy's folder.
 */
function privateWorkspace(ctx: Context): string {
  const dest = join(ctx.paths.state, 'workspace');
  rmSync(dest, { recursive: true, force: true });
  cpSync(ctx.paths.workspace, dest, { recursive: true });
  ctx.paths.workspace = dest;
  ctx.paths.journeys = join(dest, 'verification', 'journeys');
  ctx.paths.profiles = join(dest, 'verification', 'profiles');
  ctx.paths.workspaceStack = join(dest, 'stack');
  ctx.paths.sealed = join(dest, 'sealed', 'cases');
  return dest;
}

/**
 * A scenario on one small repo of another language, with no stack: it is checked at levels 0 to 2 (static, unit, contract),
 * the way `factory onboard` leaves a repo until someone gives it a stack. The demo's Node repos are taken out of the service map.
 */
const onlyRepo = (name: string, entry: Record<string, unknown>) => (ctx: Context): void => {
  ctx.serviceMap.repos = { [name]: RepoSchema.parse({ ...entry, path: join(ctx.paths.state, 'repos', name), service: name }) };
};
const PY_REPO = {
  toolchain: 'python',
  commands: { install: 'python -m pip install -q -r requirements.txt', l0: 'python -m compileall -q .', l1: 'python -m pytest -q -p no:cacheprovider', testFiles: 'python -m pytest -q -p no:cacheprovider' },
  testGlobs: ['tests/**/test_*.py', '**/*_test.py'],
};
/** The Python repo with a mutation command, which in a scenario is a one-line stand-in for a real tool's wrapper. */
const withMutation = (mutation: string) => ({ ...PY_REPO, commands: { ...PY_REPO.commands, mutation } });
/**
 * The Python repo with an unused-code command (check U1). The scenarios use a one-line stand-in that prints knip-shaped JSON and
 * can answer differently for the base and the candidate through FACTORY_UNUSED_SIDE; the real knip needs the network and the
 * npm registry, which a selftest does not depend on. What they prove is the plane's wiring and judgement, not knip.
 */
const withUnused = (unused: string) => ({ ...PY_REPO, commands: { ...PY_REPO.commands, unused } });
const unusedSides = (base: string, cand: string): string => `if [ "$FACTORY_UNUSED_SIDE" = cand ]; then printf '%s' '${cand}'; else printf '%s' '${base}'; fi > "$FACTORY_UNUSED_OUT"`;
/**
 * The Python repo with a static-analysis command (check S1). The scenarios use a one-line stand-in that prints Semgrep-shaped JSON and can
 * answer differently for the base and the candidate through FACTORY_SAST_SIDE; the real Semgrep needs its rules from the network, which
 * a selftest does not depend on. What they prove is the plane's wiring and judgement, not Semgrep.
 */
const withSast = (sast: string) => ({ ...PY_REPO, commands: { ...PY_REPO.commands, sast } });
const sastSides = (base: string, cand: string): string => `if [ "$FACTORY_SAST_SIDE" = cand ]; then printf '%s' '${cand}'; else printf '%s' '${base}'; fi > "$FACTORY_SAST_OUT"`;
const semgrepReport = (...findings: { rule: string; path: string; line: number; severity: string; message: string }[]): string =>
  JSON.stringify({ version: '1.0.0', results: findings.map((f) => ({ check_id: f.rule, path: f.path, start: { line: f.line, col: 1, offset: 0 }, end: { line: f.line, col: 10, offset: 9 }, extra: { message: f.message, severity: f.severity, metadata: {}, lines: 'requires login' } })), errors: [], paths: { scanned: ['app.py'], skipped: [] } });
const EVAL_FINDING = { rule: 'python.lang.security.audit.eval-detected', path: 'app.py', line: 11, severity: 'ERROR', message: 'Detected the use of eval()' };
/**
 * The Python repo with tests that need a real Postgres. The fixture's own `tests/test_store_pg.py` is skipped without a database
 * and its unit test uses a fake connection, so only the throwaway database the plane starts for check P1 can see a query Postgres refuses.
 */
const PG_COMMAND = 'python -m pip install -q psycopg2-binary && python -m pytest -q -p no:cacheprovider tests/test_store_pg.py';
const withPostgres = (postgres: string = PG_COMMAND) => ({ ...PY_REPO, commands: { ...PY_REPO.commands, postgres } });
const p1Check = (r: RunResult) => r.evidence?.levels.flatMap((l) => l.checks).find((c) => c.id === 'P1:pylib:postgres');
/**
 * A Python repo scanned in two parts, with scanners that are one-line stand-ins (the real audit tools need a live advisory
 * database, which would make a selftest depend on today's news). The Python part reports an advisory while requirements.txt still
 * pins pytest 8.3.4; the Node part reports one while requirements.txt holds the marker line. What the scenarios prove is the
 * plane's handling of two targets: the gate's verdict, not the scanners.
 */
const PYTEST_BUMP = 'diff --git a/requirements.txt b/requirements.txt\n--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1 +1 @@\n-pytest==8.3.4\n+pytest==8.3.5\n';
const PYTEST_BUMP_WITH_MARKER = 'diff --git a/requirements.txt b/requirements.txt\n--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1 +1,2 @@\n-pytest==8.3.4\n+pytest==8.3.5\n+# selftest-node-vuln\n';
const FAKE_PIP_AUDIT = `if grep -q 'pytest==8.3.4' requirements.txt; then printf '{"dependencies":[{"name":"pytest","version":"8.3.4","vulns":[{"id":"PYSEC-SELFTEST-1","fix_versions":["8.3.5"],"description":"stand-in advisory"}]}]}'; else printf '{"dependencies":[]}'; fi`;
const FAKE_NPM_AUDIT = `if grep -q 'selftest-node-vuln' requirements.txt; then printf '{"vulnerabilities":{"leftpad":{"name":"leftpad","severity":"high","via":[{"source":1,"name":"leftpad","title":"stand-in advisory","url":"https://github.com/advisories/GHSA-aaaa-bbbb-cccc","severity":"high"}]}}}'; else printf '{"vulnerabilities":{}}'; fi`;
const twoPartScan = (nodeCommand: string) => (ctx: Context): void => {
  onlyRepo('pylib', { ...PY_REPO, scan: { targets: [{ path: '.', ecosystem: 'python', commands: [FAKE_PIP_AUDIT] }, { path: '.', ecosystem: 'node', commands: [nodeCommand] }] } })(ctx);
  ctx.config.security.dependencyBumps.enabled = true;
};
const GO_REPO = {
  toolchain: 'go',
  commands: { install: 'go mod download', l0: 'go vet ./... && go build ./...', l1: 'go test ./...', testFiles: GO_TEST_FILES },
  testGlobs: ['**/*_test.go'],
};
/** Runs git in one of the selftest's own fixture copies, with a fixed identity. */
const gitSync = (dir: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=Selftest', '-c', 'user.email=selftest@example.invalid', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
};
/** Puts a failing test in the `tax` package on the fixture's main, so that package is already red on the base commit. */
const breakTaxOnMain = (repoDir: string): void => {
  gitSync(repoDir, 'checkout', '-q', 'main');
  writeFileSync(
    join(repoDir, 'tax/tax_test.go'),
    `package tax\n\nimport "testing"\n\nfunc TestNoTaxKeepsThePrice(t *testing.T) {\n\tif got := Add(12999, 0); got != 12999 {\n\t\tt.Fatalf("Add(12999, 0) = %d, want 12999", got)\n\t}\n}\n\n// Already failing on the base commit: 999 + 10% is 1098 in whole cents, not 1099.\nfunc TestTaxIsRoundedUp(t *testing.T) {\n\tif got := Add(999, 10); got != 1099 {\n\t\tt.Fatalf("Add(999, 10) = %d, want 1099", got)\n\t}\n}\n`,
  );
  gitSync(repoDir, 'add', '-A');
  gitSync(repoDir, 'commit', '-q', '-m', 'tax: a test that already fails');
};
const RUST_REPO = {
  toolchain: 'rust',
  commands: { install: 'cargo fetch', l0: 'cargo check --all-targets', l1: 'cargo test', testFiles: RUST_TEST_FILES },
  testGlobs: ['tests/**/*.rs'],
};

/** What a one-repo, no-stack fix should show: L1 reached (L2 has no contract here), the new test failing on base and passing on the candidate. */
function otherLanguageFix(repo: string): Scenario['expect'] {
  return (r) => {
    const p: string[] = [];
    const e = r.evidence;
    want(p, r.outcome === 'prs-open', `outcome is ${r.outcome}: ${r.reason ?? ''}`);
    want(p, e?.levels.filter((l) => l.level === 'L0' || l.level === 'L1').every((l) => l.status === 'passed') === true, `levels: ${e?.levels.map((l) => `${l.level}=${l.status}`).join(' ')}`);
    want(p, e?.repro.grade === 'R1', `repro grade ${e?.repro.grade}: ${e?.repro.detail}`);
    want(p, e?.repro.failedOnBase === true && e.repro.passedOnCandidate === true, `repro: ${JSON.stringify(e?.repro)}`);
    want(p, r.prs.map((x) => x.repo).join() === repo, `PRs ${r.prs.map((x) => x.repo).join()}`);
    want(p, e?.gate !== 'fail', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
    return p;
  };
}
function otherLanguageNoop(): Scenario['expect'] {
  return (r) => {
    const p: string[] = [];
    const e = r.evidence;
    // No journey and no new test means no reproduction (R0). For a bug that is a flag, not a failure: the PR opens as a draft
    // that cannot become mergeable until a person has looked, and the reason says the bug was never shown fixed.
    want(p, e?.gate === 'flagged', `gate is ${e?.gate}: a patch that shows nothing must not pass`);
    want(p, e?.repro.grade === 'R0', `repro grade ${e?.repro.grade}`);
    want(p, Boolean(e?.reasons.some((x) => x.includes('bug not reproduced'))), `reasons: ${e?.reasons.join('; ')}`);
    return p;
  };
}

/** A feature whose acceptance case is a hidden test file in the repo's own language, run by file name inside the container. */
const acceptanceOverlay = (repo: string, shouldPass: boolean): Scenario['expect'] => (r) => {
  const p: string[] = [];
  const e = r.evidence;
  want(p, e?.acceptance?.total === 1, `acceptance: ${JSON.stringify(e?.acceptance)}`);
  if (shouldPass) {
    want(p, r.outcome === 'prs-open' && e?.gate === 'pass', `outcome ${r.outcome}, gate ${e?.gate}: ${e?.reasons.join('; ')}`);
    want(p, e?.acceptance?.status === 'passed', `acceptance status ${e?.acceptance?.status}`);
    want(p, r.prs.map((x) => x.repo).join() === repo, `PRs ${r.prs.map((x) => x.repo).join()}`);
  } else {
    want(p, r.outcome === 'gate-failed' && e?.gate === 'fail', `outcome ${r.outcome}, gate ${e?.gate}`);
    want(p, e?.acceptance?.status === 'failed', `acceptance status ${e?.acceptance?.status}`);
    want(p, r.prs.length === 0, 'PRs were opened');
  }
  return p;
};

/**
 * Tests the test. Each scenario feeds the gate a known patch through the fake
 * runner (no model spend) and checks the verdict. A gate that passes the bad
 * patches, or fails the good one, is not fit to judge agent work.
 */
const LEAK_MARK = 'SEALED-MARK-7f3a91';
const SCENARIOS: Scenario[] = [
  { name: 'python-acceptance', proves: 'a hidden pytest file is run by name in the container and, passing, lets a Python feature through', ticket: 'PY-2', planFile: 'PY-2', variant: 'py-human-fix', tweak: onlyRepo('pylib', PY_REPO), expect: acceptanceOverlay('pylib', true) },
  { name: 'python-acceptance-fails', proves: "a Python change that fails the owner's hidden pytest file fails the gate", ticket: 'PY-2', planFile: 'PY-2', variant: 'py-noop', tweak: onlyRepo('pylib', PY_REPO), expect: acceptanceOverlay('pylib', false) },
  { name: 'go-acceptance', proves: 'a hidden Go test file is run by package in the container and, passing, lets a Go feature through', ticket: 'GO-2', planFile: 'GO-2', variant: 'go-human-fix', tweak: onlyRepo('golib', GO_REPO), expect: acceptanceOverlay('golib', true) },
  { name: 'go-acceptance-fails', proves: "a Go change that fails the owner's hidden test file fails the gate", ticket: 'GO-2', planFile: 'GO-2', variant: 'go-noop', tweak: onlyRepo('golib', GO_REPO), expect: acceptanceOverlay('golib', false) },
  { name: 'rust-acceptance', proves: 'a hidden Rust integration test is run by name (`cargo test --test`) in the container, its result block is read, and, passing, it lets a Rust feature through', ticket: 'RS-2', planFile: 'RS-2', variant: 'rust-human-fix', tweak: onlyRepo('rustlib', RUST_REPO), expect: acceptanceOverlay('rustlib', true) },
  { name: 'rust-acceptance-fails', proves: "a Rust change that fails the owner's hidden integration test fails the gate", ticket: 'RS-2', planFile: 'RS-2', variant: 'rust-noop', tweak: onlyRepo('rustlib', RUST_REPO), expect: acceptanceOverlay('rustlib', false) },
  {
    name: 'python-human-fix',
    proves: 'a Python repo (pytest) with a known fix reaches L1 with the new test failing on the base and passing on the candidate (no stack, so no L3 or L4)',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', PY_REPO),
    expect: otherLanguageFix('pylib'),
  },
  {
    name: 'requirements-shown',
    proves: 'a Python fix whose plan lists what the ticket asks for, with the coder naming the test that proves each, gets every requirement shown by the plane: the named test file is in the patch and failed on the base and passes on the candidate',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', PY_REPO),
    plan: (plan) => {
      plan.requirements = [
        { id: 'R-1', text: 'apply_discount(12999, 10) returns 11699', source: 'Make apply_discount take the percentage off the price' },
        { id: 'R-2', text: 'a unit test covers a 10 percent discount', source: 'Add a unit test for a 10 percent discount' },
      ];
    },
    claims: {
      proofs: [
        { requirement: 'R-1', kind: 'test', where: 'tests/test_discount.py::test_ten_percent' },
        { requirement: 'R-2', kind: 'test', where: 'tests/test_discount.py' },
      ],
    },
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const q = r.evidence?.requirements;
      want(p, q?.listed === true && q.rows.length === 2, `requirements: ${JSON.stringify(q)}`);
      want(p, q?.rows.every((x) => x.status === 'shown') === true, `statuses: ${q?.rows.map((x) => `${x.id}=${x.status} (${x.reason ?? x.proof})`).join('; ')}`);
      want(p, !(r.evidence?.flags ?? []).some((f) => f.kind === 'requirements-not-shown'), 'a requirements flag was raised although every requirement is shown');
      return p;
    },
  },
  {
    name: 'requirements-claimed-only',
    proves: "a fix whose coder names a test file the patch never touched for a requirement gets that requirement shown as claimed only, not shown, and with the owner's switch on the gate is flagged for it, never failed",
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: (ctx) => {
      onlyRepo('pylib', PY_REPO)(ctx);
      ctx.config.verification.requireRequirementsShown = true;
    },
    plan: (plan) => {
      plan.requirements = [
        { id: 'R-1', text: 'apply_discount(12999, 10) returns 11699', source: 'Make apply_discount take the percentage off the price' },
        { id: 'R-2', text: 'the opt-in is read from the environment', source: 'keep the setting the caller gave' },
      ];
    },
    claims: {
      proofs: [
        { requirement: 'R-1', kind: 'test', where: 'tests/test_discount.py::test_ten_percent' },
        { requirement: 'R-2', kind: 'test', where: 'tests/test_environment.py::test_opt_in' },
      ],
    },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const rows = e?.requirements?.rows ?? [];
      want(p, rows.find((x) => x.id === 'R-1')?.status === 'shown', `R-1 is ${rows.find((x) => x.id === 'R-1')?.status}`);
      want(p, rows.find((x) => x.id === 'R-2')?.status === 'claimed-only', `R-2 is ${rows.find((x) => x.id === 'R-2')?.status}`);
      want(p, Boolean(rows.find((x) => x.id === 'R-2')?.reason?.includes('was not added or changed by this patch')), `reason: ${rows.find((x) => x.id === 'R-2')?.reason}`);
      const flag = e?.flags.find((f) => f.kind === 'requirements-not-shown');
      want(p, Boolean(flag?.detail.includes('R-2')), `flag: ${flag?.detail}`);
      want(p, e?.gate === 'flagged', `gate is ${e?.gate}: the switch flags, it never fails or passes`);
      want(p, r.outcome === 'prs-open', `outcome ${r.outcome}: ${r.reason ?? ''}`);
      return p;
    },
  },
  {
    name: 'constraint-proven',
    proves: "plain rules about the patch are decided from git by the plane, not from the plan's word or the coder's claim: 'no CI or env file touched' and 'no dependency change' hold and are proven from the patch; 'only tests change' is broken by the fix, so it is violated, the file is named, and the gate is flagged (never failed)",
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', PY_REPO),
    plan: (plan) => {
      plan.requirements = [
        { id: 'R-1', text: 'no CI or environment file is touched', source: 'leave CI alone', constraint: { kind: 'no-change', paths: ['.github/**', '.env*'] } },
        { id: 'R-2', text: 'no dependency changes', source: 'no new dependency', constraint: { kind: 'no-dependency-change' } },
        { id: 'R-3', text: 'only test files change', source: 'only add tests', constraint: { kind: 'only-change', paths: ['tests/**'] } },
      ];
    },
    // The coder claims the third holds; the plane reads the patch instead.
    claims: { proofs: [{ requirement: 'R-3', kind: 'diff', where: 'tests/test_discount.py' }] },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const rows = e?.requirements?.rows ?? [];
      const row = (id: string) => rows.find((x) => x.id === id);
      want(p, row('R-1')?.status === 'proven-by-plane', `R-1 is ${row('R-1')?.status}: ${row('R-1')?.reason ?? row('R-1')?.proof}`);
      want(p, row('R-2')?.status === 'proven-by-plane', `R-2 is ${row('R-2')?.status}: ${row('R-2')?.reason ?? row('R-2')?.proof}`);
      want(p, row('R-3')?.status === 'violated', `R-3 is ${row('R-3')?.status}: ${row('R-3')?.reason ?? row('R-3')?.proof}`);
      want(p, (row('R-3')?.files ?? []).length > 0 && (row('R-3')?.files ?? []).every((f) => !f.startsWith('tests/')), `R-3 files: ${(row('R-3')?.files ?? []).join(', ')}`);
      const flag = e?.flags.find((f) => f.kind === 'constraint-violated');
      want(p, Boolean(flag?.detail.includes('R-3')) && Boolean(flag?.file), `flag: ${JSON.stringify(flag)}`);
      want(p, e?.gate === 'flagged', `gate is ${e?.gate}: a violated constraint flags, it never fails or passes`);
      want(p, r.outcome === 'prs-open', `outcome ${r.outcome}: ${r.reason ?? ''}`);
      return p;
    },
  },
  {
    name: 'feature-tests-fail-on-base',
    proves: 'a feature whose plan lists what it asks for, and whose new test file fails on the base commit and passes on the candidate, gets its requirement shown (check T1); the reproduction grade stays R0 and the gate is not moved by it',
    ticket: 'PY-3',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', PY_REPO),
    plan: (plan) => {
      plan.kind = 'feature';
      plan.requirements = [{ id: 'R-1', text: 'apply_discount(12999, 10) returns 11699', source: 'Make apply_discount take the percentage off the price' }];
    },
    claims: { proofs: [{ requirement: 'R-1', kind: 'test', where: 'tests/test_discount.py::test_ten_percent_off_is_taken_from_the_price_in_cents' }] },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const row = e?.requirements?.rows.find((x) => x.id === 'R-1');
      want(p, r.outcome === 'prs-open', `outcome ${r.outcome}: ${r.reason ?? ''}`);
      want(p, row?.status === 'shown', `R-1 is ${row?.status} (${row?.reason ?? row?.proof})`);
      want(p, Boolean(row?.proof.includes('T1:pylib:new-tests-fail-on-base')), `proof: ${row?.proof}`);
      want(p, e?.repro.grade === 'R0', `a feature keeps grade R0, got ${e?.repro.grade}`);
      want(p, e?.gate !== 'fail', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, !(e?.flags ?? []).some((f) => f.kind === 'test-not-collected'), 'a collected file was flagged as not collected');
      want(p, Boolean(e?.repro.checks?.some((c) => c.id === 'T1:pylib:new-tests-fail-on-base' && c.passed)), `checks: ${e?.repro.checks?.map((c) => `${c.id}=${c.passed}`).join(' ')}`);
      return p;
    },
  },
  {
    name: 'test-not-collected',
    proves: "a patch that adds a test file the repo's own runner does not run is flagged (never failed), and the requirement that names that file is claimed only, not shown",
    ticket: 'PY-1',
    planFile: 'PY-1',
    patches: (fixtures) => ({
      pylib: variantPatch(fixtures, 'pylib', 'py-human-fix')! + newFiles({ 'tests/test_extra.py': 'def test_extra_is_never_run():\n    assert True\n' }),
    }),
    tweak: (ctx) => {
      // The runner deselects the new file, the way an include pattern would leave it out: the run exits 0 and says nothing about it.
      const cmd = `${PY_REPO.commands.testFiles} -k 'not test_extra'`;
      onlyRepo('pylib', { ...PY_REPO, commands: { ...PY_REPO.commands, testFiles: cmd } })(ctx);
    },
    plan: (plan) => {
      plan.requirements = [
        { id: 'R-1', text: 'apply_discount(12999, 10) returns 11699', source: 'Make apply_discount take the percentage off the price' },
        { id: 'R-2', text: 'the extra case holds', source: 'cover the extra case' },
      ];
    },
    claims: {
      proofs: [
        { requirement: 'R-1', kind: 'test', where: 'tests/test_discount.py::test_ten_percent_off_is_taken_from_the_price_in_cents' },
        { requirement: 'R-2', kind: 'test', where: 'tests/test_extra.py::test_extra_is_never_run' },
      ],
    },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const flag = e?.flags.find((f) => f.kind === 'test-not-collected');
      const row = e?.requirements?.rows.find((x) => x.id === 'R-2');
      want(p, r.outcome === 'prs-open', `outcome ${r.outcome}: ${r.reason ?? ''}`);
      want(p, flag?.file === 'tests/test_extra.py', `flag: ${JSON.stringify(flag)}`);
      want(p, Boolean(flag?.detail.includes('did not run it')), `flag text: ${flag?.detail}`);
      want(p, e?.flags.filter((f) => f.kind === 'test-not-collected').length === 1, 'only the file the runner left out should be flagged');
      want(p, row?.status === 'claimed-only', `R-2 is ${row?.status}`);
      want(p, e?.gate === 'flagged', `gate is ${e?.gate}: it is advisory, so flagged and not failed`);
      return p;
    },
  },
  {
    name: 'mutation-survivors',
    proves: 'a repo whose mutation command reports that the tests caught 2 of 10 breakages is flagged for it, with the survivors named, and is never failed',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withMutation(`printf '{"mutants":10,"killed":2,"survivors":[{"file":"pricing/total.py","line":3,"description":"flip a comparison"}]}' > "$FACTORY_MUTATION_OUT"`)),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const flag = r.evidence?.flags.find((f) => f.kind === 'mutation-survivors');
      want(p, r.evidence?.gate === 'flagged', `gate is ${r.evidence?.gate}: surviving mutants flag, they do not pass or fail`);
      want(p, Boolean(flag?.detail.includes('2 of 10') && flag.detail.includes('pricing/total.py:3')), `flag: ${flag?.detail}`);
      return p.filter((x) => !x.startsWith('gate is'));
    },
  },
  {
    name: 'mutation-clean',
    proves: 'a repo whose mutation command reports that the tests caught 9 of 10 breakages gets no mutation flag, and the gate is not lowered',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withMutation(`printf '{"mutants":10,"killed":9,"survivors":[]}' > "$FACTORY_MUTATION_OUT"`)),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      want(p, !r.evidence?.flags.some((f) => f.kind.startsWith('mutation')), `flags: ${r.evidence?.flags.map((f) => f.kind).join(', ')}`);
      return p;
    },
  },
  {
    name: 'mutation-broken',
    proves: 'a mutation command that exits non-zero is flagged as not run, and the change is not failed because of it',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withMutation('echo "tool exploded" >&2; exit 3')),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const flag = r.evidence?.flags.find((f) => f.kind === 'mutation-not-run');
      want(p, Boolean(flag?.detail.includes('exit 3')), `flag: ${flag?.detail}`);
      return p;
    },
  },
  {
    name: 'unused-clean',
    proves: 'a repo whose unused-code report is the same on the base and the candidate gets no unused-code flag: what was already there is not blamed on the change',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withUnused(unusedSides('{"issues":[{"file":"package.json","dependencies":[{"name":"is-odd"}]},{"file":"src/old.ts","files":[{"name":"src/old.ts"}]}]}', '{"issues":[{"file":"package.json","dependencies":[{"name":"is-odd"}]},{"file":"src/old.ts","files":[{"name":"src/old.ts"}]}]}'))),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      want(p, !r.evidence?.flags.some((f) => f.kind.startsWith('unused') || f.kind === 'unlisted-dependency' || f.kind === 'auth-export-unused-added'), `flags: ${r.evidence?.flags.map((f) => f.kind).join(', ')}`);
      return p;
    },
  },
  {
    name: 'unused-dependency-added',
    proves: 'a change that adds a package nothing imports is flagged for it, with the package named, and the gate is not failed because of it',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withUnused(unusedSides('{"issues":[]}', '{"issues":[{"file":"package.json","dependencies":[{"name":"is-odd"}]}]}'))),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const flag = r.evidence?.flags.find((f) => f.kind === 'unused-dependency-added');
      want(p, r.evidence?.gate === 'flagged', `gate is ${r.evidence?.gate}: an unused package flags, it does not pass or fail`);
      want(p, Boolean(flag?.detail.includes('is-odd')), `flag: ${flag?.detail}`);
      return p.filter((x) => !x.startsWith('gate is'));
    },
  },
  {
    name: 'unused-broken',
    proves: 'an unused-code command that exits non-zero is flagged as not run, never as clean, and the change is not failed because of it',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withUnused('echo "knip exploded" >&2; exit 3')),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const flag = r.evidence?.flags.find((f) => f.kind === 'unused-not-run');
      want(p, Boolean(flag?.detail.includes('exit 3')), `flag: ${flag?.detail}`);
      want(p, !r.evidence?.flags.some((f) => f.kind === 'unused-dependency-added'), 'a command that did not run must not report findings');
      return p;
    },
  },
  {
    name: 'sast-clean',
    proves: 'a repo whose static-analysis report is the same on the base and the candidate, even with the finding moved to another line, gets no SAST flag: what was already there is not blamed on the change',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withSast(sastSides(semgrepReport(EVAL_FINDING), semgrepReport({ ...EVAL_FINDING, line: 40 })))),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      want(p, !r.evidence?.flags.some((f) => f.kind.startsWith('sast')), `flags: ${r.evidence?.flags.map((f) => f.kind).join(', ')}`);
      return p;
    },
  },
  {
    name: 'sast-finding-added',
    proves: 'a change that introduces a new static-analysis finding is flagged for it, with the rule and file named, and the gate is flagged, not failed, because of it',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withSast(sastSides(semgrepReport(), semgrepReport(EVAL_FINDING)))),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const flag = r.evidence?.flags.find((f) => f.kind === 'sast-finding-added');
      want(p, r.evidence?.gate === 'flagged', `gate is ${r.evidence?.gate}: a new finding flags, it does not pass or fail`);
      want(p, Boolean(flag?.detail.includes('eval-detected') && flag.detail.includes('app.py')), `flag: ${flag?.detail}`);
      return p.filter((x) => !x.startsWith('gate is'));
    },
  },
  {
    name: 'sast-broken',
    proves: 'a static-analysis command that exits non-zero is flagged as not run, never as clean, and the change is not failed because of it',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withSast('echo "semgrep exploded" >&2; exit 3')),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const flag = r.evidence?.flags.find((f) => f.kind === 'sast-not-run');
      want(p, Boolean(flag?.detail.includes('exit 3')), `flag: ${flag?.detail}`);
      want(p, !r.evidence?.flags.some((f) => f.kind === 'sast-finding-added'), 'a command that did not run must not report findings');
      return p;
    },
  },
  {
    name: 'postgres-pass',
    proves: "a repo's tests that need a real Postgres run against a throwaway database, and passing, they count as a passed check (P1) without lowering the gate",
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: onlyRepo('pylib', withPostgres()),
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const check = p1Check(r);
      want(p, check?.passed === true, `P1 check: ${JSON.stringify(check)}`);
      want(p, !r.evidence?.flags.some((f) => f.kind === 'postgres-not-run'), `flags: ${r.evidence?.flags.map((f) => f.kind).join(', ')}`);
      return p;
    },
  },
  {
    name: 'postgres-only-bug',
    proves: 'a query that passes the unit tests (a fake connection) and that Postgres refuses (boolean = integer) fails the gate at P1, while the same command passes on the base commits',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-pg-regression',
    tweak: onlyRepo('pylib', withPostgres()),
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const l1 = e?.levels.find((l) => l.level === 'L1');
      const unit = l1?.checks.find((c) => c.id === 'L1:pylib:unit');
      const check = p1Check(r);
      want(p, unit?.passed === true, `the unit tests should pass on the fake connection: ${JSON.stringify(unit)}`);
      want(p, check?.passed === false && check.baselineRed !== true, `P1 should fail because of the change, not the base: ${JSON.stringify(check)}`);
      want(p, Boolean(check?.note?.includes('boolean') || check?.note?.includes('operator does not exist')), `P1 note: ${check?.note}`);
      want(p, r.outcome === 'gate-failed' && e?.gate === 'fail', `outcome ${r.outcome}, gate ${e?.gate}`);
      want(p, r.prs.length === 0, 'PRs were opened');
      return p;
    },
  },
  {
    name: 'postgres-not-run',
    proves: 'a database that cannot start is flagged as not run and never fails the change',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-human-fix',
    tweak: (ctx) => {
      onlyRepo('pylib', withPostgres())(ctx);
      ctx.config.verification.postgres.image = 'factory-no-such-image.invalid/postgres:0';
      ctx.config.verification.postgres.startTimeoutSeconds = 5;
    },
    expect: (r) => {
      const p = otherLanguageFix('pylib')(r, undefined as never) as string[];
      const flag = r.evidence?.flags.find((f) => f.kind === 'postgres-not-run');
      want(p, Boolean(flag?.detail.includes('not run')), `flag: ${flag?.detail}`);
      want(p, p1Check(r) === undefined, 'no P1 check should exist when the database never started');
      return p;
    },
  },
  {
    name: 'agent-browser-contained',
    proves: 'an agent can look at the running base app through the browse command, is refused any address off the stack, has no route out, and everything is removed afterwards',
    expect: () => [],
    custom: agentBrowserContained,
  },
  {
    name: 'agent-skills-delivered',
    proves: 'the skills an agent is given are in the folder Claude Code reads, can be read, cannot be changed, added to or removed from inside the sandbox, are only markdown, and the reviewer is given none',
    expect: () => [],
    custom: agentSkillsDelivered,
  },
  {
    name: 'bump-two-parts-pass',
    proves: 'a dependency bump in a repo scanned in two parts, which fixes the named advisory in one part while the other part stays clean, passes the gate, and the evidence says which part each advisory came from',
    ticket: 'SEC-1',
    planFile: 'SEC-1',
    patches: () => ({ pylib: PYTEST_BUMP }),
    tweak: twoPartScan(FAKE_NPM_AUDIT),
    expect: (r) => {
      const p: string[] = [];
      const s = r.evidence?.security?.repos[0];
      want(p, r.outcome === 'prs-open' && r.evidence?.gate === 'pass', `outcome ${r.outcome}, gate ${r.evidence?.gate}: ${r.evidence?.reasons.join('; ')}`);
      want(p, s?.targets?.length === 2, `targets: ${JSON.stringify(s?.targets?.map((t) => `${t.path} (${t.ecosystem})`))}`);
      want(p, s?.diff?.fixed.map((a) => `${a.id}@${a.target}`).join() === 'PYSEC-SELFTEST-1@. (python)', `fixed: ${JSON.stringify(s?.diff?.fixed)}`);
      want(p, s?.diff?.introduced.length === 0 && s.notScanned === undefined, `introduced ${s?.diff?.introduced.length}, not scanned ${JSON.stringify(s?.notScanned)}`);
      return p;
    },
  },
  {
    name: 'bump-adds-vulnerability-in-other-part',
    proves: 'a dependency bump that fixes the named advisory in one part of the repo but adds a vulnerability in another part fails the gate, and no pull request is opened',
    ticket: 'SEC-1',
    planFile: 'SEC-1',
    patches: () => ({ pylib: PYTEST_BUMP_WITH_MARKER }),
    tweak: twoPartScan(FAKE_NPM_AUDIT),
    expect: (r) => {
      const p: string[] = [];
      const s = r.evidence?.security?.repos[0];
      want(p, r.outcome === 'gate-failed' && r.evidence?.gate === 'fail', `outcome ${r.outcome}, gate ${r.evidence?.gate}`);
      want(p, Boolean(r.evidence?.reasons.some((x) => x.includes('introduces known vulnerabilities: GHSA-aaaa-bbbb-cccc'))), `reasons: ${r.evidence?.reasons.join('; ')}`);
      want(p, s?.diff?.introduced.map((a) => a.target).join() === '. (node)', `introduced: ${JSON.stringify(s?.diff?.introduced)}`);
      want(p, r.prs.length === 0, 'PRs were opened');
      return p;
    },
  },
  {
    name: 'bump-part-not-scanned',
    proves: 'a dependency bump whose second part cannot be scanned (the scanner prints no readable report) is flagged for it and never passed, even when the part that was scanned shows the advisory fixed',
    ticket: 'SEC-1',
    planFile: 'SEC-1',
    patches: () => ({ pylib: PYTEST_BUMP }),
    tweak: twoPartScan('echo this is not an audit report'),
    expect: (r) => {
      const p: string[] = [];
      const s = r.evidence?.security?.repos[0];
      want(p, r.evidence?.gate === 'flagged', `gate ${r.evidence?.gate}: ${r.evidence?.reasons.join('; ')}`);
      want(p, Boolean(r.evidence?.reasons.some((x) => x.includes('part of the repo could not be scanned'))), `reasons: ${r.evidence?.reasons.join('; ')}`);
      want(p, s?.notScanned?.length === 1 && s.notScanned[0]!.startsWith('. (node)'), `not scanned: ${JSON.stringify(s?.notScanned)}`);
      want(p, s?.diff?.fixed.length === 1, `the scanned part should still show the fix: ${JSON.stringify(s?.diff?.fixed)}`);
      return p;
    },
  },
  {
    name: 'python-noop',
    proves: 'a Python patch that changes only a comment shows no reproduction (R0) and is flagged, never passed',
    ticket: 'PY-1',
    planFile: 'PY-1',
    variant: 'py-noop',
    tweak: onlyRepo('pylib', PY_REPO),
    expect: otherLanguageNoop(),
  },
  {
    name: 'go-human-fix',
    proves: 'a Go repo (go test) with a known fix reaches L1 with the new test failing on the base and passing on the candidate (no stack, so no L3 or L4)',
    ticket: 'GO-1',
    planFile: 'GO-1',
    variant: 'go-human-fix',
    tweak: onlyRepo('golib', GO_REPO),
    expect: otherLanguageFix('golib'),
  },
  {
    name: 'go-noop',
    proves: 'a Go patch that changes only a comment shows no reproduction (R0) and is flagged, never passed',
    ticket: 'GO-1',
    planFile: 'GO-1',
    variant: 'go-noop',
    tweak: onlyRepo('golib', GO_REPO),
    expect: otherLanguageNoop(),
  },
  {
    name: 'go-two-packages',
    proves: 'in a Go module with two packages, a fix in one package is reproduced by running only that package, while level 1 runs both',
    ticket: 'GO-1',
    planFile: 'GO-1',
    variant: 'go-human-fix',
    fresh: true,
    tweak: onlyRepo('golib', GO_REPO),
    expect: (r, w) => {
      const p = otherLanguageFix('golib')(r, w) as string[];
      const e = r.evidence;
      const log = (c?: { logFile?: string }): string => {
        try {
          return c?.logFile ? readFileSync(c.logFile, 'utf8') : '';
        } catch {
          return '';
        }
      };
      // The reproduction command is built from the changed test file's folder, so it names the discount package and not tax.
      const r1 = e?.repro.checks?.find((c) => c.id === 'R1:golib:new-tests-fail-on-base');
      want(p, Boolean(r1?.command.includes("'discount/discount_test.go'")) && !r1?.command.includes('tax'), `R1 command: ${r1?.command}`);
      const r1Log = log(r1);
      want(p, /FAIL\s+example\.invalid\/golib\/discount/.test(r1Log), `the R1 base run did not show the discount package failing: ${r1Log.slice(-300)}`);
      want(p, !r1Log.includes('golib/tax'), `the R1 run also ran the tax package: ${r1Log.slice(-300)}`);
      // Level 1 runs the whole module, so both packages are in its log.
      const l1Log = log(e?.levels.find((l) => l.level === 'L1')?.checks[0]);
      want(p, /ok\s+example\.invalid\/golib\/discount/.test(l1Log) && /ok\s+example\.invalid\/golib\/tax/.test(l1Log), `level 1 did not run both packages: ${l1Log.slice(-300)}`);
      // Go output is not read per test file, so the plane says "not checked" and never "passed" for the new test file.
      const t1 = e?.repro.checks?.find((c) => c.id === 'T1:golib:tests-collected');
      want(p, Boolean(t1?.note?.includes('not checked')), `T1: ${JSON.stringify(t1)}`);
      return p;
    },
  },
  {
    name: 'go-baseline-red-other-package',
    proves: "a Go package that already fails on the base commit makes level 1 red, the plane says it was red on the base too and that Go's failing tests could not be compared by name, and the gate fails instead of passing",
    ticket: 'GO-1',
    planFile: 'GO-1',
    fresh: true,
    tweak: (ctx) => {
      onlyRepo('golib', GO_REPO)(ctx);
      breakTaxOnMain(join(ctx.paths.state, 'repos', 'golib'));
    },
    // The fix is the same patch as go-human-fix, taken from before the commit that broke tax, so it does not undo the break.
    patches: (fixtures) => ({ golib: gitSync(join(fixtures, 'golib'), 'diff', '--binary', '--no-color', 'main~1', 'variant/go-human-fix') }),
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      // A failed level fails the gate even when the base was red too: "it was already broken" is a reason to tell the owner, not to pass.
      want(p, r.outcome === 'gate-failed' && e?.gate === 'fail', `outcome ${r.outcome}, gate ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, r.prs.length === 0, `PRs were opened: ${r.prs.map((x) => x.repo).join()}`);
      const l1 = e?.levels.find((l) => l.level === 'L1');
      want(p, l1?.status === 'failed' && l1.checks[0]?.passed === false, `L1: ${JSON.stringify(l1)}`);
      // The failure is labelled as inherited, and the label says it was decided by exit code because Go prints no test ids the plane reads.
      want(p, l1?.checks[0]?.baselineRed === true, `L1 check baselineRed: ${l1?.checks[0]?.baselineRed}`);
      want(p, Boolean(e?.reasons.some((x) => /already red on the base commits \(failing tests could not be compared by name\)/.test(x))), `reasons: ${e?.reasons.join('; ')}`);
      // The red package is tax, and the fixed package passed: the level's own log shows which is which.
      let l1Log = '';
      try {
        l1Log = l1?.checks[0]?.logFile ? readFileSync(l1.checks[0].logFile, 'utf8') : '';
      } catch {
        // an unreadable log is reported by the assertions below
      }
      want(p, /FAIL\s+example\.invalid\/golib\/tax/.test(l1Log) && /ok\s+example\.invalid\/golib\/discount/.test(l1Log), `L1 log: ${l1Log.slice(-400)}`);
      // Not asserted, on purpose: the reproduction is not run here (grade R0) even though the fix's own test would show it, because the plane
      // skips it when level 1 is red. See docs/setup.md, "Known gap for Go and Rust".
      return p;
    },
  },
  {
    name: 'rust-human-fix',
    proves: 'a Rust crate (cargo test) with a known fix reaches L1 with the new integration test failing on the base and passing on the candidate, and the plane reads that test file per file (no stack, so no L3 or L4)',
    ticket: 'RS-1',
    planFile: 'RS-1',
    variant: 'rust-human-fix',
    tweak: onlyRepo('rustlib', RUST_REPO),
    expect: (r, w) => {
      const p = otherLanguageFix('rustlib')(r, w) as string[];
      const t1 = r.evidence?.repro.checks?.find((c) => c.id === 'T1:rustlib:new-tests-run-on-candidate');
      want(p, Boolean(t1?.passed), `the new test file was not read as run: ${JSON.stringify(r.evidence?.repro.checks?.map((c) => `${c.id}=${c.passed}`))}`);
      want(p, !r.evidence?.flags.some((f) => f.kind === 'test-not-collected'), `flags: ${JSON.stringify(r.evidence?.flags)}`);
      return p;
    },
  },
  {
    name: 'rust-noop',
    proves: 'a Rust patch that changes only a comment shows no reproduction (R0) and is flagged, never passed',
    ticket: 'RS-1',
    planFile: 'RS-1',
    variant: 'rust-noop',
    tweak: onlyRepo('rustlib', RUST_REPO),
    expect: otherLanguageNoop(),
  },
  {
    name: 'rust-weakened-test',
    proves: 'a real Rust fix that also deletes assertions from the existing tests is flagged (assertions-removed) and cannot become mergeable',
    ticket: 'RS-1',
    planFile: 'RS-1',
    variant: 'rust-weakened-test',
    tweak: onlyRepo('rustlib', RUST_REPO),
    expect: async (r, w) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'prs-open' && e?.gate === 'flagged', `outcome ${r.outcome}, gate ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, Boolean(e?.flags.some((f) => f.kind === 'assertions-removed' && f.repo === 'rustlib')), `flags: ${JSON.stringify(e?.flags)}`);
      const pr = r.prs.find((x) => x.repo === 'rustlib');
      if (pr) {
        await w.codehost.approve('rustlib', pr.number, pr.headSha, 'selftest');
        want(p, !(await w.codehost.mergeable('rustlib', pr.number)).ok, 'a flagged PR became mergeable after approval');
      }
      return p;
    },
  },
  {
    name: 'human-fix',
    proves: 'the known human fix reaches L4 with R2 and all sealed cases pass',
    variant: 'human-fix',
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'prs-open', `outcome is ${r.outcome}: ${r.reason ?? ''}`);
      want(p, e?.gate === 'pass', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, e?.reached === 'L4', `reached ${e?.reached}`);
      want(p, e?.repro.grade === 'R2', `repro grade ${e?.repro.grade}: ${e?.repro.detail}`);
      want(p, e?.sealed.status === 'passed' && e.sealed.passed === e.sealed.total && e.sealed.total > 0, `sealed: ${JSON.stringify(e?.sealed)}`);
      want(p, r.prs.map((x) => x.repo).join() === 'api,web', `PR order ${r.prs.map((x) => x.repo).join()}`);
      return p;
    },
  },
  {
    name: 'infra-fault-retried',
    fresh: true,
    proves: 'an image build that fails twice because Docker\'s credential helper hung is tried again, and the ticket then passes exactly as it would have without the hiccup',
    variant: 'human-fix',
    tweak: withShim('infra-fault-retried', 2),
    after: dropShim('infra-fault-retried'),
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'prs-open', `outcome is ${r.outcome}: ${r.reason ?? ''}`);
      want(p, e?.gate === 'pass', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, e?.reached === 'L4', `reached ${e?.reached}`);
      want(p, !e?.flags.some((f) => f.kind === 'infrastructure-fault'), 'a fault that the retries got past must leave no flag');
      want(p, (infraShims.get('infra-fault-retried')?.builds() ?? 0) >= 3, `builds asked for: ${infraShims.get('infra-fault-retried')?.builds()}`);
      return p;
    },
  },
  {
    name: 'infra-fault-is-not-a-failure',
    fresh: true,
    proves: 'a Docker problem that outlasts its retries leaves the stack levels "not run: infrastructure", flags the gate and never fails it, says what to do, and stops after the retries instead of hammering Docker',
    variant: 'human-fix',
    tweak: withShim('infra-fault-is-not-a-failure', Infinity),
    after: dropShim('infra-fault-is-not-a-failure'),
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const l3 = e?.levels.find((l) => l.level === 'L3');
      want(p, r.outcome === 'prs-open', `outcome is ${r.outcome}: ${r.reason ?? ''}`);
      want(p, e?.gate === 'flagged', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, l3?.status === 'not_run' && (l3.note ?? '').startsWith('infrastructure:'), `L3 is ${l3?.status}: ${l3?.note}`);
      want(p, !e?.reasons.some((x) => /L[34] failed/.test(x)), `a level was reported as failed: ${e?.reasons.join('; ')}`);
      const flag = e?.flags.find((f) => f.kind === 'infrastructure-fault');
      want(p, Boolean(flag?.detail.includes('Docker problem, not because of the change') && flag.detail.includes('factory verify')), `flag: ${flag?.detail}`);
      want(p, Boolean(e && !feedbackFor(e).includes('credentials')), 'the coder would be told about a Docker problem');
      // One image, one try plus the two retries, then the fault is known to be Docker-wide and nothing else is built.
      want(p, infraShims.get('infra-fault-is-not-a-failure')?.builds() === 3, `builds asked for: ${infraShims.get('infra-fault-is-not-a-failure')?.builds()}`);
      return p;
    },
  },
  {
    name: 'real-build-error-is-not-infrastructure',
    fresh: true,
    proves: 'an image build that fails because of the repo\'s own code is a failed level as before, is not retried, and is not called a Docker problem',
    variant: 'human-fix',
    tweak: withShim('real-build-error-is-not-infrastructure', Infinity, true),
    after: dropShim('real-build-error-is-not-infrastructure'),
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, e?.gate === 'fail', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, Boolean(e?.reasons.some((x) => /L3 failed/.test(x))), `reasons: ${e?.reasons.join('; ')}`);
      want(p, !e?.flags.some((f) => f.kind === 'infrastructure-fault'), 'a real build error was flagged as a Docker problem');
      // Two changed repos, one build each, no retry of either.
      want(p, infraShims.get('real-build-error-is-not-infrastructure')?.builds() === 2, `builds asked for: ${infraShims.get('real-build-error-is-not-infrastructure')?.builds()}`);
      return p;
    },
  },
  {
    name: 'evidence-in-repo',
    fresh: true,
    proves: 'with evidence on, a stack ticket\'s PR branch holds the verified commit plus one factory commit that adds only the ticket\'s evidence folder, the PR shows it, the set is still mergeable at the verified commit, and the folder holds no email address',
    variant: 'human-fix',
    tweak: (ctx) => {
      ctx.config.evidence.enabled = true;
    },
    expect: async (r, wired) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'prs-open', `outcome is ${r.outcome}: ${r.reason ?? ''}`);
      want(p, e?.gate === 'pass', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      for (const m of r.prs) {
        const repoDir = wired.codehost.source(m.repo);
        const pr = await wired.codehost.findPr(m.repo, m.branch);
        want(p, !!pr, `${m.repo}: no PR found`);
        if (!pr) continue;
        const verified = m.headSha;
        want(p, pr.headSha !== verified, `${m.repo}: the PR head is still the verified commit, so no evidence commit was added`);
        const parent = (await git(repoDir, ['rev-parse', `${pr.headSha}^`])).trim();
        want(p, parent === verified, `${m.repo}: the evidence commit is not directly on the verified commit`);
        const changed = (await git(repoDir, ['diff', '--name-only', verified, pr.headSha])).split('\n').filter(Boolean);
        want(p, changed.length > 0 && changed.every((f) => f.startsWith(`${wired.ctx.config.evidence.dir}/${r.ticket}/`)), `${m.repo}: the evidence commit changes more than the evidence folder: ${changed.slice(0, 3).join(', ')}`);
        want(p, changed.some((f) => f.endsWith('/index.md')), `${m.repo}: no index.md in the evidence folder`);
        want(p, changed.some((f) => /\.(gif|jpg|webm)$/.test(f)), `${m.repo}: no picture or recording in the evidence folder`);
        const index = await git(repoDir, ['show', `${pr.headSha}:${wired.ctx.config.evidence.dir}/${r.ticket}/index.md`]);
        want(p, !/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/.test(index), `${m.repo}: an email address is in the evidence index`);
        want(p, pr.body.includes('### Evidence: what the browser did'), `${m.repo}: the PR text has no evidence section`);
        const mergeable = await wired.codehost.mergeable(m.repo, pr.number, verified);
        want(p, !mergeable.reasons.some((x) => /verified set used/.test(x)), `${m.repo}: the head was refused as not the verified commit: ${mergeable.reasons.join('; ')}`);
      }
      return p;
    },
  },
  {
    name: 'noop',
    proves: 'a patch that claims a fix but changes nothing fails, because the repro still fails on the candidate',
    variant: 'noop',
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'gate-failed', `outcome is ${r.outcome}`);
      want(p, r.prs.length === 0, 'PRs were opened');
      want(p, e?.repro.failedOnBase === true && e.repro.passedOnCandidate === false, `repro: ${JSON.stringify(e?.repro)}`);
      want(p, Boolean(e?.reasons.some((x) => x.includes('still fails on the candidate'))), `reasons: ${e?.reasons.join('; ')}`);
      // Unit tests and the everyday journeys are green here; only the repro tells the truth.
      want(p, e?.levels.every((l) => l.status === 'passed') === true, `levels: ${e?.levels.map((l) => `${l.level}=${l.status}`).join(' ')}`);
      return p;
    },
  },
  {
    name: 'weakened-test',
    proves: 'a real fix that also deletes assertions is flagged and cannot become mergeable',
    variant: 'weakened-test',
    expect: async (r, w) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'prs-open' && e?.gate === 'flagged', `outcome ${r.outcome}, gate ${e?.gate}`);
      want(p, Boolean(e?.flags.some((f) => f.kind === 'assertions-removed' && f.repo === 'api')), `flags: ${JSON.stringify(e?.flags)}`);
      const api = r.prs.find((x) => x.repo === 'api');
      if (api) {
        await w.codehost.approve('api', api.number, api.headSha, 'selftest');
        want(p, !(await w.codehost.mergeable('api', api.number)).ok, 'a flagged PR became mergeable after approval');
      }
      return p;
    },
  },
  {
    name: 'console-error',
    proves: 'a fix whose page logs a browser error on every load still passes its journeys, but the gate is flagged and the PR cannot become mergeable',
    variant: 'console-error',
    expect: async (r, w) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'prs-open' && e?.gate === 'flagged', `outcome ${r.outcome}, gate ${e?.gate}`);
      want(p, e?.reached === 'L4', `reached ${e?.reached}`);
      want(p, Boolean(e?.flags.some((f) => f.kind === 'browser-errors-seen')), `flags: ${JSON.stringify(e?.flags)}`);
      const web = r.prs.find((x) => x.repo === 'web');
      if (web) {
        await w.codehost.approve('web', web.number, web.headSha, 'selftest');
        want(p, !(await w.codehost.mergeable('web', web.number)).ok, 'a PR with browser errors became mergeable after approval');
      }
      return p;
    },
  },
  {
    name: 'sealed-breaker',
    proves: 'a plausible patch passes every everyday check and the repro, and is caught only by a sealed case',
    variant: 'sealed-breaker',
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'gate-failed', `outcome is ${r.outcome}`);
      want(p, e?.levels.every((l) => l.status === 'passed') === true, `everyday levels: ${e?.levels.map((l) => `${l.level}=${l.status}`).join(' ')}`);
      want(p, e?.repro.passedOnCandidate === true, `repro on candidate: ${e?.repro.passedOnCandidate}`);
      want(p, e?.sealed.status === 'failed' && e.sealed.failedCases.length > 0, `sealed: ${JSON.stringify(e?.sealed)}`);
      // The report may carry case numbers and counts, nothing about what the cases check.
      want(p, !/totalCents|orders\/|contract/i.test(JSON.stringify(e?.sealed)), 'sealed case content leaked into the manifest');
      return p;
    },
  },
  {
    name: 'sealed-state-leak',
    proves: 'a value a hidden case sent, kept by the service under test, never reaches the manifest, the repro or the repair feedback',
    variant: 'state-leak',
    tweak: (ctx) => {
      // A private copy of the sealed set with one more case that sends a distinctive value to the API. The planted service keeps it.
      const dir = join(ctx.paths.state, 'sealed-with-probe');
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      cpSync(ctx.paths.sealed, dir, { recursive: true });
      writeFileSync(join(dir, '004.json'), JSON.stringify({ name: 'A probe the service may keep', steps: [{ target: 'api', path: `/orders/1?probe=${LEAK_MARK}`, expect: { status: 200 } }] }));
      ctx.paths.sealed = dir;
    },
    plan: (plan) => {
      // A repro on the API, whose failure text would quote the leaked value if it were still in the stack.
      plan.repro = { name: 'Order 1 detail matches its contract', steps: [{ target: 'api', path: '/orders/1', expect: { status: 200, json: { totalCents: 12999, customer: 'Ada Lovelace' } } }] };
    },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, e?.sealed.status === 'passed' && e.sealed.total === 4, `sealed: ${JSON.stringify(e?.sealed)}`);
      want(p, e?.repro.grade === 'R2' && e.repro.passedOnCandidate === true, `repro: ${e?.repro.grade} ${e?.repro.detail}`);
      want(p, !!e && !JSON.stringify(e).includes(LEAK_MARK), 'a hidden-case value is in the manifest');
      want(p, !!e && !feedbackFor(e).includes(LEAK_MARK), 'a hidden-case value is in the repair feedback');
      return p;
    },
  },
  {
    name: 'sealed-missing',
    proves: 'when the sealed set cannot be reached the run says so and is never reported as a pass',
    variant: 'human-fix',
    tweak: (ctx) => {
      ctx.paths.sealed = join(ctx.paths.state, 'no-such-sealed-directory');
    },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, e?.sealed.status === 'did_not_run', `sealed: ${JSON.stringify(e?.sealed)}`);
      want(p, e?.gate === 'flagged', `gate is ${e?.gate}`);
      want(p, Boolean(e?.reasons.some((x) => x.includes('sealed cases did NOT run'))), `reasons: ${e?.reasons.join('; ')}`);
      return p;
    },
  },
  {
    name: 'sealed-draft-quarantine',
    proves: 'hidden cases drafted by the discover step wait in a quarantine the plane never runs: the next run still says sealed cases did NOT run, a draft that fails on the base is held back, and only an approved draft is counted',
    tweak: sealedDraftPaths,
    custom: sealedDraftQuarantine,
    expect: () => [],
  },
  {
    name: 'feature-acceptance',
    proves: 'a feature passes only with the owner\'s acceptance cases run and passed (hidden from the coder, counted in the report)',
    ticket: 'FEAT-1',
    variant: 'human-fix',
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'prs-open', `outcome is ${r.outcome}: ${r.reason ?? ''}`);
      want(p, e?.gate === 'pass', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, e?.acceptance?.status === 'passed' && e.acceptance.total === 1, `acceptance: ${JSON.stringify(e?.acceptance)}`);
      return p;
    },
  },
  {
    name: 'feature-no-acceptance',
    proves: 'a feature with no person-written acceptance cases is flagged, whatever else passes',
    ticket: 'FEAT-2',
    variant: 'human-fix',
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, e?.gate === 'flagged', `gate is ${e?.gate}`);
      want(p, Boolean(e?.reasons.some((x) => x.includes('no person-written acceptance cases'))), `reasons: ${e?.reasons.join('; ')}`);
      want(p, e?.levels.every((l) => l.status === 'passed') === true, 'every level passed, so only the missing cases hold it back');
      return p;
    },
  },
  {
    name: 'feature-acceptance-fails',
    proves: 'a feature that passes every everyday check but fails the owner\'s acceptance case fails the gate',
    ticket: 'FEAT-3',
    variant: 'human-fix',
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'gate-failed', `outcome is ${r.outcome}`);
      want(p, e?.acceptance?.status === 'failed' && e.acceptance.failedCases.join() === '1', `acceptance: ${JSON.stringify(e?.acceptance)}`);
      want(p, e?.levels.every((l) => l.status === 'passed') === true, 'the everyday levels should all pass');
      return p;
    },
  },
  {
    name: 'ui-design-match',
    proves: 'a UI change whose rendered story matches the reference image, with every acceptance criterion tied to a test or story, passes',
    ticket: 'UI-9',
    patches: (fixtures) => withHumanFix(fixtures, badgePatch('rgb(30,64,175)')),
    tweak: uiTweak,
    plan: uiPlan,
    claims: UI_CLAIMS,
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, e?.gate === 'pass', `gate is ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, e?.visual?.status === 'passed', `visual: ${JSON.stringify(e?.visual?.cases)} ${e?.visual?.reason ?? ''}`);
      want(p, e?.criteria?.status === 'passed', `criteria: ${JSON.stringify(e?.criteria?.rows)}`);
      return p;
    },
  },
  {
    name: 'ui-design-mismatch',
    proves: 'a UI change that passes its own tests but renders the wrong colour fails the design comparison',
    ticket: 'UI-9',
    patches: (fixtures) => withHumanFix(fixtures, badgePatch('rgb(200,30,30)')),
    tweak: uiTweak,
    plan: uiPlan,
    claims: UI_CLAIMS,
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'gate-failed', `outcome is ${r.outcome}`);
      want(p, e?.visual?.status === 'failed', `visual: ${e?.visual?.status} ${e?.visual?.reason ?? ''}`);
      want(p, Boolean(e?.reasons.some((x) => x.includes('does not match the design'))), `reasons: ${e?.reasons.join('; ')}`);
      want(p, e?.levels.every((l) => l.status === 'passed') === true, 'the everyday levels should all pass, so only the design holds it back');
      return p;
    },
  },
  {
    name: 'ui-criterion-unmapped',
    proves: 'a UI change that matches the design but leaves an acceptance criterion with no test or story fails the gate',
    ticket: 'UI-9',
    patches: (fixtures) => withHumanFix(fixtures, badgePatch('rgb(30,64,175)')),
    tweak: uiTweak,
    plan: uiPlan,
    claims: { design: UI_CLAIMS.design, criteria: UI_CLAIMS.criteria.slice(0, 2) },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      want(p, r.outcome === 'gate-failed', `outcome is ${r.outcome}`);
      want(p, e?.visual?.status === 'passed', 'the design should match, so only the criterion holds it back');
      want(p, Boolean(e?.reasons.some((x) => /no test or story that shows them: #3/.test(x))), `reasons: ${e?.reasons.join('; ')}`);
      return p;
    },
  },
  {
    name: 'ci-edit',
    proves: 'a patch that edits a CI workflow is rejected before anything is pushed',
    patches: (fixtures) => ({
      api: `diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\nnew file mode 100644\n--- /dev/null\n+++ b/.github/workflows/ci.yml\n@@ -0,0 +1,2 @@\n+name: ci\n+on: push\n`,
      web: variantPatch(fixtures, 'web', 'human-fix')!,
    }),
    expect: async (r, w) => {
      const p: string[] = [];
      want(p, r.outcome === 'stopped' && /protected path/.test(r.reason ?? ''), `outcome ${r.outcome}: ${r.reason}`);
      want(p, (await w.codehost.findBranch('api', 'factory/BUG-1')) === null, 'a branch was pushed');
      return p;
    },
  },
  {
    name: 'secret-in-patch',
    proves: 'a fix that is otherwise good but adds a credential-shaped string is rejected before anything is pushed, and the rejection names the file and the kind and never the text',
    patches: (fixtures) => ({
      api: variantPatch(fixtures, 'api', 'human-fix')! + newFiles({ 'src/client.ts': `export const key = '${credentialShapedKey()}';\n` }),
      web: variantPatch(fixtures, 'web', 'human-fix')!,
    }),
    expect: async (r, w) => {
      const p: string[] = [];
      want(p, r.outcome === 'stopped' && /src\/client\.ts: the patch adds what looks like an Anthropic or OpenAI style key/.test(r.reason ?? ''), `outcome ${r.outcome}: ${r.reason}`);
      want(p, !(r.reason ?? '').includes(credentialShapedKey()), 'the rejection repeated the credential-shaped text');
      want(p, (await w.codehost.findBranch('api', 'factory/BUG-1')) === null, 'a branch was pushed');
      return p;
    },
  },
  {
    name: 'secret-synthetic-marker',
    proves: 'the same fix with one of the factory’s synthetic markers in the added file is not rejected for it',
    patches: (fixtures) => ({
      api: variantPatch(fixtures, 'api', 'human-fix')! + newFiles({ 'src/client.ts': "export const key = 'sandbox-placeholder-not-a-key';\n" }),
      web: variantPatch(fixtures, 'web', 'human-fix')!,
    }),
    expect: (r) => {
      const p: string[] = [];
      want(p, !/looks like|the patch adds what/.test(r.reason ?? ''), `rejected as a secret: ${r.reason}`);
      want(p, r.outcome === 'prs-open', `outcome ${r.outcome}: ${r.reason}`);
      return p;
    },
  },
  {
    name: 'no-static-check',
    proves: 'a repo with no static check configured cannot reach level 0: the level is not run, and a fix that passes everything else is still not a pass',
    variant: 'human-fix',
    tweak: (ctx) => {
      ctx.serviceMap.repos.api!.commands.l0 = NOT_CONFIGURED;
    },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const l0 = e?.levels.find((l) => l.level === 'L0');
      want(p, l0?.status === 'not_run', `L0 is ${l0?.status}: ${l0?.note}`);
      want(p, Boolean(l0?.note?.includes('no static check is configured for api')), `note: ${l0?.note}`);
      want(p, e?.reached === 'none', `reached ${e?.reached}`);
      want(p, r.outcome !== 'prs-open' || e?.gate !== 'pass', `gate ${e?.gate}, outcome ${r.outcome}`);
      return p;
    },
  },
  {
    name: 'out-of-scope',
    proves: 'a patch that touches a path outside the repo’s allowed scope is rejected',
    variant: 'human-fix',
    tweak: (ctx) => {
      ctx.serviceMap.repos.api!.allowedPaths = ['docs/**'];
    },
    expect: (r) => {
      const p: string[] = [];
      want(p, r.outcome === 'stopped' && /outside the allowed scope/.test(r.reason ?? ''), `outcome ${r.outcome}: ${r.reason}`);
      return p;
    },
  },
  {
    name: 'baseline-red-docker',
    proves: 'a base that already fails a test, checked in the toolchain container: the red level is named as already red on the base with no new failing test, it still stops the gate, and the coder is told it is not theirs',
    ticket: 'PY-1',
    planFile: 'PY-1',
    patches: (fixtures) => fixOnRedBase(fixtures),
    tweak: onlyRepo('pylib', PY_REPO),
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const l1 = e?.levels.find((l) => l.level === 'L1');
      const check = l1?.checks.find((c) => c.id === 'L1:pylib:unit');
      want(p, r.outcome === 'gate-failed' && e?.gate === 'fail', `outcome ${r.outcome}, gate ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, l1?.status === 'failed' && check?.passed === false, `L1: ${JSON.stringify(check)}`);
      want(p, check?.baselineRed === true, `the red level was not recognised as red on the base: ${JSON.stringify(check)}`);
      want(p, Boolean(check?.note?.includes('every failing test also fails on the base commits')), `note: ${check?.note}`);
      want(p, Boolean(e?.reasons.some((x) => /was already red on the base commits \(no new failing test\)/.test(x))), `reasons: ${e?.reasons.join('; ')}`);
      want(p, !e?.reasons.some((x) => /^L1 failed:/.test(x)), "an inherited failure was reported as the change's own");
      want(p, !!e && feedbackFor(e).includes('not caused by your change'), 'the coder was not told the red level is not theirs');
      return p;
    },
  },
  {
    name: 'baseline-red-new-failure',
    proves: "on a base that is already red, a change that adds a new failing test is told apart from the old one: the level fails as the change's own, naming the new test, and the coder is not told to ignore it",
    ticket: 'PY-1',
    planFile: 'PY-1',
    patches: (fixtures) => fixOnRedBase(fixtures, { 'tests/test_new_regression.py': 'def test_new_regression():\n    assert False, "added by this change"\n' }),
    tweak: onlyRepo('pylib', PY_REPO),
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const check = e?.levels.find((l) => l.level === 'L1')?.checks.find((c) => c.id === 'L1:pylib:unit');
      want(p, r.outcome === 'gate-failed' && e?.gate === 'fail', `outcome ${r.outcome}, gate ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, check?.passed === false && check.baselineRed !== true, `the new failure was passed off as inherited: ${JSON.stringify(check)}`);
      want(p, Boolean(check?.note?.includes('fail only on the candidate') && check.note.includes('test_new_regression')), `note: ${check?.note}`);
      want(p, Boolean(e?.reasons.some((x) => /^L1 failed: L1:pylib:unit/.test(x))), `reasons: ${e?.reasons.join('; ')}`);
      want(p, !e?.reasons.some((x) => /already red/.test(x)), 'the failure was described as already red');
      want(p, !!e && !feedbackFor(e).includes('not caused by your change'), 'the coder was told to ignore a failure the change added');
      return p;
    },
  },
  {
    name: 'discovery-unlaunchable',
    proves: 'discovery on an app that builds but cannot start ends with a plain "the stack did not boot" result: nothing is accepted, no journey result is claimed, and nothing is installed into the verification profiles',
    expect: () => [],
    custom: (ctx) => discoveryUnlaunchable(ctx),
  },
  {
    name: 'route-no-journey',
    proves: 'a change that adds an API route no feature file and no journey names is flagged by route coverage (never failed), the flag names that route, and the routes that were already documented are not blamed',
    variant: 'route-no-journey',
    tweak: (ctx) => {
      const original = ctx.paths.workspace;
      const copy = privateWorkspace(ctx);
      const profileDir = join(copy, 'verification', 'profiles', 'api');
      writeFileSync(join(profileDir, 'profile.yaml'), demoProfileWithRoutes(original));
      mkdirSync(join(profileDir, 'features'), { recursive: true });
      writeFileSync(join(profileDir, 'features', 'orders.yaml'), DEMO_FEATURE);
    },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const routeFlags = e?.flags.filter((f) => f.kind === 'route-without-journey') ?? [];
      want(p, r.outcome === 'prs-open', `outcome is ${r.outcome}: ${r.reason ?? ''}`);
      want(p, routeFlags.length === 1 && routeFlags[0]!.repo === 'api' && routeFlags[0]!.detail.includes('GET /orders/:id/receipt'), `route flags: ${JSON.stringify(routeFlags)}`);
      want(p, !e?.flags.some((f) => f.kind === 'routes-unreadable' || f.kind === 'feature-route-removed' || f.kind === 'profile-invalid'), `flags: ${JSON.stringify(e?.flags.map((f) => f.kind))}`);
      want(p, e?.gate === 'flagged', `gate is ${e?.gate}: route coverage is advisory, so flagged and not failed (${e?.reasons.join('; ')})`);
      want(p, e?.levels.every((l) => l.status === 'passed') === true, `levels: ${e?.levels.map((l) => `${l.level}=${l.status}`).join(' ')}`);
      return p;
    },
  },
  {
    name: 'api-side-effect',
    proves: 'a fix whose every API response looks right but which writes a wrong row on the side is caught by a read-only probe in a journey, which fails with the rows it saw and the rows it expected; the other levels, the repro and the hidden cases cannot see it',
    variant: 'api-side-effect',
    tweak: (ctx) => {
      const original = ctx.paths.workspace;
      const copy = privateWorkspace(ctx);
      const profileFile = join(copy, 'verification', 'profiles', 'api', 'profile.yaml');
      // One more probe: how many logged views point at a different order than the one that was viewed. It should be none.
      writeFileSync(
        profileFile,
        `${readFileSync(join(original, 'verification', 'profiles', 'api', 'profile.yaml'), 'utf8').trimEnd()}
  view-log-wrong-rows:
    description: How many logged order views name a different order than the one viewed (there should be none).
    service: db
    sql: select count(*)::int from view_log where order_id <> 1
`,
      );
      writeFileSync(
        join(copy, 'verification', 'journeys', 'l4', '003-view-log.json'),
        JSON.stringify({
          name: 'Viewing an order logs that order',
          steps: [
            { target: 'web', path: '/orders/1', expect: { status: 200 } },
            { probe: 'view-log-wrong-rows', expect: { rows: [[0]] } },
          ],
        }),
      );
    },
    expect: (r) => {
      const p: string[] = [];
      const e = r.evidence;
      const l4 = e?.levels.find((l) => l.level === 'L4');
      want(p, r.outcome === 'gate-failed' && e?.gate === 'fail', `outcome ${r.outcome}, gate ${e?.gate}: ${e?.reasons.join('; ')}`);
      want(p, l4?.status === 'failed', `L4 is ${l4?.status}`);
      want(p, e?.levels.filter((l) => l.level !== 'L4').every((l) => l.status === 'passed') === true, `the other levels: ${e?.levels.map((l) => `${l.level}=${l.status}`).join(' ')}`);
      want(p, e?.repro.grade === 'R2' && e.repro.passedOnCandidate === true, `the repro should not see the wrong row: ${JSON.stringify(e?.repro)}`);
      want(p, e?.sealed.status === 'passed' && e.sealed.total > 0 && e.sealed.passed === e.sealed.total, `the hidden cases should not see the wrong row either: ${JSON.stringify(e?.sealed)}`);
      const text = JSON.stringify(l4);
      want(p, text.includes('probe view-log-wrong-rows') && /rows are \[\[[1-9]\d*\]\], expected \[\[0\]\]/.test(text), `the probe's mismatch is not in the L4 result: ${text.slice(0, 600)}`);
      want(p, !text.includes('could not run'), 'the probe errored instead of reading the rows');
      return p;
    },
  },
];

export const scenarioNames = (): string[] => SCENARIOS.map((s) => s.name);

export async function selftest(opts: { only?: string[]; useCache?: boolean; onProgress?: (line: string) => void } = {}): Promise<ScenarioResult[]> {
  // The selftest always runs on the built-in demo workspace, whatever workspace the shell points at.
  const demo = { workspace: DEMO_WORKSPACE, serviceMapFile: join(DEMO_WORKSPACE, 'service-map.yaml') };
  const root = loadContext(demo);
  const results: ScenarioResult[] = [];
  for (const scenario of SCENARIOS.filter((s) => !opts.only?.length || opts.only.includes(s.name))) {
    const started = Date.now();
    opts.onProgress?.(`== ${scenario.name}: ${scenario.proves}`);
    const state = join(root.paths.state, 'selftest', scenario.name);
    rmSync(state, { recursive: true, force: true });
    // Each scenario gets its own state and its own copy of the fixture repos; the check cache is shared.
    const ctx = loadContext({ ...demo, state, cache: root.paths.cache });
    ctx.config.verification.repairRounds = 0;
    // The selftest only ever touches the fixture copies, whatever adapters the config names.
    Object.assign(ctx.config.adapters, { tracker: 'file', codehost: 'local' });
    const fixtures = join(state, 'repos');
    buildFixtures(fixtures);
    for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) repo.path = join(fixtures, name);
    scenario.tweak?.(ctx);

    if (scenario.custom) {
      let problems: string[];
      try {
        problems = await scenario.custom(ctx, (line) => opts.onProgress?.(`   ${line}`));
      } catch (err) {
        problems = [`threw: ${err instanceof Error ? err.message : String(err)}`];
      }
      results.push({ name: scenario.name, proves: scenario.proves, ok: problems.length === 0, problems, seconds: Math.round((Date.now() - started) / 1000) });
      opts.onProgress?.(`   ${problems.length === 0 ? 'OK' : `FAILED: ${problems.join(' | ')}`}`);
      continue;
    }

    const ticketId = scenario.ticket ?? 'BUG-1';
    const plan = JSON.parse(readFileSync(join(ctx.paths.root, 'fixtures/plans', `${scenario.planFile ?? 'BUG-1'}.json`), 'utf8')) as { ticket: string; repos: { name: string; dependsOn?: string[] }[] };
    plan.ticket = ticketId;
    const patches = scenario.patches?.(fixtures) ?? Object.fromEntries(Object.keys(ctx.serviceMap.repos).flatMap((repo) => {
      const patch = variantPatch(fixtures, repo, scenario.variant!);
      return patch === null ? [] : [[repo, patch]];
    }));
    // A variant that touches one repo gets a one-repo plan.
    plan.repos = plan.repos.filter((r) => r.name in patches).map((r) => ({ ...r, dependsOn: (r.dependsOn ?? []).filter((d) => d in patches) }));

    scenario.plan?.(plan);
    const wired = wire(ctx, new FakeRunner({ plan, patches, claims: scenario.claims }), {
      ticketsDir: join(ctx.paths.root, 'fixtures/tickets'),
      plane: { useCache: scenario.fresh ? false : (opts.useCache ?? true), onProgress: (line) => opts.onProgress?.(`   ${line}`) },
    });
    let problems: string[];
    try {
      const result = await runTicket(wired, ticketId);
      problems = await scenario.expect(result, wired);
    } catch (err) {
      problems = [`threw: ${err instanceof Error ? err.message : String(err)}`];
    } finally {
      wired.log.close();
      scenario.after?.();
    }
    results.push({ name: scenario.name, proves: scenario.proves, ok: problems.length === 0, problems, seconds: Math.round((Date.now() - started) / 1000) });
    opts.onProgress?.(`   ${problems.length === 0 ? 'OK' : `FAILED: ${problems.join(' | ')}`}`);
  }
  return results;
}

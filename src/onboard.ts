import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { Document, isMap, parseDocument } from 'yaml';
import { REPO_NAME, type Context } from './config.js';
import { run } from './util/exec.js';
import { git } from './util/git.js';
import { Workbench } from './verify/docker.js';
import { isConfigured, NOT_CONFIGURED } from './verify/ladder.js';
import { toolchainImage } from './verify/toolchain.js';

/** Runs the package of each file given as an argument: the file list is appended by the caller. */
export const GO_TEST_FILES = `sh -c 'go test -count=1 -v $(for f in "$@"; do echo "./$(dirname "$f")"; done | sort -u)' _`;

/**
 * Runs the integration test file(s) named as arguments: each `tests/name.rs` (or `tests/name/main.rs`) becomes `--test name`, so the
 * output names the file ("Running tests/name.rs") and the plane can read its result. A file that is not an integration test target
 * is ignored, and with no such file the whole suite runs. Works for a crate at the repo root; a workspace of crates needs its own command.
 */
export const RUST_TEST_FILES = `sh -c 'a=""; for f in "$@"; do case "$f" in tests/*/*/*) n="";; tests/*/main.rs) n=$(basename "$(dirname "$f")");; tests/*/*) n="";; tests/*.rs) n=$(basename "$f" .rs);; *) n="";; esac; [ -n "$n" ] && a="$a --test $n"; done; cargo test $a' _`;

export interface Detection {
  name: string;
  ecosystem: 'node' | 'python' | 'go' | 'rust' | 'unknown';
  /** Folder under docker/. Absent for Node, which is the default image. */
  toolchain?: string;
  commands: { install: string; l0: string; l1: string; testFiles: string };
  testGlobs: string[];
  defaultBranch: string;
  github?: string;
  hasTests: boolean;
  hasCI: boolean;
  /** A React component library was found (components folder, shadcn or Storybook). Becomes the service map's `ui` block. */
  ui?: { componentDirs: string[]; visual?: { build: string; outDir: string } };
  notes: string[];
}

const readJson = (file: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
};

const has = (dir: string, ...names: string[]): boolean => names.some((n) => existsSync(join(dir, n)));

const hasFilesMatching = (dir: string, re: RegExp, depth = 3): boolean => {
  if (depth < 0) return false;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  for (const e of entries) {
    if (['node_modules', '.git', 'vendor', 'target', '.venv', '__pycache__'].includes(e)) continue;
    const p = join(dir, e);
    let isDir = false;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      continue;
    }
    if (isDir ? hasFilesMatching(p, re, depth - 1) : re.test(e)) return true;
  }
  return false;
};

/**
 * Looks at a repo's files and proposes how the factory should check it. It reads the files and runs nothing. Every guess
 * is a starting point for a person to review: `factory onboard --check` runs the commands to see whether they work.
 */
export function detectRepo(dir: string, nameOverride?: string): Detection {
  if (nameOverride !== undefined && !REPO_NAME.test(nameOverride)) {
    throw new Error(`"${nameOverride}" is not a safe repository name. Use letters, digits, dot, dash and underscore, starting with a letter or digit.`);
  }
  // A folder name may hold spaces or accents. It becomes a folder and a service name, so it is cleaned the same way `factory init` cleans it.
  const folder = basename(resolve(dir)).trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  const name = nameOverride ?? (folder || 'project');
  const notes: string[] = [];
  const d: Detection = {
    name,
    ecosystem: 'unknown',
    commands: { install: 'true', l0: NOT_CONFIGURED, l1: NOT_CONFIGURED, testFiles: NOT_CONFIGURED },
    testGlobs: [],
    defaultBranch: 'main',
    hasTests: false,
    hasCI: existsSync(join(dir, '.github', 'workflows')) || has(dir, '.gitlab-ci.yml', '.circleci'),
    notes,
  };

  const pkgJson = has(dir, 'package.json') ? readJson(join(dir, 'package.json')) : null;
  const pkgScripts = (pkgJson?.scripts ?? {}) as Record<string, string>;
  const nodeHasTests = Boolean(pkgScripts.test && !/no test specified/.test(pkgScripts.test));
  const hasPythonFiles = has(dir, 'pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg');
  const pythonHasTests = has(dir, 'pytest.ini', 'tox.ini', 'conftest.py') || existsSync(join(dir, 'tests')) || /pytest/.test(safeRead(join(dir, 'pyproject.toml')) + safeRead(join(dir, 'requirements.txt')));
  // A repository with both a package.json and Python files is the Python one when only Python has tests (a package.json that holds
  // just a formatter or a linter does not make it a Node project). Otherwise it stays Node. Either way the person is told.
  const preferPython = has(dir, 'package.json') && hasPythonFiles && !nodeHasTests && pythonHasTests;
  if (has(dir, 'package.json') && hasPythonFiles) {
    notes.push(`Found both package.json and Python files. Using ${preferPython ? 'Python (only it has tests)' : 'Node (its package.json has a test script, or Python has none)'}. Check the commands below, and edit the service map if the other one matters.`);
  }
  if (has(dir, 'package.json') && !pkgJson) notes.push('package.json cannot be read (it is not valid JSON), so its scripts were not used.');
  if (has(dir, 'package.json') && !preferPython) {
    d.ecosystem = 'node';
    const pkg = pkgJson ?? {};
    const scripts = (pkg.scripts ?? {}) as Record<string, string>;
    const pm = has(dir, 'pnpm-lock.yaml') ? 'pnpm' : has(dir, 'yarn.lock') ? 'yarn' : 'npm';
    const run_ = (s: string): string => (pm === 'npm' ? `npm run ${s}` : `${pm} run ${s}`);
    d.commands.install = pm === 'pnpm' ? 'pnpm install --frozen-lockfile' : pm === 'yarn' ? 'corepack enable && yarn install --frozen-lockfile' : has(dir, 'package-lock.json') ? 'npm ci' : 'npm install';
    const statics = ['typecheck', 'tsc', 'lint', 'build'].filter((s) => scripts[s]);
    d.commands.l0 = statics.length ? statics.map(run_).join(' && ') : NOT_CONFIGURED;
    if (!statics.length) notes.push('No typecheck, lint or build script in package.json, so level 0 checks nothing.');
    if (scripts.test && !/no test specified/.test(scripts.test)) {
      d.commands.l1 = pm === 'npm' ? 'npm test' : `${pm} test`;
      // How to run a few named test files: the runner's own command when we recognise it, else the project's test script.
      d.commands.testFiles = /vitest/.test(scripts.test) ? `${pm === 'npm' ? 'npx' : `${pm} exec`} vitest run` : /jest/.test(scripts.test) ? `${pm === 'npm' ? 'npx' : `${pm} exec`} jest` : /node\s+--test/.test(scripts.test) ? 'node --test' : `${pm} test --`;
      d.hasTests = true;
    } else notes.push('No test script in package.json: level 1 cannot prove anything until the repo has tests.');
    d.testGlobs = ['**/*.spec.ts', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.js', '**/*.test.js'];
    const deps = { ...((pkg.dependencies ?? {}) as object), ...((pkg.devDependencies ?? {}) as object) } as Record<string, string>;
    const dirs = ['components', 'src/components', 'app/components'].filter((x) => existsSync(join(dir, x)));
    if ((deps.react || deps.next) && (dirs.length > 0 || has(dir, 'components.json', '.storybook'))) {
      d.ui = { componentDirs: dirs.length ? dirs : ['components', 'src/components'] };
      if (has(dir, '.storybook') && scripts['build-storybook']) d.ui.visual = { build: run_('build-storybook'), outDir: 'storybook-static' };
      notes.push(d.ui.visual ? 'A React component library with Storybook was found: UI tickets get a library index, stories and tests are required for new components, and a design image is compared with the rendered story.' : 'A React component library was found, but no Storybook build script: UI tickets get a library index and new components need a story and a test, but no design image can be compared until `build-storybook` exists.');
      if (has(dir, 'components.json')) notes.push('shadcn is configured (components.json).');
      if (!has(dir, '.storybook')) notes.push('No .storybook folder: new components will be asked for stories the repo cannot build yet. Set requireStories: false in the ui block, or add Storybook.');
    }
    if (pm === 'yarn') notes.push('Yarn runs through corepack; the first install may be slow.');
    if (!has(dir, 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json')) notes.push('No lockfile: installs are not reproducible, so checks may differ between runs.');
  } else if (hasPythonFiles) {
    d.ecosystem = 'python';
    d.toolchain = 'python';
    d.commands.install = has(dir, 'requirements.txt') ? 'python -m pip install -q -r requirements.txt' : 'python -m pip install -q -e ".[dev]" || python -m pip install -q -e .';
    d.commands.l0 = 'python -m compileall -q .';
    const usesPytest = (has(dir, 'pytest.ini', 'tox.ini', 'conftest.py') || /pytest/.test(safeRead(join(dir, 'pyproject.toml')) + safeRead(join(dir, 'requirements.txt')) + safeRead(join(dir, 'setup.cfg')))) || existsSync(join(dir, 'tests'));
    if (usesPytest) {
      d.commands.l1 = 'python -m pytest -q -p no:cacheprovider';
      d.commands.testFiles = 'python -m pytest -q -p no:cacheprovider';
      d.hasTests = true;
      if (!/pytest/.test(safeRead(join(dir, 'requirements.txt')) + safeRead(join(dir, 'pyproject.toml')))) notes.push('pytest is not listed in the repo’s dependencies; the install step may need to add it.');
    } else notes.push('No pytest configuration or tests/ folder found: level 1 cannot prove anything yet.');
    d.testGlobs = ['tests/**/test_*.py', '**/*_test.py'];
    if (!has(dir, 'requirements.txt') && !/\[build-system\]|\[project\]/.test(safeRead(join(dir, 'pyproject.toml')))) notes.push('Could not tell how dependencies are declared; check the install command.');
  } else if (has(dir, 'go.mod')) {
    d.ecosystem = 'go';
    d.toolchain = 'go';
    // `go test x_test.go` compiles that one file alone and fails to build (it needs its package). Go runs tests by package, so
    // the file-targeted command maps each named file to its folder and runs that package, verbosely so the result names each test.
    d.commands = { install: 'go mod download', l0: 'go vet ./... && go build ./...', l1: 'go test ./...', testFiles: GO_TEST_FILES };
    d.testGlobs = ['**/*_test.go'];
    d.hasTests = hasFilesMatching(dir, /_test\.go$/);
    if (!d.hasTests) notes.push('No *_test.go files: level 1 cannot prove anything yet.');
  } else if (has(dir, 'Cargo.toml')) {
    d.ecosystem = 'rust';
    d.toolchain = 'rust';
    // `cargo check --all-targets` is a safe level 0 for any crate. `cargo fmt --check` and `cargo clippy` are in the toolchain image, but
    // they fail an existing crate that was never formatted or linted, so they are suggested, not chosen for you.
    d.commands = { install: 'cargo fetch', l0: 'cargo check --all-targets', l1: 'cargo test', testFiles: RUST_TEST_FILES };
    // Only integration tests are test files. Inline `#[cfg(test)]` tests live in source files, run under `cargo test`, and are reported
    // per crate, so the plane cannot show that one of them fails on the base commit.
    d.testGlobs = ['tests/**/*.rs'];
    d.hasTests = hasFilesMatching(join(dir, 'tests'), /\.rs$/, 4);
    if (!d.hasTests) notes.push('No tests/*.rs integration tests found: put new Rust tests in tests/, because the plane can show a test in tests/ failing on the base commit but cannot do that for an inline #[cfg(test)] module.');
    notes.push('Optional level 0: `cargo fmt --check && cargo clippy --all-targets -- -D warnings` (rustfmt and clippy are in the toolchain image). Use it only if the crate already passes both.');
  } else {
    notes.push('No package.json, pyproject.toml/requirements.txt, go.mod or Cargo.toml found. Supported so far: Node, Python, Go, Rust. Another language needs a Dockerfile under docker/ and a toolchain line in the service map.');
  }
  if (!d.hasCI) notes.push('No CI configuration found. The factory protects CI files from agents, so there is nothing to protect here yet.');
  return d;
}

function safeRead(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * The repository's default branch. Never the branch that happens to be checked out. In order: what `origin/HEAD` points at, the only
 * branch if there is one, then `main`, then `master`. With several branches and none of those, it throws and asks for the answer.
 */
export async function defaultBranchOf(dir: string): Promise<string> {
  const head = (await run('git', ['-C', dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim();
  if (head.startsWith('origin/') && head.length > 'origin/'.length) return head.slice('origin/'.length);
  const listed = (await run('git', ['-C', dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  if (listed.length === 1) return listed[0]!;
  // A repository with no commit yet has no branch to list; the name HEAD points at is the one its first commit will create.
  if (listed.length === 0) {
    const unborn = (await run('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD'])).stdout.trim();
    if (unborn) return unborn;
  }
  for (const preferred of ['main', 'master']) if (listed.includes(preferred)) return preferred;
  throw new Error(`could not tell the default branch of ${dir} (branches: ${listed.join(', ') || 'none'}). Set defaultBranch in the service map by hand.`);
}

/** `owner/name` from a GitHub remote URL in any common form: https, ssh, with or without `.git` or a trailing slash. */
export function repoNameFromRemote(remote: string): string | undefined {
  return /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/*$/.exec(remote.trim())?.[1];
}

/** The git facts the file scan cannot see: the default branch and the GitHub remote, when there is one. */
export async function gitFacts(dir: string): Promise<{ defaultBranch: string; github?: string }> {
  const branch = await defaultBranchOf(dir);
  const remote = (await run('git', ['-C', dir, 'remote', 'get-url', 'origin'])).stdout.trim();
  return { defaultBranch: branch, github: repoNameFromRemote(remote) };
}

/** The service-map entry for a detection. The path is written relative to the workspace folder. */
export function serviceMapEntry(d: Detection, repoDir: string, workspaceDir: string): Record<string, unknown> {
  const rel = relative(resolve(workspaceDir), resolve(repoDir)) || '.';
  return {
    path: rel.startsWith('.') ? rel : `./${rel}`,
    ...(d.github ? { github: d.github } : {}),
    defaultBranch: d.defaultBranch,
    service: d.name,
    consumes: [],
    ...(d.toolchain ? { toolchain: d.toolchain } : {}),
    commands: d.commands,
    testGlobs: d.testGlobs,
    ...(d.ui ? { ui: d.ui } : {}),
    // No `stack`: the repo is checked at levels 0 to 2 until someone gives it a stack, journeys and a profile.
  };
}

/** Adds the entry to the workspace's service map, keeping its comments. Refuses to replace an existing repo. */
export function addToServiceMap(file: string, name: string, entry: Record<string, unknown>): void {
  const doc = parseServiceMapForAdd(file, name);
  // `repos:` with nothing under it, or an empty list, becomes a mapping.
  const repos = doc.get('repos', true);
  if (!repos || !isMap(repos)) doc.set('repos', doc.createNode({}));
  doc.setIn(['repos', name], doc.createNode(entry));
  // `repos: {}` written inline becomes a block once it has an entry.
  const node = doc.get('repos', true) as { flow?: boolean } | undefined;
  if (node && 'flow' in node) node.flow = false;
  writeFileSync(file, doc.toString());
}

/** Reads the service map for a write and refuses before anything slow has run: an unreadable file, or a name that is already there. */
export function parseServiceMapForAdd(file: string, name: string): Document {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`there is no service map at ${file}. Create the workspace first with \`factory init-workspace <dir>\`.`);
  }
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw new Error(`${file} is not valid YAML: ${doc.errors[0]!.message.split('\n')[0]}`);
  const repos = doc.get('repos', true);
  if (isMap(repos) && repos.has(name)) throw new Error(`${name} is already in ${file}`);
  return doc;
}

export interface BaselineResult {
  step: 'install' | 'l0' | 'l1';
  command: string;
  exitCode: number;
  seconds: number;
  tail: string;
  /** The repo has no such check, so nothing was run and nothing is proven at this level. */
  notConfigured?: boolean;
}

/** Runs the proposed commands in the toolchain container, on a copy of the repo, to see whether they work. */
export async function checkBaseline(ctx: Context, d: Detection, repoDir: string, onStep: (line: string) => void = () => undefined): Promise<BaselineResult[]> {
  const image = await toolchainImage(ctx, d.toolchain, onStep);
  // A clone of the committed HEAD, not the working folder: untracked files (a real .env, local keys) must never reach a
  // container that runs the repo's own install scripts. Uncommitted edits are not checked; commit them first.
  const scratch = mkdtempSync(join(tmpdir(), 'factory-onboard-'));
  await git(scratch, ['clone', '--quiet', '--no-hardlinks', repoDir, '.']);
  const bench = new Workbench(image, scratch, ctx.config.agent.memory);
  const out: BaselineResult[] = [];
  try {
    const timeoutMs = ctx.config.verification.commandTimeoutMinutes * 60_000;
    for (const step of ['install', 'l0', 'l1'] as const) {
      const command = d.commands[step];
      if (!isConfigured(command)) {
        out.push({ step, command, exitCode: 0, seconds: 0, tail: '', notConfigured: true });
        continue;
      }
      onStep(`${step}: ${command}`);
      const started = Date.now();
      const res = await bench.exec(command, { timeoutMs });
      out.push({ step, command, exitCode: res.code, seconds: Math.round((Date.now() - started) / 1000), tail: `${res.stdout}\n${res.stderr}`.trim().split('\n').slice(-8).join('\n') });
      if (res.code !== 0 && step === 'install') break;
    }
  } finally {
    await bench.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
  return out;
}

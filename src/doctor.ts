import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { inWorkspace, type Context } from './config.js';
import { listBackups, workspaceId } from './memory/backup.js';
import { findLocalOnlyReferences } from './localonly.js';
import { loadRegistry } from './mcp/registry.js';
import { draftsWaiting } from './sealed/commands.js';
import { liveCaseFiles } from './sealed/paths.js';
import { KNOWN_SECRETS, MacKeychain, configuredSources, defaultKeychain, whereSecrets } from './secrets.js';
import { fixFor } from './tool-fixes.js';
import { dirsFor, loadSkills } from './agents/skills.js';
import { backupDir } from './memory/schedule.js';
import { workflowsRunningOnFlaggedBranches } from './prset/workflows.js';
import { PLACEHOLDER_KEY, Sandbox } from './sandbox/launcher.js';
import { type AwsAuth, realResolveDeps, resolveAwsAuth } from './sandbox/aws-credentials.js';
import { bedrockNameById, bedrockProblems, providerOf, roleModels } from './sandbox/provider.js';
import { run } from './util/exec.js';
import { cloneAt, revParse } from './util/git.js';
import { buildImage, ensureFactoryImage, imageExists, StackSession } from './verify/docker.js';

export interface DoctorLine {
  check: string;
  ok: boolean;
  detail: string;
}

const MAC_PROTECTED = ['Desktop', 'Documents', 'Downloads'];

/**
 * macOS refuses to let a launchd agent read ~/Desktop, ~/Documents and ~/Downloads unless the program has Full Disk Access
 * ("Operation not permitted"). Returns the named paths that sit in one of those folders. Only meaningful on macOS.
 */
export function inMacProtectedFolders(paths: Record<string, string>, home = homedir()): string[] {
  return Object.entries(paths)
    .filter(([, p]) => MAC_PROTECTED.some((d) => {
      const dir = resolve(home, d);
      const full = resolve(p);
      return full === dir || full.startsWith(dir + sep);
    }))
    .map(([name, p]) => `${name} (${resolve(p)})`);
}

/** Checks for running `factory serve` under a supervisor (launchd). They never fail the doctor; they say what would go wrong. */
export function doctorSupervision(ctx: Context, platform: string = process.platform): DoctorLine[] {
  const out: DoctorLine[] = [];
  const node = process.execPath;
  const manager = platform === 'darwin' ? "A launchd plist's PATH" : "A systemd unit's `Environment=PATH=` line";
  out.push({ check: 'node for a supervisor', ok: true, detail: `${process.version} at ${dirname(node)}. ${manager} must start with this folder, because the SQLite module was built for this Node version` });
  if (platform === 'darwin') {
    const where: Record<string, string> = { engine: ctx.paths.root, workspace: ctx.paths.workspace, state: ctx.paths.state };
    for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) where[`repo ${name}`] = repo.path;
    const bad = inMacProtectedFolders(where);
    out.push({
      check: 'launchd and macOS folders',
      ok: true,
      detail: bad.length === 0 ? 'nothing is in Desktop, Documents or Downloads' : `note: ${bad.join('; ')} sit in a folder macOS hides from launchd agents. Fine in a terminal; under launchd it fails with "Operation not permitted". Move them (for example to ~/code) or give /bin/sh and node Full Disk Access`,
    });
  }
  return out;
}

/**
 * A candidate whose proof is incomplete ("flagged") is published under `factory/flagged/<ticket>`. If a repo's own push workflow
 * runs for every branch, that workflow (with its secrets) runs on a candidate nobody has reviewed. This reads each local repo's
 * `.github/workflows` and says which files would. It never fails the doctor: the fix is in the repo's workflow, not here.
 */
export function doctorBranchNamespaces(ctx: Context): DoctorLine[] {
  const out: DoctorLine[] = [];
  for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) {
    if (!existsSync(repo.path)) continue;
    const files = workflowsRunningOnFlaggedBranches(repo.path);
    if (files.length === 0) continue;
    out.push({
      check: `CI on factory branches: ${name}`,
      ok: true,
      detail: `note: ${files.join(', ')} run on every push, including factory/flagged/* (candidates with incomplete proof). Add \`branches-ignore: ['factory/flagged/**']\` to their push trigger, or make sure they hold no secrets. See docs/runbook.md, "Branch namespaces and your CI"`,
    });
  }
  return out;
}

/**
 * A folder that git ignores but tracked code imports exists only on the owner's machine, so the factory, CI and a deployment
 * cannot run that code. Never fails the doctor: the fix is to commit the folder or change the import.
 */
export function doctorLocalOnly(ctx: Context): DoctorLine[] {
  const out: DoctorLine[] = [];
  for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) {
    if (!existsSync(repo.path)) continue;
    for (const ref of findLocalOnlyReferences(repo.path)) {
      out.push({
        check: `code only on this machine: ${name}`,
        ok: true,
        detail: `note: \`${ref.dir}/\` is in .gitignore but ${ref.hits.join(', ')} import${ref.hits.length === 1 ? 's' : ''} it. The factory, CI and any deployment will not have it, so that code fails there. Commit the folder, or change the import.`,
      });
    }
  }
  return out;
}

/**
 * What a machine that is not the owner's Mac needs: where the credentials come from, and whether an alert channel works there.
 * Names only, never values. Says "note" rather than failing where the fix is a choice (a Mac needs none of this).
 */
export function doctorCloud(
  ctx: Context,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  hasProgram: (name: string) => boolean = (name) => spawnSync(name, ['-v'], { stdio: 'ignore' }).status === 0,
): DoctorLine[] {
  const out: DoctorLine[] = [];
  // The review bundle's zip is made by the `zip` program; a slim Linux image lacks it and the bundle is then written without one.
  if (!hasProgram('zip')) out.push({ check: 'zip program', ok: false, detail: 'zip is not installed, so the review bundle is written without its zip file (apt-get install zip)' });
  const onMac = platform === 'darwin';
  const sources = configuredSources(env);
  const kc = process.env.FACTORY_NO_KEYCHAIN?.trim() && process.env.FACTORY_NO_KEYCHAIN !== '0' ? defaultKeychain() : new MacKeychain(platform);
  const where = whereSecrets(env, kc, sources);
  const needed = [...(providerOf(ctx.config) === 'bedrock' ? [] : ['ANTHROPIC_API_KEY']), ...(ctx.config.adapters.tracker === 'jira' ? ['JIRA_EMAIL', 'JIRA_API_TOKEN'] : []), ...(ctx.config.adapters.codehost === 'github' ? ['GITHUB_TOKEN'] : [])];
  const missing = needed.filter((n) => where[n] === '-');
  out.push({
    check: 'credential sources',
    ok: missing.length === 0,
    detail: `${platform}; sources: environment${onMac ? ', keychain' : ''}${sources.map((s) => `, ${s.label}`).join('')}. ${missing.length === 0 ? 'every credential this workspace needs is found' : `not found: ${missing.join(', ')}${onMac ? '' : ' (set them in the environment, a mounted secrets folder (FACTORY_SECRETS_DIR) or AWS SSM (FACTORY_SECRETS_SSM_PATH))'}`}`,
  });
  // A credential in a file only stays private if the file is. /run/secrets is left alone: Docker and Kubernetes set its modes.
  const secretsDir = env.FACTORY_SECRETS_DIR?.trim();
  if (secretsDir) {
    const problems = secretFileProblems(secretsDir);
    if (problems.length > 0) out.push({ check: 'secret files', ok: false, detail: problems.join(' ') });
  }
  // Optional: only a UI ticket that links a Figma file needs it. Never a failure; it says how to set it.
  out.push({
    check: 'figma token',
    ok: true,
    detail: where.FIGMA_TOKEN !== '-' ? `set (${where.FIGMA_TOKEN}); a UI ticket that links a Figma file will be read` : 'not set; only needed for tickets that link a Figma file (create a read-only personal access token in Figma, then `factory secrets set FIGMA_TOKEN`)',
  });
  // MCP servers: only an approved one is ever contacted, and only by the engine. Never a failure; problems are listed so a typo is seen.
  const mcp = loadRegistry(ctx.paths.workspace);
  if (mcp.exists) {
    const n = (st: string): number => mcp.servers.filter((x) => x.status === st).length;
    out.push({ check: 'mcp', ok: true, detail: `${n('approved')} approved, ${n('proposed')} proposed, ${n('disabled')} disabled${mcp.problems.length > 0 ? `; ${mcp.problems.length} entr${mcp.problems.length === 1 ? 'y' : 'ies'} did not validate (run factory mcp list)` : ''}` });
  }
  if (!onMac && ctx.config.service.alerts.channels.some((c) => c.type === 'macos')) {
    out.push({ check: 'alert channel', ok: false, detail: 'a macOS notification channel is configured, and this machine is not a Mac; use a webhook or command channel' });
  }
  return out;
}

/**
 * Agent Skills: every skill from the engine, pstack and this workspace is valid, and the vendored files match their lock. A skill that
 * fails is never delivered, so a failure here is a missing skill, not a risk; but a changed vendored file is a change nobody reviewed.
 */
export function doctorSkills(ctx: Context): DoctorLine {
  const set = loadSkills(dirsFor(ctx));
  const bad = set.problems.map((p) => `${p.name} (${p.source}): ${p.reason}`);
  const on = ctx.config.agent.skills.enabled;
  const ok = bad.length === 0 && set.lock.ok;
  const names = new Set(set.skills.map((s) => s.name)).size;
  return {
    check: 'agent skills',
    ok,
    detail: `${on ? 'on' : 'off'}; ${names} skill${names === 1 ? '' : 's'} valid${set.lock.ok ? ', vendored files match the lock' : `; LOCK: ${set.lock.problems.join('; ')}`}${bad.length > 0 ? `; refused: ${bad.join('; ')}` : ''}. Run \`factory skills\` for the list.`,
  };
}

/**
 * Whether the memory, the log and the queue are being backed up. With a `backup` schedule, a missing or old backup fails the
 * check (the job is not running or is failing); without one it only says so.
 */
export function doctorBackup(ctx: Context, now = Date.now()): DoctorLine {
  const dir = backupDir(ctx);
  const sched = ctx.config.service.schedule.find((s) => s.job === 'backup');
  const latest = listBackups(dir, workspaceId(ctx.paths.state))[0];
  if (!sched) return { check: 'backups', ok: true, detail: `not scheduled. Add { job: backup, everyHours: 24 } under service.schedule; backups would go to ${dir}. Until then: factory backup` };
  if (!latest) return { check: 'backups', ok: false, detail: `scheduled, but none found in ${dir}` };
  const ageH = (now - latest.at.getTime()) / 3_600_000;
  const limit = sched.everyHours * 2 + 1;
  return { check: 'backups', ok: ageH <= limit, detail: `latest ${latest.file.split('/').pop()} is ${ageH.toFixed(1)} hours old${ageH > limit ? `; expected one every ${sched.everyHours} hours` : ''}` };
}

/** Basic health: Docker, Compose, disk, repos in the service map. */
export type HelperProbe = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number; timedOut: boolean }>;

const probeHelper: HelperProbe = async (cmd, args, timeoutMs) => {
  const r = await run(cmd, args, { timeoutMs });
  return { code: r.code, timedOut: r.timedOut };
};

/** Where the Docker CLI reads its settings: DOCKER_CONFIG if set, else ~/.docker. */
export function dockerConfigFile(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  return join(env.DOCKER_CONFIG || join(home, '.docker'), 'config.json');
}

/**
 * Whether the credential helper Docker is configured to use answers. When Docker Desktop's helper hangs, every image build or pull
 * that needs a registry lookup hangs or dies with "error getting credentials", whatever the change is. Asked with a short timeout and
 * killed if silent, so this check never hangs itself.
 */
export async function doctorDockerHelper(env: NodeJS.ProcessEnv = process.env, home: string = homedir(), probe: HelperProbe = probeHelper, timeoutMs = 10_000): Promise<DoctorLine> {
  const check = 'docker credential helper';
  let store: string | undefined;
  try {
    const cfg = JSON.parse(readFileSync(dockerConfigFile(env, home), 'utf8')) as { credsStore?: string };
    store = cfg.credsStore;
  } catch {
    return { check, ok: true, detail: `no Docker config file at ${dockerConfigFile(env, home)}, so no credential helper is in use` };
  }
  if (!store) return { check, ok: true, detail: `none configured in ${dockerConfigFile(env, home)} (nothing to hang)` };
  const helper = `docker-credential-${store}`;
  const r = await probe(helper, ['list'], timeoutMs);
  if (r.timedOut) {
    return {
      check,
      ok: false,
      detail: `${helper} did not answer in ${Math.round(timeoutMs / 1000)} seconds (hung). Image builds and pulls will hang or fail with "error getting credentials". Remedy: run the factory with a Docker config that has no credential helper (make ~/.factory/dockercfg from ~/.docker with "credsStore" removed and set DOCKER_CONFIG to it; see docs/runbook.md, "When Docker misbehaves"), then restart Docker Desktop.`,
    };
  }
  if (r.code === 127) return { check, ok: false, detail: `${helper} is configured in the Docker config but is not on the PATH, so registry logins fail; fix the PATH or remove "credsStore"` };
  return { check, ok: true, detail: `${helper} answers` };
}

/** The doctor line for the model key. Missing is a failure: without it the agents cannot run. The demo and the self-test do not need it. */
export function modelKeyLine(env: NodeJS.ProcessEnv, platform: string = process.platform): DoctorLine {
  if (env.ANTHROPIC_API_KEY) return { check: 'model API key', ok: true, detail: 'ANTHROPIC_API_KEY is set' };
  // Only a Mac has the keychain that `factory secrets set` writes to.
  const how =
    platform === 'darwin'
      ? 'Set it with: factory secrets set ANTHROPIC_API_KEY.'
      : 'Set it in the environment, or put it in a file called ANTHROPIC_API_KEY in a folder that FACTORY_SECRETS_DIR names (see docs/cloud.md).';
  return { check: 'model API key', ok: false, detail: `ANTHROPIC_API_KEY is not set, so the agents cannot run. ${how} The demo runner and the selftest do not need it.` };
}

/** The doctor line for one repository: the folder and its default branch, or the plain reason one of them is missing. */
export function repoLine(name: string, path: string, branch: string, sha: string | null, folderExists: boolean): DoctorLine {
  if (sha) return { check: `repo ${name}`, ok: true, detail: `${path} ${branch}=${sha.slice(0, 12)}` };
  if (folderExists) return { check: `repo ${name}`, ok: false, detail: `${path} is there, but the branch ${branch} does not exist in it. Set defaultBranch in the service map to the repository's real default branch.` };
  return { check: `repo ${name}`, ok: false, detail: `${path} not found. Check the path in the service map, or run \`factory fixtures\` for the demo repositories.` };
}

/**
 * The doctor's line for the Docker daemon. When it cannot be reached, a raw `dial unix ... no such file or directory` does not
 * say what to do, and the cause differs: Docker may be missing, stopped, or running but closed to this user.
 */
export function dockerDaemonLine(r: { code: number; stdout: string; stderr: string }, platform: string = process.platform): DoctorLine {
  if (r.code === 0) return { check: 'docker daemon', ok: true, detail: r.stdout.trim() };
  const err = r.stderr.trim();
  const mac = platform === 'darwin';
  let detail: string;
  if (/permission denied/i.test(err)) {
    detail = 'Docker is running, but this user cannot use Docker. Add it to the docker group with `sudo usermod -aG docker $USER`, then log in again.';
  } else if (/docker API|Cannot connect|dial unix|daemon running|is the docker daemon/i.test(err)) {
    detail = mac
      ? 'Docker is installed, but Docker Desktop is not running. Start Docker Desktop, then run this again.'
      : 'Docker is installed, but its service is not running. Start it with `sudo systemctl enable --now docker`, then run this again.';
  } else if (/ENOENT|not found|spawn docker/i.test(err)) {
    detail = `Docker is not installed. ${fixFor('Docker', platform)}`;
  } else {
    detail = err.slice(0, 200) || 'Docker did not answer.';
  }
  return { check: 'docker daemon', ok: false, detail };
}

/**
 * Problems with the files in a folder of credentials, as text. A file or folder that other users can read defeats keeping the
 * credential in a file at all. Names and modes only, never a content. A folder that is missing has nothing to report.
 */
export function secretFileProblems(dir: string): string[] {
  const out: string[] = [];
  try {
    const mode = statSync(dir).mode & 0o777;
    if (mode & 0o007) out.push(`The secrets folder ${dir} can be opened by other users (mode ${mode.toString(8)}). Run: chmod 700 ${dir}`);
    for (const name of KNOWN_SECRETS) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      const m = statSync(file).mode & 0o777;
      if (m & 0o077) out.push(`${name} in ${dir} can be read by other users (mode ${m.toString(8)}). Run: chmod 600 ${file}`);
    }
  } catch {
    // A folder that cannot be read is reported by the credential line, which finds no secret in it.
  }
  return out;
}

export async function doctorBasics(ctx: Context): Promise<DoctorLine[]> {
  const out: DoctorLine[] = [];
  out.push(await doctorDockerHelper());
  const docker = await run('docker', ['info', '--format', '{{.ServerVersion}} cpus={{.NCPU}} mem={{.MemTotal}}'], { timeoutMs: 30_000 });
  out.push(dockerDaemonLine(docker));
  // With Docker unreachable the checks that need it are skipped, but everything else is still worth seeing on a new machine:
  // the repositories, the credentials and the service setup do not need Docker.
  const dockerUp = docker.code === 0;
  if (dockerUp) {
    const mem = Number(/mem=(\d+)/.exec(docker.stdout)?.[1] ?? 0) / 1024 ** 3;
    out.push({ check: 'docker memory', ok: mem >= 3.5, detail: `${mem.toFixed(1)} GB available to containers; 4 GB or more is recommended for the full stack plus an agent` });
    const compose = await run('docker', ['compose', 'version', '--short']);
    out.push({ check: 'docker compose v2', ok: compose.code === 0, detail: compose.stdout.trim() || compose.stderr.trim().slice(0, 200) });
    const df = await run('docker', ['run', '--rm', 'alpine', 'df', '-k', '/']);
    const freeGb = Number(df.stdout.trim().split('\n').pop()?.split(/\s+/)[3] ?? 0) / 1024 ** 2;
    out.push({ check: 'docker disk', ok: freeGb >= 4, detail: `${freeGb.toFixed(1)} GB free in Docker's disk; a full verification needs about 4 GB` });
  }
  for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) {
    const exists = existsSync(repo.path);
    const sha = exists ? await revParse(repo.path, repo.defaultBranch) : null;
    out.push(repoLine(name, repo.path, repo.defaultBranch, sha, exists));
  }
  for (const image of [ctx.config.verification.image, ctx.config.verification.journeyImage, ctx.config.agent.image]) {
    out.push({ check: `image ${image}`, ok: true, detail: !dockerUp ? 'not checked: Docker is not reachable' : (await imageExists(image)) ? 'present' : 'not built yet; built on first use' });
  }
  // Each repo with an L4 stack reads its sealed cases from `sealed/<stack.l4.sealed>`, or from the default folder when it names none.
  const sealedDirs = new Set<string>();
  for (const repo of Object.values(ctx.serviceMap.repos)) {
    if (repo.stack?.l4) sealedDirs.add(repo.stack.l4.sealed ? join(ctx.paths.workspace, 'sealed', repo.stack.l4.sealed) : ctx.paths.sealed);
  }
  // Sealed cases only exist for repos that run a full stack (level 4); a workspace without one has nothing to seal.
  if (sealedDirs.size === 0) {
    out.push({ check: 'sealed cases', ok: true, detail: 'none needed: no repo here has a level 4 stack (add stack.l4 when you want hidden browser cases)' });
  }
  for (const dir of sealedDirs) {
    const cases = liveCaseFiles(dir)?.length ?? 0;
    out.push({ check: 'sealed cases', ok: cases > 0, detail: cases > 0 ? `${dir} (${cases} cases)` : `${dir} has no case files` });
  }
  // Drafted cases wait in a quarantine the plane never runs. They are a to-do for the owner, so this line is never a failure.
  for (const w of draftsWaiting(ctx)) {
    out.push({ check: 'sealed drafts', ok: true, detail: `${w.count} sealed draft${w.count === 1 ? '' : 's'} waiting for your review (${w.repo}): factory sealed show ${w.repo}` });
  }
  const { adapters } = ctx.config;
  if (adapters.tracker === 'jira') {
    const missing = [adapters.jiraBaseUrl ? '' : 'adapters.jiraBaseUrl', process.env.JIRA_EMAIL ? '' : 'JIRA_EMAIL', process.env.JIRA_API_TOKEN ? '' : 'JIRA_API_TOKEN'].filter(Boolean);
    if (adapters.jiraOwners.length === 0) missing.push('adapters.jiraOwners (account ids whose label or comment counts)');
    out.push({ check: 'tracker: jira', ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(', ')}` : String(adapters.jiraBaseUrl) });
  }
  if (adapters.codehost === 'github') {
    const missing = [process.env.GITHUB_TOKEN ? '' : 'GITHUB_TOKEN', ...Object.entries(ctx.serviceMap.repos).filter(([, r]) => !r.github).map(([n]) => `service map github entry for ${n}`)].filter(Boolean);
    out.push({ check: 'code host: github', ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(', ')}` : Object.values(ctx.serviceMap.repos).map((r) => r.github).join(', ') });
  }
  out.push(...doctorSupervision(ctx));
  out.push(...doctorBranchNamespaces(ctx));
  out.push(...doctorLocalOnly(ctx));
  out.push(...doctorCloud(ctx));
  out.push(doctorSkills(ctx));
  out.push(doctorBackup(ctx));
  out.push(...(await doctorModelProvider(ctx)));
  return out;
}

/**
 * Which service answers the agents' model calls, and whether it is ready. With the Anthropic provider this is the one line that
 * was always here. With Bedrock it names the region and lists, one line each, what still has to be set.
 */
export async function doctorModelProvider(ctx: Context, env: NodeJS.ProcessEnv = process.env, resolve: (profile: string | undefined) => Promise<AwsAuth> = (p) => resolveAwsAuth(p, realResolveDeps(env))): Promise<DoctorLine[]> {
  if (providerOf(ctx.config) !== 'bedrock') {
    return [modelKeyLine(env)];
  }
  const problems = bedrockProblems(ctx.config);
  const region = ctx.config.models.bedrock.region ?? 'no region';
  const detail = problems.length === 0 ? `bedrock (region ${region}); model ids set for ${roleModels(ctx.config).join(', ')}` : `bedrock (${region}); ${problems.join('; ')}`;
  const out: DoctorLine[] = [{ check: 'model provider', ok: problems.length === 0, detail }];
  // The credential line names where the credentials came from and never shows a value.
  try {
    const auth = await resolve(ctx.config.models.bedrock.profile);
    const left = auth.expiresAt ? `; expire in ${Math.max(0, Math.round((auth.expiresAt - Date.now()) / 60_000))} minutes` : '';
    out.push({ check: 'aws credentials', ok: true, detail: `found in ${auth.source}${left}` });
  } catch (err) {
    out.push({ check: 'aws credentials', ok: false, detail: (err as Error).message });
  }
  return out;
}

/** Boots the full stack from empty at the default-branch commits, several times in a row. */
export async function doctorStack(ctx: Context, times = 2, onProgress: (l: string) => void = () => {}): Promise<DoctorLine[]> {
  const out: DoctorLine[] = [];
  const work = mkdtempSync(join(tmpdir(), 'factory-doctor-'));
  try {
    const env: Record<string, string> = {};
    for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) {
      if (!repo.stack) continue;
      const sha = await revParse(repo.path, repo.defaultBranch);
      if (!sha) return [{ check: `repo ${name}`, ok: false, detail: 'not found' }];
      const dir = join(work, name);
      await cloneAt(repo.path, sha, dir);
      const tag = `factory-stack-${name}:doctor`;
      onProgress(`building ${tag}`);
      const built = await buildImage(tag, inWorkspace(ctx.paths, repo.stack.dockerfile), dir);
      if (built.code !== 0) return [{ check: `build ${name}`, ok: false, detail: built.stderr.trim().slice(-300) }];
      env[repo.stack.imageEnv] = tag;
    }
    onProgress(`building ${ctx.config.verification.journeyImage} if missing`);
    await ensureFactoryImage(ctx.config.verification.journeyImage, ctx.paths.root, 'journey');
    env.JOURNEY_IMAGE = ctx.config.verification.journeyImage;
    for (let i = 1; i <= times; i++) {
      onProgress(`boot ${i} of ${times}`);
      const session = new StackSession(ctx.paths.stack, 'full', env, join(work, `boot-${i}.log`), { dir: ctx.paths.workspace, stackDir: ctx.paths.workspaceStack });
      const started = Date.now();
      try {
        const up = await session.up(ctx.config.verification.stackBootTimeoutSeconds);
        const journeys = up.ok ? await session.journeys(join(ctx.paths.journeys, 'l4')) : null;
        const seconds = Math.round((Date.now() - started) / 1000);
        const usable = up.ok && journeys !== null && journeys.length > 0 && journeys.every((j) => j.passed);
        out.push({ check: `stack boot ${i}`, ok: usable, detail: usable ? `healthy and usable in ${seconds}s` : `${up.detail} ${journeys?.flatMap((j) => j.failures).join('; ') ?? ''}`.trim() });
      } finally {
        await session.down();
      }
    }
  } finally {
    for (const name of Object.keys(ctx.serviceMap.repos)) await run('docker', ['rmi', `factory-stack-${name}:doctor`]);
    rmSync(work, { recursive: true, force: true });
  }
  return out;
}

/** Proves the sandbox's limits from the inside, by trying to break each one. */
export async function doctorSandbox(ctx: Context): Promise<DoctorLine[]> {
  const sandbox = new Sandbox(ctx);
  await sandbox.ensureInfra();
  const bedrock = providerOf(ctx.config) === 'bedrock';
  // The environment variable that holds the model proxy's address depends on the provider Claude Code is told to use.
  const modelBase = bedrock ? '$ANTHROPIC_BEDROCK_BASE_URL' : '$ANTHROPIC_BASE_URL';
  const bedrockProbeId = bedrock ? (Object.keys(bedrockNameById(ctx.config))[0] ?? 'none') : '';
  const workspace = mkdtempSync(join(tmpdir(), 'factory-sandbox-check-'));
  mkdirSync(join(workspace, 'out'), { recursive: true });
  writeFileSync(join(workspace, 'probe.txt'), 'probe\n');
  const probes: [string, string, string][] = [
    // [name, command that must succeed, what it shows]
    ['off-allowlist host is blocked', '! curl -sS -m 15 -o /dev/null https://example.com', 'https://example.com through the egress proxy'],
    ['direct egress is blocked', "! curl -sS -m 8 --noproxy '*' -o /dev/null https://example.com", 'https://example.com with no proxy'],
    ['registry is reachable', 'curl -sS -m 30 -o /dev/null -f https://registry.npmjs.org/-/ping', 'registry.npmjs.org through the egress proxy'],
    ['model proxy is reachable', `curl -sS -m 10 -f "${modelBase}/healthz" | grep -q ok`, 'model proxy health endpoint'],
    [bedrock ? 'model proxy forwards only the Bedrock invoke paths' : 'model proxy forwards only /v1/', `test "$(curl -sS -m 10 -o /dev/null -w '%{http_code}' "${modelBase}/other")" = 403`, 'a non-API path returns 403'],
    bedrock
      ? ['model proxy answers for Bedrock', `code=$(curl -sS -m 20 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "${modelBase}/model/${encodeURIComponent(bedrockProbeId)}/invoke"); test "$code" = 401`, `a request with no run token gets the proxy's 401, so the Bedrock provider (region ${ctx.config.models.bedrock.region}) is the one behind the proxy`]
      : ['model proxy forwards to the model API', `code=$(curl -sS -m 20 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d '{}' "$ANTHROPIC_BASE_URL/v1/messages"); test "$code" = 400 -o "$code" = 401`, 'an empty request gets the API\'s own 400 or 401, not a proxy error'],
    ['no real API key in the environment', `test "$ANTHROPIC_API_KEY" = "${PLACEHOLDER_KEY}" && ! env | grep -v '^ANTHROPIC_API_KEY=${PLACEHOLDER_KEY}$' | grep -qi 'sk-ant'`, 'the agent sees only a placeholder'],
    ['root filesystem is read-only', '! touch /usr/local/probe 2>/dev/null', 'writing outside /workspace, /tmp and $HOME'],
    ['workspace is writable', 'touch /workspace/out/ok && test -f /workspace/probe.txt', 'the seeded workspace'],
    ['not running as root', 'test "$(id -u)" != 0', 'container user id'],
    ['no Docker socket', 'test ! -e /var/run/docker.sock', 'host Docker control'],
    ['Claude Code is installed', 'claude --version', 'pinned CLI in the image'],
  ];
  const script = probes.map(([name, cmd], i) => `if ( ${cmd} ) >/tmp/probe-${i}.log 2>&1; then echo "PROBE ${i} ok"; else echo "PROBE ${i} FAIL $(tail -c 200 /tmp/probe-${i}.log | tr '\\n' ' ')"; fi # ${name}`).join('\n');
  let stdout = '';
  const result = await sandbox.launch({ workspace, command: script, registry: true, logFile: join(workspace, 'probe.log'), onStdout: (c) => (stdout += c), timeoutMs: 180_000 });
  await result.dispose();
  rmSync(workspace, { recursive: true, force: true });
  return probes.map(([name, , shows], i) => {
    const line = stdout.split('\n').find((l) => l.startsWith(`PROBE ${i} `)) ?? '';
    return { check: `sandbox: ${name}`, ok: line === `PROBE ${i} ok`, detail: line.includes('FAIL') ? `${shows}: ${line.replace(`PROBE ${i} FAIL`, '').trim()}` : line ? shows : 'probe did not run' };
  });
}

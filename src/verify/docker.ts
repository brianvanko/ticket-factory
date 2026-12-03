import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { run, type ExecResult } from '../util/exec.js';
import { planeEnv } from './env.js';

const rand = (): string => randomBytes(4).toString('hex');

export async function imageExists(tag: string): Promise<boolean> {
  return (await run('docker', ['image', 'inspect', tag])).code === 0;
}

export async function buildImage(tag: string, dockerfile: string, context: string, logFile?: string): Promise<ExecResult> {
  return run('docker', ['build', '-q', '-t', tag, '-f', dockerfile, context], {
    env: planeEnv({ DOCKER_BUILDKIT: '1' }),
    logFile,
    timeoutMs: 20 * 60_000,
  });
}

/** Builds an image from a directory under `docker/` in the factory repo unless it already exists. */
export async function ensureFactoryImage(tag: string, root: string, name: string, logFile?: string): Promise<void> {
  if (await imageExists(tag)) return;
  const built = await buildImage(tag, join(root, 'docker', name, 'Dockerfile'), join(root, 'docker', name), logFile);
  if (built.code !== 0) throw new Error(`could not build ${tag}: ${(built.stderr + built.stdout).trim().slice(-600)}`);
}

/**
 * A throwaway container holding a copy of one checkout. Commands run inside
 * it; nothing on the host is mounted except a shared package cache volume.
 */
export class Workbench {
  private name: string | null = null;
  /** The throwaway package-store volume of a bench with `privateStore`, removed when it stops. */
  private privateVolume: string | null = null;

  /**
   * `privateStore`: give the container its own package store instead of the shared cache volume. Used wherever hidden tests
   * run: a shared volume outlives the container, so whatever runs next to a hidden test could leave something in it for a
   * later online run to read. The cost is that nothing is cached, so install downloads everything again.
   */
  constructor(
    private readonly image: string,
    private readonly checkout: string,
    private readonly memory = '1500m',
    private readonly privateStore = false,
  ) {}

  /** True while the container exists. A new container starts empty: nothing installed in an earlier one is there. */
  get running(): boolean {
    return this.name !== null;
  }

  /** Every Docker command of the plane runs with the sanitized environment, never the orchestrator's own. */
  private dock(args: string[], opts: Parameters<typeof run>[2] = {}): ReturnType<typeof run> {
    return run('docker', args, { ...opts, env: planeEnv() });
  }

  private async start(): Promise<void> {
    if (this.name) return;
    const name = `factory-bench-${rand()}`;
    const store = this.privateStore ? `factory-store-${name.slice('factory-bench-'.length)}` : 'factory-pnpm-store';
    const started = await this.dock(['run', '-d', '--name', name, '--memory', this.memory, '-v', `${store}:/pnpm-store`, this.image, 'sleep', 'infinity']);
    if (started.code !== 0) {
      if (this.privateStore) await this.dock(['volume', 'rm', '-f', store]);
      throw new Error(`could not start a verification container: ${started.stderr.trim()}`);
    }
    if (this.privateStore) this.privateVolume = store;
    this.name = name;
    await this.copyIn(`${this.checkout}/.`, '.');
  }

  async exec(command: string, opts: { env?: Record<string, string>; logFile?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    await this.start();
    const env = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    return this.dock(['exec', ...env, '-w', '/work', this.name!, 'sh', '-c', command], { logFile: opts.logFile, timeoutMs: opts.timeoutMs });
  }

  /** Takes the container off every network. Used before hidden tests are put in, so nothing can send them anywhere. */
  async cutNetwork(): Promise<boolean> {
    await this.start();
    return (await this.dock(['network', 'disconnect', 'bridge', this.name!])).code === 0;
  }

  private readonly joined = new Set<string>();

  /** Connects the container to an extra (internal) network, for example the one a throwaway database lives on. Idempotent. */
  async joinNetwork(network: string): Promise<void> {
    await this.start();
    if (this.joined.has(network)) return;
    const r = await this.dock(['network', 'connect', network, this.name!]);
    if (r.code !== 0 && !/already exists/i.test(r.stderr)) throw new Error(`could not connect the container to ${network}: ${r.stderr.trim()}`);
    this.joined.add(network);
  }

  /** Disconnects from a network joined with `joinNetwork`, so the network can be removed. Never throws. */
  async leaveNetwork(network: string): Promise<void> {
    if (!this.name || !this.joined.delete(network)) return;
    await this.dock(['network', 'disconnect', '-f', network, this.name]);
  }

  /** Copies a host file or directory into the container, relative to /work unless absolute. */
  async copyIn(hostPath: string, containerPath: string): Promise<void> {
    await this.start();
    const dest = containerPath.startsWith('/') ? containerPath : `/work/${containerPath}`;
    const parent = containerPath === '.' ? '/work' : dirname(dest);
    await this.dock(['exec', '-u', 'root', this.name!, 'mkdir', '-p', parent]);
    const cp = await this.dock(['cp', hostPath, `${this.name}:${dest}`]);
    if (cp.code !== 0) throw new Error(`docker cp into container failed: ${cp.stderr.trim()}`);
    // `docker cp` writes as root. Hand the copy to whoever owns /work (the image's unprivileged user, whatever it is
    // called), so tools that write beside the sources (bytecode, build output) work in every repo.
    const owned = await this.dock(['exec', '-u', 'root', this.name!, 'sh', '-c', `chown -R "$(stat -c %u:%g /work)" '${(containerPath === '.' ? '/work' : dest).replace(/'/g, "'\\''")}'`]);
    if (owned.code !== 0) throw new Error(`could not give the copy to the container user: ${owned.stderr.trim()}`);
  }

  /** Why the last `copyOut` refused what the candidate produced, if it did. */
  copyProblem?: string;
  /** What `copyOut` accepts, checked in the container before anything is copied. Settable for tests. */
  copyLimits = { files: MAX_OUT_FILES, bytes: MAX_OUT_BYTES };

  /**
   * Copies a path out of the container to the host. The candidate wrote it, so it is untrusted: `docker cp` keeps symbolic
   * links as links, and the plane reads these files on the host, where a link would resolve against the host's own
   * filesystem. Anything that is not a plain file or folder, or is too big, is deleted again and the copy is refused.
   */
  async copyOut(containerPath: string, hostPath: string): Promise<boolean> {
    await this.start();
    this.copyProblem = undefined;
    const from = containerPath.startsWith('/') ? containerPath : `/work/${containerPath}`;
    // Measure inside the container first. `docker cp` writes everything it is given to the host before any check can run, so
    // a candidate that fills its output with gigabytes would fill the host's disk first. If the measure itself fails (an image
    // without GNU find or du) the copy goes ahead and the checks below still apply.
    const q = `'${from.replace(/'/g, "'\\''")}'`;
    const probe = await this.dock(['exec', this.name!, 'sh', '-c', `p=${q}; if [ -d "$p" ]; then echo "$(find "$p" | wc -l) $(du -sb "$p" | cut -f1)"; else echo "1 $(stat -c %s "$p")"; fi`]);
    const [files, bytes] = probe.stdout.trim().split(/\s+/).map(Number);
    if (probe.code === 0 && Number.isFinite(files) && Number.isFinite(bytes)) {
      if (files! > this.copyLimits.files) {
        this.copyProblem = `refused the build output: it has ${files} entries (the limit is ${this.copyLimits.files})`;
        return false;
      }
      if (bytes! > this.copyLimits.bytes) {
        this.copyProblem = `refused the build output: it is ${bytes} bytes (the limit is ${this.copyLimits.bytes})`;
        return false;
      }
    }
    mkdirSync(dirname(hostPath), { recursive: true });
    const cp = await this.dock(['cp', `${this.name}:${from}`, hostPath]);
    if (cp.code !== 0) return false;
    const bad = findUnsafeOutput(hostPath);
    if (bad) {
      rmSync(hostPath, { recursive: true, force: true });
      this.copyProblem = `refused the build output: ${bad}`;
      return false;
    }
    return true;
  }

  async stop(): Promise<void> {
    if (this.name) await this.dock(['rm', '-f', this.name]);
    this.name = null;
    this.joined.clear();
    if (this.privateVolume) await this.dock(['volume', 'rm', '-f', this.privateVolume]);
    this.privateVolume = null;
  }

  /** The name of this bench's private store volume while it exists (for tests). */
  get privateStoreName(): string | null {
    return this.privateVolume;
  }
}

const MAX_OUT_FILES = 20_000;
const MAX_OUT_BYTES = 500 * 1024 * 1024;

/**
 * Walks something a candidate produced and returns the first reason it must not be read on the host, or null. Only regular
 * files and folders are allowed: no symbolic links, devices, sockets or pipes, and a size and count cap. Uses lstat, so a
 * link is judged as a link and never followed.
 */
export function findUnsafeOutput(root: string): string | null {
  let files = 0;
  let bytes = 0;
  const walk = (p: string): string | null => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return `${relative(root, p) || '.'} is a symbolic link`;
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) {
        const bad = walk(join(p, name));
        if (bad) return bad;
      }
      return null;
    }
    if (!st.isFile()) return `${relative(root, p) || '.'} is not a regular file`;
    files++;
    bytes += st.size;
    if (files > MAX_OUT_FILES) return `more than ${MAX_OUT_FILES} files`;
    if (bytes > MAX_OUT_BYTES) return `more than ${MAX_OUT_BYTES} bytes`;
    return null;
  };
  return walk(root);
}

export interface JourneyResult {
  file: string;
  name: string;
  passed: boolean;
  failures: string[];
  /** True when the journey drove a real browser. */
  browser?: boolean;
  /** Console errors and failed requests seen during the journey. Reported, not judged. */
  observed?: string[];
  /** Outside hosts the page tried to reach; the stack has no route out, so these always fail. */
  external?: string[];
  /** Pictures saved for this journey, relative to the screenshots folder. */
  pictures?: string[];
}

/** One boot of the compose stack under a unique project name. */
export class StackSession {
  readonly project = `factory-stack-${rand()}`;
  /** Why a public journey set could not run (browser or transport trouble), for the report. Never filled for sealed sets. */
  readonly infra: string[] = [];

  constructor(
    private readonly stackDir: string,
    private readonly profile: string,
    private readonly env: Record<string, string>,
    private readonly logFile: string,
    /** The workspace's own stack: its compose file is merged over the base, and `${FACTORY_WORKSPACE_DIR}` names its folder. */
    private readonly workspace?: { dir: string; stackDir: string },
  ) {}

  /** `-f` arguments: the engine's base compose file, then the workspace's if it has one. */
  private files(): string[] {
    const files = ['-f', join(this.stackDir, 'compose.yaml')];
    if (this.workspace && existsSync(join(this.workspace.stackDir, 'compose.yaml'))) files.push('-f', join(this.workspace.stackDir, 'compose.yaml'));
    return files;
  }

  private compose(args: string[], extraEnv: Record<string, string> = {}, timeoutMs = 10 * 60_000): Promise<ExecResult> {
    return run('docker', ['compose', '-p', this.project, ...this.files(), '--profile', this.profile, ...args], {
      env: planeEnv({ ...this.env, ...(this.workspace ? { FACTORY_WORKSPACE_DIR: this.workspace.dir } : {}), ...extraEnv }),
      logFile: this.logFile,
      timeoutMs,
    });
  }

  /** Starts the profile and waits until every service is healthy and every one-shot has exited 0. */
  async up(timeoutSeconds: number): Promise<{ ok: boolean; detail: string; /** All of compose's output when it failed, for telling an infrastructure fault from a defect. */ raw?: string; timedOut?: boolean }> {
    const up = await this.compose(['up', '-d'], {}, timeoutSeconds * 1000);
    if (up.code !== 0) return { ok: false, detail: `compose up exited ${up.code}: ${up.stderr.trim().split('\n').slice(-3).join(' | ')}`, raw: `${up.stderr}\n${up.stdout}`.slice(-6000), timedOut: up.timedOut };
    const deadline = Date.now() + timeoutSeconds * 1000;
    let last = '';
    while (Date.now() < deadline) {
      const ids = (await this.compose(['ps', '-aq'])).stdout.split('\n').filter(Boolean);
      if (ids.length > 0) {
        const inspect = await run('docker', ['inspect', '--format', '{{.Name}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.State.ExitCode}}', ...ids]);
        const states = inspect.stdout.split('\n').filter(Boolean).map((line) => {
          const [name = '', status = '', health = '', exit = ''] = line.trim().split(' ');
          return { name, status, health, exit: Number(exit) };
        });
        last = states.map((s) => `${s.name}=${s.status}/${s.health}/${s.exit}`).join(' ');
        const broken = states.find((s) => (s.status === 'exited' && s.exit !== 0) || s.health === 'unhealthy' || s.status === 'dead');
        if (broken) return { ok: false, detail: `${broken.name} is ${broken.status} (health ${broken.health}, exit ${broken.exit})` };
        if (states.every((s) => (s.status === 'running' && (s.health === 'healthy' || s.health === 'none')) || (s.status === 'exited' && s.exit === 0))) {
          return { ok: true, detail: last };
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    return { ok: false, detail: `not healthy after ${timeoutSeconds}s: ${last}` };
  }

  /**
   * Runs every journey file in `casesDir` from inside the stack network. Null if the runner itself failed.
   * With `screenshotsDir`, a failed browser journey leaves a screenshot there. Never pass it for sealed cases.
   */
  async journeys(casesDir: string, screenshotsDir?: string): Promise<JourneyResult[] | null> {
    if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });
    const r = await run(
      'docker',
      ['compose', '-p', this.project, ...this.files(), '--profile', this.profile, '--profile', 'journey', 'run', '--rm', '-T', 'journey'],
      { env: planeEnv({ ...this.env, ...(this.workspace ? { FACTORY_WORKSPACE_DIR: this.workspace.dir } : {}), CASES_DIR: casesDir, JOURNEY_SCREENSHOTS: screenshotsDir ? '1' : '', JOURNEY_CAPTURES: screenshotsDir ? '1' : '', ...(screenshotsDir ? { CAPTURE_DIR: resolve(screenshotsDir) } : {}) }), timeoutMs: 8 * 60_000 },
    );
    const line = r.stdout.split('\n').find((l) => l.startsWith('{"journeyResults"'));
    if (!line) {
      appendFileSync(this.logFile, `\n[journey runner produced no result; exit ${r.code}]\n${r.stderr.slice(-2000)}\n`);
      return null;
    }
    const results = (JSON.parse(line) as { journeyResults: (JourneyResult & { screenshot?: string; errored?: boolean; steps?: { label: string; url: string; data: string }[]; video?: string; trace?: string })[] }).journeyResults;
    // A journey that could not run (unreadable file, browser would not start) is not a failed journey.
    // Treat the whole set as not run, so it can never count as "fails on base" or as a sealed result.
    const errored = results.filter((j) => j.errored);
    if (errored.length) {
      appendFileSync(this.logFile, `\n[${errored.length} journey(s) could not run]${screenshotsDir ? ` ${errored.flatMap((j) => j.failures).join('; ')}` : ''}\n`);
      if (screenshotsDir) this.infra.push(...errored.flatMap((j) => j.failures).slice(0, 2));
      return null;
    }
    // Failure text goes to the log only for runs that are not sealed (the plane passes a screenshots dir for those).
    if (screenshotsDir) {
      const failed = results.filter((j) => j.failures.length > 0);
      if (failed.length) appendFileSync(this.logFile, `\n[journey failures]\n${failed.map((j) => `${j.file}: ${j.failures.join('; ')}`).join('\n')}\n`);
    }
    return results.map(({ screenshot, errored: _errored, steps, video, trace, ...result }) => {
      const pictures: string[] = [];
      if (screenshotsDir) {
        const stem = result.file.replace(/\.json$/, '');
        mkdirSync(screenshotsDir, { recursive: true });
        (steps ?? []).forEach((st, i) => {
          const name = `${stem}-${String(i + 1).padStart(2, '0')}-${st.label.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()}.jpg`;
          writeFileSync(join(screenshotsDir, name), Buffer.from(st.data, 'base64'));
          pictures.push(name);
        });
        if (screenshot) {
          writeFileSync(join(screenshotsDir, `${stem}-failed-full-page.jpg`), Buffer.from(screenshot, 'base64'));
          pictures.push(`${stem}-failed-full-page.jpg`);
        }
      }
      if (screenshotsDir) pictures.push(...[video, trace].filter((f): f is string => !!f));
      return pictures.length ? { ...result, pictures } : result;
    });
  }

  /**
   * Starts a detached copy of the `journey` service (the stack network, the TARGET_* addresses, Playwright and Chromium) running
   * `script` instead of the journey runner, for the agent browser. The container is named, has no published port, and has no route
   * out: the stack network is internal and the service is on it alone. The environment goes in on the command line, so nothing is
   * put into the plane's own process environment. Returns once the script answers on `healthUrl` from inside the container.
   */
  async startSidecar(o: { name: string; script: string; env: Record<string, string>; healthUrl: string; timeoutSeconds: number }): Promise<{ ok: boolean; detail: string }> {
    const envArgs = Object.entries(o.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const started = await run(
      'docker',
      ['compose', '-p', this.project, ...this.files(), '--profile', this.profile, '--profile', 'journey', 'run', '-d', '--no-deps', '--name', o.name, '-v', `${o.script}:/runner/browse-server.mjs:ro`, ...envArgs, 'journey', 'node', '/runner/browse-server.mjs'],
      { env: planeEnv({ ...this.env, ...(this.workspace ? { FACTORY_WORKSPACE_DIR: this.workspace.dir } : {}) }), logFile: this.logFile, timeoutMs: 120_000 },
    );
    if (started.code !== 0) return { ok: false, detail: `could not start the browser sidecar: ${started.stderr.trim().split('\n').slice(-2).join(' | ')}` };
    const deadline = Date.now() + o.timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      const probe = await run('docker', ['exec', o.name, 'node', '-e', `fetch(${JSON.stringify(o.healthUrl)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`], { env: planeEnv() });
      if (probe.code === 0) return { ok: true, detail: 'ready' };
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { ok: false, detail: `the browser sidecar did not answer within ${o.timeoutSeconds}s` };
  }

  async logs(): Promise<void> {
    await this.compose(['logs', '--no-color', '--tail', '200']);
  }

  async down(): Promise<void> {
    await run('docker', ['compose', '-p', this.project, ...this.files(), '--profile', this.profile, '--profile', 'journey', 'down', '-v', '--remove-orphans'], {
      env: planeEnv({ ...this.env, ...(this.workspace ? { FACTORY_WORKSPACE_DIR: this.workspace.dir } : {}) }),
    });
  }
}

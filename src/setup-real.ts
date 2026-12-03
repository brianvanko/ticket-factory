import { loadContext } from './config.js';
import { defaultsFile } from './defaults.js';
import { doctorBasics, doctorDockerHelper, type DoctorLine } from './doctor.js';
import { initProject } from './init.js';
import { terminalPrompter } from './prompter.js';
import { chooseWorkspace, gitRootOf, projectFor } from './projects.js';
import { configuredSources, defaultKeychain } from './secrets.js';
import type { SetupDeps, ToolResult } from './setup.js';
import { fixFor } from './tool-fixes.js';
import { run } from './util/exec.js';

export { fixFor };

/** Looks for each tool the factory needs and says how to fix a miss. Nothing here changes the machine. */
export async function probeTools(): Promise<ToolResult[]> {
  const out: ToolResult[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  out.push({ name: 'Node', ok: major >= 22, detail: `version ${process.versions.node}`, fix: fixFor('Node', process.platform) });
  const tool = async (name: string, cmd: string, args: string[], fix: string): Promise<boolean> => {
    const r = await run(cmd, args, { timeoutMs: 20_000 }).catch(() => ({ code: 1, stdout: '', stderr: 'not found' }));
    const first = (r.stdout || r.stderr).trim().split('\n')[0] ?? '';
    out.push({ name, ok: r.code === 0, detail: r.code === 0 ? first : 'not found', fix });
    return r.code === 0;
  };
  await tool('pnpm', 'pnpm', ['--version'], 'Run `corepack enable`, or see https://pnpm.io/installation.');
  await tool('git', 'git', ['--version'], fixFor('git', process.platform));
  const docker = await tool('Docker', 'docker', ['info', '--format', '{{.ServerVersion}}'], fixFor('Docker', process.platform));
  if (docker) {
    await tool('Docker Compose', 'docker', ['compose', 'version', '--short'], fixFor('Docker Compose', process.platform));
    const helper = await doctorDockerHelper();
    out.push({ name: helper.check, ok: helper.ok, detail: helper.detail, fix: 'Use a Docker config without a credential helper, as `factory doctor` describes.' });
  }
  return out;
}

/** The real machine behind `factory setup`. */
export function realSetupDeps(opts: { interactive: boolean; say: (s: string) => void; root: string }): SetupDeps {
  const cwd = process.cwd();
  return {
    say: opts.say,
    env: process.env,
    platform: process.platform,
    place: { root: opts.root, defaultsFile: defaultsFile() },
    keychain: defaultKeychain(),
    sources: configuredSources(),
    prompter: terminalPrompter(),
    interactive: opts.interactive,
    tools: probeTools,
    cwd,
    gitRoot: gitRootOf,
    isRegistered: (dir) => projectFor(dir) !== null,
    runInit: async () => (await initProject({ cwd, check: true }, opts.say)).code,
    // The environment lines need a project workspace. Without one the tool checks above already cover the machine.
    finalDoctor: async (): Promise<DoctorLine[]> => {
      try {
        const picked = chooseWorkspace({ env: process.env.FACTORY_WORKSPACE, cwd });
        if (picked.source === 'none') return [];
        return await doctorBasics(loadContext({ workspace: picked.workspace }));
      } catch (e) {
        return [{ check: 'workspace', ok: false, detail: (e as Error).message }];
      }
    },
  };
}

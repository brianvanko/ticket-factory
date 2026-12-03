import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerRunner } from '../src/agents/docker-runner.js';
import { HandoffRunner } from '../src/agents/handoff-runner.js';
import { applyBrowserBrief } from '../src/agents/browser-brief.js';
import type { CodeInput, DiscoverInput, ExploreInput, PlanInput, ReviewInput } from '../src/agents/runner.js';
import { FACTORY_ROOT } from '../src/config.js';
import { gitEnv } from '../src/util/git.js';
import { captureCommands } from '../src/sandbox/capture.js';
import type { SandboxRequest, SandboxResult } from '../src/sandbox/launcher.js';
import { PLAN, makeRepo, makeWorld, patchFor, sh, writeFiles } from './helpers.js';

/**
 * Characterization of what the two agent runners hand to an agent and what they read back. These pin today's behaviour so the
 * brief and the capture can be moved into one module without changing either. They use no Docker and no model: the Docker runner
 * runs against a fake sandbox that records the brief it was given and runs the capture commands on the host; the handoff runner
 * is answered by a pre-made DONE file.
 */

const BRIEFS = join(FACTORY_ROOT, 'src', 'agents', 'briefs');
const text = (name: string): string => readFileSync(join(BRIEFS, `${name}.md`), 'utf8');
// A label that names a playbook that does not exist makes the investigator's text a fixed sentence, so these tests do not depend on the engine's playbooks.
const ticket = (extra: Record<string, unknown> = {}): never => ({ id: 'T-1', title: 'Order total is wrong', description: 'The order page shows $1.30.', kind: 'bug', labels: ['playbook:none-such'], attachments: [], ...extra }) as never;

interface Launch {
  req: SandboxRequest;
  brief: string;
}

/** A sandbox that never starts a container. `edit` plays the agent: it changes the workspace before the run "ends". */
function fakeSandbox(opts: { edit?: (workspace: string) => void; post?: (command: string, workspace: string) => { code: number; stdout: string } } = {}) {
  const launches: Launch[] = [];
  const posted: string[] = [];
  return {
    launches,
    posted,
    ensureInfra: async (): Promise<void> => undefined,
    launch: async (req: SandboxRequest): Promise<SandboxResult> => {
      launches.push({ req, brief: readFileSync(join(req.workspace, 'out', 'brief.md'), 'utf8') });
      opts.edit?.(req.workspace);
      return {
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        read: async (p: string) => (existsSync(join(req.workspace, p)) ? readFileSync(join(req.workspace, p), 'utf8') : null),
        post: async (command: string) => {
          posted.push(command);
          if (opts.post) return opts.post(command, req.workspace);
          return hostRun(command, req.workspace);
        },
        dispose: async () => undefined,
      };
    },
  };
}

/** Runs a sandbox command on the host, with the sandbox's /workspace pointed at the real folder. */
function hostRun(command: string, workspace: string): { code: number; stdout: string } {
  try {
    const stdout = execFileSync('sh', ['-c', command.replaceAll('/workspace', workspace).replaceAll('/tmp/factory-index', join(workspace, 'docker-index'))], { env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 50_000_000 });
    return { code: 0, stdout };
  } catch (err) {
    return { code: (err as { status?: number }).status ?? 1, stdout: '' };
  }
}

const savedKey = process.env.ANTHROPIC_API_KEY;
beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

function docker(ctx: ReturnType<typeof makeWorld>['ctx'], sandbox: ReturnType<typeof fakeSandbox>): DockerRunner {
  const r = new DockerRunner(ctx);
  (r as unknown as { sandbox: unknown }).sandbox = sandbox;
  return r;
}

/** Answers a handoff exchange: makes the numbered folder the runner will use, with its output files and DONE already in it. */
function handoffDir(): { dir: string; answer: (folder: string, files?: Record<string, string>) => void; brief: () => string; folder: () => string } {
  const dir = mkdtempSync(join(tmpdir(), 'factory-pin-handoff-'));
  return {
    dir,
    // The runner numbers a new folder by counting the numbered ones, so the folder for its first exchange is "02-...".
    answer: (folder, files = {}) => {
      mkdirSync(join(dir, folder, 'out'), { recursive: true });
      for (const [p, c] of Object.entries(files)) writeFileSync(join(dir, folder, p), c);
      writeFileSync(join(dir, folder, 'DONE'), '');
    },
    folder: () => readdirSync(dir).find((d) => /^\d+-/.test(d))!,
    brief: () => readFileSync(join(dir, readdirSync(dir).find((d) => /^\d+-/.test(d))!, 'out', 'brief.md'), 'utf8'),
  };
}

const SEP = '\n\n---\n\n';
/** The part of a brief that comes before the ticket's own text. */
function staticPart(role: string, extra = ''): string {
  const body = text(role);
  return [text('common'), role === 'investigator' || role === 'coder' ? applyBrowserBrief(body, role, { kind: 'off' }) : body, ...(extra ? [extra] : [])].join('\n\n');
}
/** The brief's ticket-specific text, after the separator, with the handoff runner's folder name put back to the sandbox's path. */
function dynamicPart(brief: string, role: string, folder?: string, extra = ''): string {
  const normal = folder ? brief.replaceAll(folder, '/workspace') : brief;
  const prefix = staticPart(role, extra) + SEP;
  expect(normal.startsWith(prefix), `${role}: the brief starts with common.md, the role's brief and the separator`).toBe(true);
  return normal.slice(prefix.length);
}

const PROVIDERS_LINE = '\n\nProviders are shown as they will be after their own fix.';

describe('what each runner tells an agent (the brief)', () => {
  it('builds the same investigator text in both runners', async () => {
    const w = makeWorld();
    const input: PlanInput = { ticket: ticket(), repos: [{ name: 'api', source: w.repos.api, sha: sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim() }], model: 'm', previousError: 'the plan had no repos', dataBrief: '## Data you may ask for\n\n(a data brief)', dataAnswer: '## What the engine fetched\n\n(an answer)' };
    const sb = fakeSandbox({ edit: (ws) => writeFileSync(join(ws, 'out', 'plan.json'), '{"ok":true}') });
    const out = await docker(w.ctx, sb).plan(input);
    expect(out.plan).toEqual({ ok: true });
    const fromDocker = dynamicPart(sb.launches[0]!.brief, 'investigator');

    const h = handoffDir();
    h.answer('02-investigator', { 'out/plan.json': '{"ok":true}' });
    const hp = await new HandoffRunner(w.ctx, h.dir).plan(input);
    expect(hp.plan).toEqual({ ok: true });
    const fromHandoff = dynamicPart(h.brief(), 'investigator', join(h.dir, h.folder()));

    expect(fromHandoff).toBe(fromDocker);
    expect(fromDocker).toMatchSnapshot();
  });

  it('builds the same coder text in both runners, with every section in play, including the providers sentence', async () => {
    const w = makeWorld();
    const base = sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
    const webBase = sh(w.repos.web, 'git', ['rev-parse', 'HEAD']).trim();
    const prior = patchFor(w.repos.api, (d) => writeFiles(d, { 'src/order.ts': 'export const prior = 1;\n' }));
    const images = join(w.dir, 'ref.png');
    writeFileSync(images, 'png');
    const input: CodeInput = {
      ticket: ticket(),
      plan: { ...PLAN, requirements: [{ id: 'R-1', text: 'The order page shows $129.99.', source: 'shows $1.30' }] } as never,
      task: { name: 'api', task: 'Return totalCents', criteria: ['the API returns cents', 'a test covers it'] } as never,
      target: { name: 'api', source: w.repos.api, sha: base },
      context: [{ name: 'web', source: w.repos.web, sha: webBase }],
      round: 2,
      feedback: 'the test did not fail before the change',
      priorPatch: prior,
      feedbackImages: [{ name: 'ref.png', file: images }],
      dataBrief: '## Data you may ask for\n\n(a data brief)',
      dataAnswer: '## What the engine fetched\n\n(an answer)',
      model: 'm',
    };
    const sb = fakeSandbox({ edit: (ws) => writeFileSync(join(ws, 'out', 'evidence.json'), JSON.stringify({ doneMeans: 'x', proofs: [] })) });
    await docker(w.ctx, sb).code(input);
    const fromDocker = dynamicPart(sb.launches[0]!.brief, 'coder');

    const h = handoffDir();
    h.answer('02-coder-api', { 'out/evidence.json': JSON.stringify({ doneMeans: 'x', proofs: [] }) });
    await new HandoffRunner(w.ctx, h.dir).code(input);
    const fromHandoff = dynamicPart(h.brief(), 'coder', join(h.dir, h.folder()));

    // Both runners tell the coder that providers are shown as they will be after their own fix (only the sandbox runner used to).
    expect(fromDocker).toContain(PROVIDERS_LINE);
    expect(fromHandoff).toBe(fromDocker);
    expect(fromDocker).toMatchSnapshot();
    // The previous attempt is re-applied in the sandbox's copy and the brief says so.
    expect(fromDocker).toContain('Your previous attempt is already applied to the working tree.');
  });

  it('says providers are shown as they will be after their own fix only when the coder has other repositories, in both runners', async () => {
    const w = makeWorld();
    const base = sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
    const webBase = sh(w.repos.web, 'git', ['rev-parse', 'HEAD']).trim();
    const withContext = (context: CodeInput['context']): CodeInput => ({ ticket: ticket(), plan: PLAN as never, task: { name: 'api', task: 't', criteria: [] } as never, target: { name: 'api', source: w.repos.api, sha: base }, context, round: 0, model: 'm' });
    for (const [context, expected] of [[[{ name: 'web', source: w.repos.web, sha: webBase }], true], [[], false]] as const) {
      const sb = fakeSandbox();
      await docker(w.ctx, sb).code(withContext([...context]));
      const h = handoffDir();
      h.answer('02-coder-api');
      await new HandoffRunner(w.ctx, h.dir).code(withContext([...context]));
      expect(sb.launches[0]!.brief.includes('Providers are shown as they will be after their own fix.')).toBe(expected);
      expect(h.brief().includes('Providers are shown as they will be after their own fix.')).toBe(expected);
    }
  });

  it('builds the same reviewer, explorer and discoverer text in both runners', async () => {
    const w = makeWorld();
    const sha = sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
    const repo = { name: 'api', source: w.repos.api, sha };
    const review: ReviewInput = { ticket: ticket(), plan: { ...PLAN, doneMeans: 'The order page shows $129.99.', requirements: [{ id: 'R-1', text: 'Shows $129.99', source: '' }] } as never, diffs: [{ repo: 'api', diff: 'diff --git a/x b/x\n' }], repos: [repo], evidence: { gate: 'pass' } as never, model: 'm' };
    const explore: ExploreInput = { tickets: [ticket(), ticket({ id: 'T-2', title: 'Another', description: 'x'.repeat(5000) })], repos: [repo], model: 'm' };
    const discover: DiscoverInput = { repo, model: 'm', known: 'service api; commands: install true' };

    const cases = [
      { role: 'reviewer', folder: '02-reviewer', file: 'out/review.json', run: (r: DockerRunner | HandoffRunner) => r.review(review) },
      { role: 'explorer', folder: '02-explorer', file: 'out/explore.json', run: (r: DockerRunner | HandoffRunner) => r.explore(explore) },
      { role: 'discoverer', folder: '02-discoverer-api', file: 'out/proposal.json', run: (r: DockerRunner | HandoffRunner) => r.discover(discover) },
    ] as const;
    for (const c of cases) {
      const sb = fakeSandbox({ edit: (ws) => writeFileSync(join(ws, c.file), '{"seen":true}') });
      await c.run(docker(w.ctx, sb));
      const fromDocker = dynamicPart(sb.launches[0]!.brief, c.role);
      const h = handoffDir();
      h.answer(c.folder, { [c.file]: '{"seen":true}' });
      await c.run(new HandoffRunner(w.ctx, h.dir));
      const fromHandoff = dynamicPart(h.brief(), c.role, join(h.dir, h.folder()));
      expect(fromHandoff, c.role).toBe(fromDocker);
      expect(fromDocker, c.role).toMatchSnapshot();
    }
  });

  it('writes the role\'s own brief after common.md in both runners, and the handoff runner points /workspace at its own folder', async () => {
    const w = makeWorld();
    const repo = { name: 'api', source: w.repos.api, sha: sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim() };
    const sb = fakeSandbox();
    await docker(w.ctx, sb).discover({ repo, model: 'm', known: 'k' });
    expect(sb.launches[0]!.brief.startsWith(text('common'))).toBe(true);
    expect(sb.launches[0]!.brief).toContain('/workspace/repos/api');
    const h = handoffDir();
    h.answer('02-discoverer-api');
    await new HandoffRunner(w.ctx, h.dir).discover({ repo, model: 'm', known: 'k' });
    const folder = join(h.dir, h.folder());
    expect(h.brief()).toContain(`${folder}/repos/api`);
    expect(h.brief()).not.toContain('/workspace/');
    // A handoff request names the folder, the brief and the file that ends the wait.
    const request = JSON.parse(readFileSync(join(folder, 'request.json'), 'utf8')) as Record<string, string>;
    expect(request).toEqual({ role: 'discoverer', workspace: folder, brief: join(folder, 'out', 'brief.md'), createWhenDone: join(folder, 'DONE') });
  });

  it('gives skills only to the investigator and the coder, and the handoff runner none', async () => {
    const w = makeWorld();
    w.ctx.config.agent.skills.enabled = true;
    const repo = { name: 'api', source: w.repos.api, sha: sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim() };
    const sb = fakeSandbox({ edit: (ws) => writeFileSync(join(ws, 'out', 'review.json'), '{}') });
    const d = docker(w.ctx, sb);
    await d.review({ ticket: ticket(), plan: PLAN as never, diffs: [], repos: [repo], evidence: {} as never, model: 'm' });
    await d.plan({ ticket: ticket(), repos: [repo], model: 'm' });
    const [reviewLaunch, planLaunch] = sb.launches;
    // The reviewer never has a skills mount or a skills line; the investigator has both when the owner turned them on.
    expect(reviewLaunch!.req.readOnlyMounts ?? []).toEqual([]);
    expect(reviewLaunch!.brief).not.toMatch(/\.claude\/skills/);
    expect(planLaunch!.req.readOnlyMounts?.map((m) => m.container)).toEqual(['/workspace/.claude/skills']);
    expect(planLaunch!.brief).toMatch(/\.claude\/skills/);
    // The line sits in the stable top of the brief, before the separator.
    expect(planLaunch!.brief.indexOf('.claude/skills')).toBeLessThan(planLaunch!.brief.indexOf(SEP));
    const h = handoffDir();
    h.answer('02-investigator');
    await new HandoffRunner(w.ctx, h.dir).plan({ ticket: ticket(), repos: [repo], model: 'm' });
    expect(h.brief()).not.toMatch(/\.claude\/skills/);
  });
});

describe('how each runner turns the agent\'s workspace into output', () => {
  const edits = (repoDir: string): void => {
    writeFiles(repoDir, {
      'README.md': '# one\n\nmore\n',
      'src/new.ts': 'export const n = 1;\n',
      'docs/primitives/a.md': '# a\n',
      'docs/scratch.md': 'not for the PR\n',
      '.env': 'SECRET=1\n',
      '.venv/x.py': 'x\n',
    });
  };
  const worldWithIgnores = () => {
    const w = makeWorld();
    const repo = join(w.dir, 'repos', 'ignores');
    const base = makeRepo(repo, { 'README.md': '# one\n', 'gone.txt': 'bye\n', '.gitignore': 'docs/\n.env\n.venv/\n' });
    w.ctx.config.patch.includeIgnored = ['docs/primitives/**'];
    return { w, repo, base };
  };
  const codeInput = (repo: string, base: string): CodeInput => ({
    ticket: ticket(),
    plan: PLAN as never,
    task: { name: 'ignores', task: 'edit', criteria: [] } as never,
    target: { name: 'ignores', source: repo, sha: base },
    context: [],
    round: 0,
    model: 'm',
  });

  it('runs exactly the two capture commands in the sandbox, in order, and adds only the allowed ignored files', async () => {
    const { w, repo, base } = worldWithIgnores();
    const sb = fakeSandbox({
      edit: (ws) => {
        edits(join(ws, 'repos', 'ignores'));
        writeFileSync(join(ws, 'out', 'evidence.json'), JSON.stringify({ doneMeans: 'it is done' }));
      },
    });
    const out = await docker(w.ctx, sb).code(codeInput(repo, base));
    const cmds = captureCommands('/workspace/repos/ignores', base);
    expect(sb.posted).toHaveLength(2);
    expect(sb.posted[0]).toBe(cmds.list);
    expect(sb.posted[1]).toBe(cmds.patch(['docs/primitives/a.md']));
    expect(out.patch).toContain('src/new.ts');
    expect(out.patch).toContain('docs/primitives/a.md');
    expect(out.patch).not.toContain('docs/scratch.md');
    expect(out.patch).not.toContain('SECRET');
    expect(out.skippedIgnored?.sort()).toEqual(['.env', '.venv/x.py', 'docs/scratch.md']);
    expect(out.claims).toEqual(expect.objectContaining({ doneMeans: 'it is done' }));
  });

  it('gives the same patch and the same skipped list from both runners for the same edits', async () => {
    const { w, repo, base } = worldWithIgnores();
    const sb = fakeSandbox({ edit: (ws) => { edits(join(ws, 'repos', 'ignores')); rmFile(join(ws, 'repos', 'ignores', 'gone.txt')); } });
    const fromDocker = await docker(w.ctx, sb).code(codeInput(repo, base));

    const h = handoffDir();
    const worker = setInterval(() => {
      const ws = readdirSync(h.dir).find((d) => /^\d+-coder/.test(d));
      if (!ws) return;
      const work = join(h.dir, ws, 'repos', 'ignores');
      if (!existsSync(join(work, 'README.md')) || existsSync(join(h.dir, ws, 'DONE'))) return;
      edits(work);
      rmFile(join(work, 'gone.txt'));
      writeFileSync(join(h.dir, ws, 'DONE'), '');
    }, 100);
    let fromHandoff;
    try {
      fromHandoff = await new HandoffRunner(w.ctx, h.dir).code(codeInput(repo, base));
    } finally {
      clearInterval(worker);
    }
    expect(fromHandoff.patch).toBe(fromDocker.patch);
    expect(fromHandoff.skippedIgnored).toEqual(fromDocker.skippedIgnored);
    expect(fromDocker.patch).toMatch(/^deleted file mode/m); // gone.txt was really deleted by the agent, and nothing else is read as deleted
    expect(fromDocker.patch.match(/^deleted file mode/gm)).toHaveLength(1);
  }, 40_000);

  it('does not stop at a failed listing in the sandbox, and gives an empty patch when the patch command fails', async () => {
    const { w, repo, base } = worldWithIgnores();
    const listFails = fakeSandbox({
      edit: (ws) => edits(join(ws, 'repos', 'ignores')),
      post: (command, ws) => (command.includes('ls-files') ? { code: 1, stdout: '' } : hostRun(command, ws)),
    });
    const a = await docker(w.ctx, listFails).code(codeInput(repo, base));
    // The listing failed, so nothing ignored was added or reported; the patch command still ran, with nothing to force-add.
    expect(listFails.posted).toHaveLength(2);
    expect(listFails.posted[1]).toBe(captureCommands('/workspace/repos/ignores', base).patch([]));
    expect(a.skippedIgnored).toEqual([]);
    expect(a.patch).toContain('src/new.ts');
    expect(a.patch).not.toContain('docs/primitives/a.md');

    const patchFails = fakeSandbox({
      edit: (ws) => edits(join(ws, 'repos', 'ignores')),
      post: (command, ws) => (command.includes('diff --cached') ? { code: 1, stdout: 'partial' } : hostRun(command, ws)),
    });
    const b = await docker(w.ctx, patchFails).code(codeInput(repo, base));
    expect(b.patch).toBe('');
    // What the listing found is still reported, so an empty patch can say why.
    expect(b.skippedIgnored?.sort()).toEqual(['.env', '.venv/x.py', 'docs/scratch.md']);
  });

  it('reads each role\'s output file, and null for a file that is missing or is not JSON, in both runners', async () => {
    const w = makeWorld();
    const repo = { name: 'api', source: w.repos.api, sha: sh(w.repos.api, 'git', ['rev-parse', 'HEAD']).trim() };
    const run = async (r: DockerRunner | HandoffRunner) => ({
      plan: (await r.plan({ ticket: ticket(), repos: [repo], model: 'm' })).plan,
      review: (await r.review({ ticket: ticket(), plan: PLAN as never, diffs: [], repos: [repo], evidence: {} as never, model: 'm' })).review,
      explore: (await r.explore({ tickets: [ticket()], repos: [repo], model: 'm' })).exploration,
      discover: (await r.discover({ repo, model: 'm', known: 'k' })).proposal,
    });
    // plan.json is valid, review.json is not JSON, explore.json is missing, proposal.json is valid.
    const files: Record<string, string> = { 'out/plan.json': '{"a":1}', 'out/review.json': '{nope', 'out/proposal.json': '[1,2]' };
    const expected = { plan: { a: 1 }, review: null, explore: null, discover: [1, 2] };
    const dockerSb = fakeSandbox({ edit: (ws) => { for (const [p, c] of Object.entries(files)) writeFileSync(join(ws, p), c); } });
    expect(await run(docker(w.ctx, dockerSb))).toEqual(expected);

    // The handoff runner numbers each folder by those already there, so each answer is made just before its call.
    const h = handoffDir();
    const runner = new HandoffRunner(w.ctx, h.dir);
    const results: Record<string, unknown> = {};
    h.answer('02-investigator', { 'out/plan.json': files['out/plan.json']! });
    results.plan = (await runner.plan({ ticket: ticket(), repos: [repo], model: 'm' })).plan;
    h.answer('03-reviewer', { 'out/review.json': files['out/review.json']! });
    results.review = (await runner.review({ ticket: ticket(), plan: PLAN as never, diffs: [], repos: [repo], evidence: {} as never, model: 'm' })).review;
    h.answer('04-explorer');
    results.explore = (await runner.explore({ tickets: [ticket()], repos: [repo], model: 'm' })).exploration;
    h.answer('05-discoverer-api', { 'out/proposal.json': files['out/proposal.json']! });
    results.discover = (await runner.discover({ repo, model: 'm', known: 'k' })).proposal;
    expect(results).toEqual(expected);
  }, 30_000);

  it('reads the coder\'s note as null when it is not a valid note, in both runners', async () => {
    const { w, repo, base } = worldWithIgnores();
    const sb = fakeSandbox({ edit: (ws) => writeFileSync(join(ws, 'out', 'evidence.json'), '{"criteria": "not a list"}') });
    expect((await docker(w.ctx, sb).code(codeInput(repo, base))).claims).toBeNull();
    const h = handoffDir();
    h.answer('02-coder-ignores', { 'out/evidence.json': '{"criteria": "not a list"}' });
    expect((await new HandoffRunner(w.ctx, h.dir).code(codeInput(repo, base))).claims).toBeNull();
  });
});

function rmFile(p: string): void {
  execFileSync('rm', ['-f', p]);
}

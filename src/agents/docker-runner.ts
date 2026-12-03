import { bedrockModelPins, bedrockProblems, modelArgFor, providerOf } from '../sandbox/provider.js';
import { Memory } from '../memory/store.js';
import { captureCommands } from '../sandbox/capture.js';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimateCostUsd, type Receipt, type Usage } from '../budget/limits.js';
import type { Context } from '../config.js';
import { Sandbox, type SandboxResult } from '../sandbox/launcher.js';
import type { BrowserState } from './browser-brief.js';
import { installBrowseCli, keepBrowseFiles, openAgentBrowser, type BrowserHandle } from './browser.js';
import type { AgentRunner, CodeInput, CodeOutput, DiscoverInput, DraftSealedInput, ExploreInput, PlanInput, RepoAt, ReviewInput } from './runner.js';
import { brief, collect, prepare, skillsFor, type PatchSource, type Role } from './session.js';

interface StreamResult {
  costUsd: number | null;
  turns: number;
  durationMs: number;
  isError: boolean;
  /** Why the run ended in error, if it did. */
  error: string | null;
  usage: { input: number; output: number; cacheRead: number; cacheCreation: number };
}

/** Pulls the final `result` message and token usage out of Claude Code's stream-json output. */
export function parseStream(lines: string[]): StreamResult {
  const out: StreamResult = { costUsd: null, turns: 0, durationMs: 0, isError: true, error: null, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };
  const seen = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  const add = (target: typeof seen, u: Record<string, unknown> | undefined): void => {
    if (!u) return;
    target.input += Number(u.input_tokens ?? 0);
    target.output += Number(u.output_tokens ?? 0);
    target.cacheRead += Number(u.cache_read_input_tokens ?? 0);
    target.cacheCreation += Number(u.cache_creation_input_tokens ?? 0);
  };
  for (const line of lines) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (msg.type === 'assistant') add(seen, (msg.message as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined);
    if (msg.type === 'result') {
      out.costUsd = typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : null;
      out.turns = Number(msg.num_turns ?? 0);
      out.durationMs = Number(msg.duration_ms ?? 0);
      out.isError = Boolean(msg.is_error);
      if (out.isError) out.error = [msg.terminal_reason, typeof msg.result === 'string' ? msg.result.slice(0, 200) : ''].filter(Boolean).join(': ');
      const total = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
      add(total, msg.usage as Record<string, unknown> | undefined);
      out.usage = total;
    }
  }
  // No result message (crash or timeout): fall back to what the stream showed.
  if (out.costUsd === null) {
    out.usage = seen;
    out.error = 'the run ended without a result message';
  }
  return out;
}

/**
 * Token usage seen so far in a stream, for a running cost estimate. Claude Code
 * emits one `assistant` event per content block, each repeating the usage of
 * its API response, so usage is kept per message id and the latest wins.
 */
export class LiveUsage {
  private readonly byMessage = new Map<string, Usage>();

  add(line: string): void {
    if (!line.includes('"usage"')) return;
    let msg: { type?: string; message?: { id?: string; usage?: Record<string, unknown> } };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      return;
    }
    const u = msg.message?.usage;
    if (msg.type !== 'assistant' || !u) return;
    this.byMessage.set(msg.message?.id ?? String(this.byMessage.size), {
      input: Number(u.input_tokens ?? 0),
      output: Number(u.output_tokens ?? 0),
      cacheRead: Number(u.cache_read_input_tokens ?? 0),
      cacheCreation: Number(u.cache_creation_input_tokens ?? 0),
    });
  }

  total(): Usage {
    const t: Usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
    for (const u of this.byMessage.values()) {
      t.input += u.input;
      t.output += u.output;
      t.cacheRead += u.cacheRead;
      t.cacheCreation += u.cacheCreation;
    }
    return t;
  }
}

/**
 * Runs each agent as `claude -p` in a sandbox container. The brief's stable
 * part comes first so prompt caching can work across runs; the receipt shows
 * whether it did.
 */
export class DockerRunner implements AgentRunner {
  private readonly sandbox: Sandbox;
  private ready: Promise<void> | null = null;

  constructor(private readonly ctx: Context) {
    this.sandbox = new Sandbox(ctx);
  }

  private async session<T>(
    role: Receipt['role'],
    model: string,
    ticket: string,
    repo: string | undefined,
    registry: boolean,
    maxCostUsd: number | undefined,
    prepare: (workspace: string) => Promise<string>,
    collect: (result: SandboxResult) => Promise<T>,
    /** Set for the roles that may look at the running app: every repo that has a stack, at its base commit. */
    look?: { role: 'investigator' | 'coder' | 'sealed-drafter'; repos: RepoAt[] },
  ): Promise<{ value: T; receipt: Receipt; browser: BrowserState['kind'] }> {
    if (providerOf(this.ctx.config) === 'bedrock') {
      const problems = bedrockProblems(this.ctx.config);
      if (problems.length > 0) throw new Error(`models.provider is bedrock but it is not ready: ${problems.join('; ')}`);
    } else if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set; the docker runner needs it for the model proxy');
    this.ready ??= this.sandbox.ensureInfra();
    await this.ready;

    const runId = randomUUID();
    const dir = join(this.ctx.paths.state, 'runs', ticket, 'agents', `${role}${repo ? `-${repo}` : ''}-${runId.slice(0, 8)}`);
    const workspace = join(dir, 'workspace');
    mkdirSync(join(workspace, 'out'), { recursive: true });
    mkdirSync(join(workspace, 'repos'), { recursive: true });
    // A browser on a throwaway copy of the base app, when the owner switched it on. Whatever starts is removed in the finally below,
    // whatever happens to the run. A browser that cannot start never fails the ticket: the agent is told, and works without it.
    let browse: BrowserHandle | null = null;
    let browserState: BrowserState = { kind: 'off' };
    if (look && this.ctx.config.agent.browser.enabled) {
      const opened = await openAgentBrowser(this.ctx, { ticket, repos: look.repos, logDir: dir });
      if (opened.ok) {
        browse = opened.handle;
        browserState = { kind: 'ready' };
      } else {
        browserState = { kind: 'unavailable', reason: opened.reason };
      }
    }
    try {
      const dynamic = await prepare(workspace);
      if (browse) installBrowseCli(workspace, this.ctx.paths.root);
      // Agent Skills, only for the investigator and the coder and only when the owner switched them on. A copy with the name and the
      // description kept, mounted read-only where Claude Code looks for project skills. The reviewer never gets any.
      const skills = skillsFor(this.ctx, role, dir);
      writeFileSync(join(workspace, 'out', 'brief.md'), brief(role as Role, dynamic, { browser: browserState, skillsLine: skills?.line ?? '' }));

      const logFile = join(dir, 'stream.jsonl');
      const lines: string[] = [];
      let buffer = '';
      // Stop the container once the run's estimated cost passes what the budget allows it.
      const live = new LiveUsage();
      const overBudget = new AbortController();
      let estimateUsd = 0;
      const command = [
        'claude -p --output-format stream-json --verbose --dangerously-skip-permissions',
        // Web tools run on the model provider's side, so the network limits do not cover them.
        '--disallowedTools WebSearch WebFetch',
        `--model ${modelArgFor(this.ctx.config, model)}`,
        `--max-turns ${this.ctx.config.agent.maxTurns}`,
        '< /workspace/out/brief.md',
      ].join(' ');
      const result = await this.sandbox.launch({
        workspace,
        command,
        registry,
        ticket,
        logFile,
        signal: overBudget.signal,
        ...(browse ? { networks: browse.networks } : {}),
        // Under Bedrock the three model aliases are pinned to this role's model (see bedrockAgentEnv); nothing is added for Anthropic.
        ...(browse || providerOf(this.ctx.config) === 'bedrock' ? { env: { ...(browse?.env ?? {}), ...bedrockModelPins(this.ctx.config, model) } } : {}),
        ...(skills && skills.mounts.length > 0 ? { readOnlyMounts: skills.mounts } : {}),
        onStdout: (chunk) => {
          appendFileSync(logFile, chunk);
          buffer += chunk;
          const parts = buffer.split('\n');
          buffer = parts.pop() ?? '';
          const whole = parts.filter(Boolean);
          lines.push(...whole);
          for (const line of whole) live.add(line);
          estimateUsd = estimateCostUsd(live.total(), model, this.ctx.config.pricing);
          if (maxCostUsd !== undefined && estimateUsd > maxCostUsd && !overBudget.signal.aborted) overBudget.abort();
        },
      });
      try {
        if (buffer) lines.push(buffer);
        const s = parseStream(lines);
        const inputAll = s.usage.input + s.usage.cacheRead + s.usage.cacheCreation;
        const receipt: Receipt = {
          runId,
          role,
          repo,
          model,
          ok: result.exitCode === 0 && !s.isError && !result.timedOut && !overBudget.signal.aborted,
          durationMs: result.durationMs,
          turns: s.turns,
          inputTokens: s.usage.input,
          outputTokens: s.usage.output,
          cacheReadTokens: s.usage.cacheRead,
          cacheCreationTokens: s.usage.cacheCreation,
          cacheReadShare: inputAll > 0 ? s.usage.cacheRead / inputAll : 0,
          // A killed run reports no cost of its own. A budget stop is charged its estimate; any other silent death the flat fee.
          costUsd: s.costUsd ?? (overBudget.signal.aborted ? estimateUsd : this.ctx.config.budgets.unknownRunCostUsd),
          error: overBudget.signal.aborted
            ? `stopped mid-run: estimated cost $${estimateUsd.toFixed(2)} passed the $${(maxCostUsd ?? 0).toFixed(2)} left in the budget`
            : result.timedOut
              ? `timed out after ${this.ctx.config.agent.timeoutMinutes} minutes`
              : (s.error ?? undefined),
        };
        const value = await collect(result);
        if (role === 'sealed-drafter') {
          // What this agent writes may become a sealed case. Nothing of its run is kept where memory, the trace commands or a later
          // agent could read it: no trajectory, no screenshots and no stream log. The receipt is all that is left.
          rmSync(logFile, { force: true });
        } else {
          new Memory(this.ctx.paths.state, this.ctx.paths.workspace).saveTrajectory(ticket, role, repo ?? '', workspace);
          // The agent's screenshots stay with the run's agent files for the owner to read. Nothing in a PR or in the evidence reads them.
          keepBrowseFiles(workspace, dir);
        }
        return { value, receipt, browser: browserState.kind };
      } finally {
        await result.dispose();
        rmSync(workspace, { recursive: true, force: true });
      }
    } finally {
      if (browse) await browse.close();
    }
  }

  async plan(input: PlanInput): Promise<{ plan: unknown; receipt: Receipt }> {
    const { value, receipt } = await this.session(
      'investigator',
      input.model,
      input.ticket.id,
      undefined,
      false,
      input.maxCostUsd,
      (ws) => prepare.plan(this.ctx, input, ws),
      (result) => collect.plan((p) => result.read(p)),
      { role: 'investigator', repos: input.repos },
    );
    return { plan: value, receipt };
  }

  async code(input: CodeInput): Promise<CodeOutput> {
    const name = input.target.name;
    const { value, receipt } = await this.session(
      'coder',
      input.model,
      input.ticket.id,
      name,
      true,
      input.maxCostUsd,
      (ws) => prepare.code(this.ctx, input, ws),
      // The diff is computed in a container with no network, against the base commit, whatever the agent did to HEAD.
      (result) => collect.code((p) => result.read(p), containerPatchSource(result, `/workspace/repos/${name}`, input.target.sha), this.ctx.config.patch.includeIgnored),
      // The coder sees the BASE app: its own edits are not served. The stack needs every repo that has one, so the orchestrator hands over all of them.
      { role: 'coder', repos: input.baseRepos ?? [input.target, ...input.context] },
    );
    return { ...value, receipt };
  }

  async discover(input: DiscoverInput): Promise<{ proposal: unknown; receipt: Receipt }> {
    const { value, receipt } = await this.session(
      'discoverer',
      input.model,
      `discover-${input.repo.name}`,
      input.repo.name,
      false,
      input.maxCostUsd,
      (ws) => prepare.discover(this.ctx, input, ws),
      (result) => collect.discover((p) => result.read(p)),
    );
    return { proposal: value, receipt };
  }

  async draftSealed(input: DraftSealedInput): Promise<{ draft: unknown; receipt: Receipt; sawRunning: boolean }> {
    const { value, receipt, browser } = await this.session(
      'sealed-drafter',
      input.model,
      `sealed-${input.repo.name}`,
      input.repo.name,
      false,
      input.maxCostUsd,
      (ws) => prepare.draftSealed(this.ctx, input, ws),
      (result) => collect.draftSealed((p) => result.read(p)),
      { role: 'sealed-drafter', repos: input.baseRepos ?? [input.repo] },
    );
    // The engine's own record: true only when the agent browser really started on the running app.
    return { draft: value, receipt, sawRunning: browser === 'ready' };
  }

  async explore(input: ExploreInput): Promise<{ exploration: unknown; receipt: Receipt }> {
    const { value, receipt } = await this.session(
      'explorer',
      input.model,
      input.tickets[0]!.id,
      undefined,
      false,
      input.maxCostUsd,
      (ws) => prepare.explore(this.ctx, input, ws),
      (result) => collect.explore((p) => result.read(p)),
    );
    return { exploration: value, receipt };
  }

  async review(input: ReviewInput): Promise<{ review: unknown; receipt: Receipt }> {
    const { value, receipt } = await this.session(
      'reviewer',
      input.model,
      input.ticket.id,
      undefined,
      false,
      input.maxCostUsd,
      (ws) => prepare.review(this.ctx, input, ws),
      (result) => collect.review((p) => result.read(p)),
    );
    return { review: value, receipt };
  }
}

/**
 * The sandbox runner's patch source: two commands, each in its own container with no network. The index starts from the base tree so
 * a tracked file that .gitignore also matches is not read as deleted.
 */
function containerPatchSource(result: SandboxResult, repoDir: string, baseSha: string): PatchSource {
  const cmds = captureCommands(repoDir, baseSha);
  return {
    listIgnored: async () => {
      const r = await result.post(cmds.list);
      return r.code === 0 ? r.stdout : null;
    },
    patch: async (add) => {
      const r = await result.post(cmds.patch(add));
      return r.code === 0 ? r.stdout : null;
    },
  };
}

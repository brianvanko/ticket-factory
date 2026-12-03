import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DEFAULTS_TEMPLATE, defaultsFile } from './defaults.js';
import { checkFlags, parseArgs, type Args } from './cli-args.js';
import { createIssue, validateTicket, type NewTicket } from './intake/jira-create.js';
import { basename, dirname, join, resolve } from 'node:path';
import { buildFixtures, variantPatch, variants } from '../fixtures/build-fixtures.js';
import { DockerRunner } from './agents/docker-runner.js';
import { halt, factoryHome, unhalt } from './service/halt.js';
import { acquireServiceLock, canonicalDir, runningServe } from './service/lock.js';
import { createBackup, restoreBackup } from './memory/backup.js';
import { refreshKnowledge } from './memory/knowledge.js';
import { backupDir } from './memory/schedule.js';
import { verifiedSetProblems, type VerifiedSet } from './prset/verified-set.js';
import { verifyInputFromFiles, verifyInputFromTicket } from './verify-input.js';
import { Queue } from './service/queue.js';
import { Service, type ServiceHooks } from './service/service.js';
import { redo as campaignRedo, abort as campaignAbort, accept as campaignAccept, approve as campaignApprove, currentStep, doneByHand as campaignDoneByHand, needsRehearsal, newCampaign, pause as pauseCampaign, recordRehearsal, render as campaignRender, resume as campaignResume } from './campaign/engine.js';
import { rehearseStep } from './campaign/rehearse.js';
import { runChecks, type CheckResult } from './campaign/check.js';
import { CampaignSchema, type CampaignState } from './campaign/model.js';
import { CampaignStore } from './campaign/store.js';
import { createComponent } from './component.js';
import { onboardRepo } from './onboard-run.js';
import { chooseWorkspace, gitRootOf, listProjects, unregister, type WorkspaceChoice } from './projects.js';
import { INIT_USAGE, initNextSteps, initProject } from './init.js';
import { parse as parseYaml } from 'yaml';
import { addImages, loadBundle } from './design/bundle.js';
import { learnFromReviews } from './memory/learn.js';
import { combineScores, outcomeHistory, recordOutcomes, renderScore, scoreOf } from './outcomes.js';
import { openPrunePrs, planPrune } from './prset/evidence-prune.js';
import { scanOne } from './security/bump.js';
import { useOsvImage } from './security/osv.js';
import { addSources, renderScan, scanComplete, scanDefaultBranch, scanJson } from './security/command.js';
import { JsonApi } from './util/http.js';
import { recordNewAnswers } from './intake/answers.js';
import { McpBroker } from './mcp/broker.js';
import { loadRegistry } from './mcp/registry.js';
import { KNOWN_SECRETS, configuredSources, defaultKeychain, isKnown, loadSecrets, secret, whereSecrets } from './secrets.js';
import { Alerter, judgeHealth } from './service/alert.js';
import { collectHealthExtras, renderHealthExtras } from './service/health.js';
import { serveLoop } from './service/serve.js';
import { locationEnv, renderUnit, stableNodePath } from './service/unit.js';
import { startWebhook } from './service/webhook.js';
import { Memory } from './memory/store.js';
import { listPlaybooks } from './agents/playbooks.js';
import { choiceRows, renderChoices } from './agents/choices-report.js';
import { dirsFor, loadSkills, type SkillLock, writeLock } from './agents/skills.js';
import { checkAcceptance, featureReady, scaffoldAcceptance } from './acceptance.js';
import { exploreTickets, keyOf as exploreKey, type Explored } from './explore/explore.js';
import { lintCampaign, renderLint } from './campaign/lint.js';
import { analyse, writeRetro } from './memory/retro.js';
import { HandoffRunner } from './agents/handoff-runner.js';
import { FakeRunner } from './agents/fake-runner.js';
import type { AgentRunner } from './agents/runner.js';
import { loadCases, renderReport, runCase, writeReport, type CaseReport } from './backtest/harness.js';
import { DEMO_WORKSPACE, FACTORY_ROOT, loadContext, type Context } from './config.js';
import { askHidden } from './prompter.js';
import { runSetup } from './setup.js';
import { realSetupDeps } from './setup-real.js';
import { configEdit, configSet, configShow, configUnset, type ConfigPlace } from './config-cmd.js';
import { doctorBasics, doctorSandbox, doctorStack, type DoctorLine } from './doctor.js';
import { FileTracker, TicketSchema } from './intake/tracker.js';
import { EventLog } from './log/eventlog.js';
import { rebuild } from './log/state.js';
import { renderTrace } from './trace.js';
import { watchTicket } from './watch.js';
import { republish } from './prset/republish.js';
import { collectFacts, renderSummary, summarise } from './summary.js';
import { buildSkeleton, renderSkeleton } from './primitives/skeleton.js';
import { sweepStacks } from './verify/sweep.js';
import { runTicket, type RunResult } from './orchestrator.js';
import { LocalCodeHost } from './prset/local-codehost.js';
import { discover } from './discover.js';
import { approveSealed, listSealed, rejectSealed, showSealed } from './sealed/commands.js';
import { draftSealed } from './sealed/draft.js';
import { initWorkspace } from './workspace.js';
import { maintain } from './maintain.js';
import { evidenceSection } from './prset/render.js';
import { writeEvidenceFiles } from './verify/report.js';
import { Sandbox } from './sandbox/launcher.js';
import { selftest } from './selftest.js';
import { run } from './util/exec.js';
import type { EvidenceManifest } from './verify/evidence.js';
import { assembleKit, makeCodeHost, makeTracker, wire } from './wiring.js';

const HELP = `factory <command>

  fixtures                         Build the two fixture repos under .factory/fixtures
  component new <spec.yaml>        Create a new component from the owner's spec: empty repo, service-map entry, a feature ticket and its hidden acceptance tests
  campaign list|show|new|approve|advance|rehearse|pause|resume|redo|abort|done-by-hand|check [id]
                                   Multi-step changes run as a series of tickets, with the owner's checkpoint between steps
  onboard <repo-path> [--name N] [--check] [--write]
                                   Look at a repo and propose its service-map entry (Node, Python, Go, Rust). --check runs the
                                   commands in a container to see whether they work; --write adds the entry to the workspace.
  serve [--once]                   Run as a service: work through the queue, answered questions and scheduled jobs (repeat
                                   --workspace for several workspaces). Stops cleanly on Ctrl-C.
  queue [add <ticket>|maintain <repo>|approve <id>|reject <id>|release <id>]
                                   Show or change the job queue. Jobs the factory files for itself wait for approve.
  answer <ticket> <text>           Answer a needs-info question (file tracker). With Jira, comment on the ticket instead.
  halt [reason] [--all]            Kill switch: no new jobs, and a running ticket stops at its next checkpoint
  unhalt [--all]                   Remove the kill switch
  memory [repo]                    Show what the factory remembers: notes written by a person, and how recent tickets ended
  memory list [repo]               List notes with who wrote them and when they expire
  memory prune [--apply] [--proposal-days N]
                                   Show (or with --apply, remove) expired notes and proposals older than N days (default 60)
  knowledge [repo]                 Write the standing summary of a repo (setup, layout, how tickets ended) that agents read as background
  backup [--out dir]               Save the memory, event log and queue to a checked archive (safe while serve runs)
  restore <archive> [--force]      Put a backup back into this workspace's state folder; --force moves what is there aside first
  mcp list | check [name]          The MCP servers this workspace may use (mcp/servers.yaml): what is approved, which tools, whether its token is set; check asks an
                                   approved server only for its tool list and compares it with the allowlist (never calls a tool)
  secrets list|set|remove <NAME>   Keep tokens in the macOS keychain instead of the shell or a plist (set reads the value from stdin)
  health [--alert]                 Exit 1 if "factory serve" is not running or has stalled; --alert tells you through the configured channels. Also prints the queue, the oldest wait for an answer, failures in 24 hours and today's spend
  service print-unit --platform launchd|systemd
                                   Print a ready supervisor unit for "factory serve" with this workspace, Node and FACTORY_HOME filled in and no credential in it. Installs and writes nothing
  retro <TICKET>                   Look at one finished ticket's record and propose checks and rules (no model, no cost); writes memory/proposed/retro-<TICKET>.md
  learn                            Read the owner's reviews on the factory's PRs (GitHub) and propose lessons, quoted, for you to approve
  evidence prune [--dry-run]       List the browser-evidence folders of finished tickets that are old enough to delete, and open a draft PR per repo that deletes them
  outcomes [--offline] [--workspace D ...]
                                   How each PR the factory opened ended (merged, merged after your edits, closed, open) and the merge rate; asks the code host first unless --offline. Name --workspace more than once for an overall line
  remember <repo> <text> [--expires 90d|DATE] [--owner NAME]
                                   Add a lesson to the repo's notes in the workspace (review it in git; agents read it as background)
  design add|show <ticket> [images]  Attach reference images to a ticket, or show its design bundle.
  explore <TICKET-ID...>           Read tickets against the code and sort them (easy-call, needs-a-human, blocked); one comment each, changes nothing
  acceptance new <TICKET> [--from-explore]
                                   Make acceptance/<TICKET>/ with templates (.example files, never live cases) for you to fill in; --from-explore adds the explorer's notes as comments
  acceptance check <TICKET>        Check your acceptance cases without running anything; exit 1 on problems
  feature-ready <TICKET>           One screen: is this ticket ready to run as a feature (text, cases, profiles, budget). Read-only
  playbooks [--choices]            List the playbooks agents follow (engine defaults and this workspace's own); --choices compares the agent's choice with the old rule, per ticket
  skills [lock]                    List the Agent Skills the investigator and coder may be offered (from the engine, pstack and this workspace),
                                   which are valid and why the others are refused, and check the lock on the vendored files.
                                   \`skills lock [<vendor> --commit SHA --date D]\` rewrites the lock after a person has reviewed a change.
  ticket new <ticket.json> [--project KEY]
                                   Write a local ticket file into Jira as a new issue (prints its key). It adds no label you did not list
  setup [--yes] [--non-interactive] [--figma]
                                   One guided command for a new machine: checks the tools, creates your defaults, stores the tokens you
                                   need, and offers to set up the repository you are in. Safe to run again.
  config show [key] [--where] [--json]
                                   The settings in effect, and with --where the file each one came from. Also: config set <key> <value>,
                                   config unset <key>, config edit (add --global for your machine-wide defaults)
  defaults [init]                  Show (or create) ~/.factory/defaults.yaml: the settings every workspace on this machine shares
  add <path | owner/name> [--name N] [--no-check]
                                   One step to bring in a repo: clone it (owner/name), detect its stack, run its checks in a container
                                   and add it to the service map
  init [--name N] [--workspace DIR] [--no-check]
                                   Run inside a git repository: create its workspace, register it, check its commands. Writes nothing into the repo
  init-workspace <dir>             Create an empty workspace (config, service map, folders) for a group of projects
  run <ticket.json | KEY> [options] Take a ticket from intake to a draft PR set (a key with the jira tracker)
  resume <TICKET-ID> [options]     Continue a ticket after a crash, restart or budget stop
  status [TICKET-ID]               Show ticket state rebuilt from the event log
  verify <TICKET-ID>               Re-run the verification plane on a ticket's latest commits
  discover <repo> [--out dir] [--proposal file] [--no-sealed-draft]
                                   Propose a verification profile for a repo. For a repo with a level 4 stack it then drafts hidden cases
                                   into a quarantine (sealed/proposed/<repo>/) that nothing runs until you approve them
  sealed list [repo]               Counts only: live hidden cases and drafts waiting, per repo
  sealed draft <repo>              Draft hidden cases without running discover
  sealed show <repo>               Read the drafts, each marked 'passes on the current code' or 'did not pass' or 'did not run'
  sealed approve <repo> [--case N,N] [--force]
                                   Make drafts live. A draft that did not pass on the current code needs --force
  sealed reject <repo> [--case N,N]
                                   Delete drafts
  maintain <repo> [--out dir]
  scan <repo> [--json] [--osv] [--github-alerts]
                                   Read-only: list the known vulnerable dependencies on a repo's default branch, per part of the repo;
                                   --osv and --github-alerts add OSV-Scanner and Dependabot alerts (no account needed)
  verify --plan <file> --repo name=<base>..<head> [...] [--out dir]
                                   Verify explicit commits (what verification/verify.yml calls)
  approve <repo> <pr> --as <name>  Record a human approval of a PR's current head (local code host)
  mergeable <TICKET-ID>            Check the two keys on every PR of a ticket
  selftest [scenario...]           Feed the gate known good and bad patches; no model spend
  backtest [--only ID]             Replay closed bugs from backtest/cases.yaml and score the result
  doctor [--stack] [--sandbox]     Check the environment; boot the stack twice; probe the sandbox
  republish <TICKET> [--force]     Re-verify the commits now on a ticket's PR branches and rewrite the PRs from the evidence
  trace <TICKET> [--verbose]       A readable timeline of one ticket: events, agent actions, check timings, cost
  watch <TICKET> [--once]          Follow a running ticket live (--timeout <minutes> stops waiting)
  summary [TICKET] [--since DATE]  Cost, time and outcomes across tickets (--json for data)
  gc                               Remove Docker resources the factory created

Every command except init-workspace and selftest works on a workspace: --workspace <dir>, or FACTORY_WORKSPACE.
Without one, the built-in demo workspace (fixtures/workspace) is used.

Options for run, resume and backtest:
  --runner docker                  Real agents: claude -p in sandbox containers (needs ANTHROPIC_API_KEY, or models.provider: bedrock). Default.
  --runner handoff:<dir>           Hand each agent job to something else (a person, or a Claude Code session) through
                                   a folder, and wait. No API key. Not sandboxed; see src/agents/handoff-runner.ts.
  --runner fake:<variant>          Canned patches from fixtures/variants, e.g. fake:human-fix. No model spend.
  --budget <usd>                   Override the per-ticket budget
  --no-cache                       Do not reuse verification results for identical trees
`;

const say = (line = ''): void => console.log(line);
const str = (v: string | true | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

/** Drafts hidden cases for a repo and says what happened in counts only. Never prints a case. */
async function sealedDraftSummary(ctx: Context, runner: AgentRunner, repo: string): Promise<string> {
  const r = await draftSealed(ctx, runner, repo);
  if (!r.ok) return `hidden cases: none drafted (${r.problems.join('; ') || 'no reason given'})`;
  const how = r.sawRunning ? 'with the agent browser on the running app' : 'from code only (not seen running)';
  const lines = [`hidden cases: ${r.drafted} drafted ${how}, $${r.costUsd.toFixed(2)} spent: ${r.passing} pass on the current code, ${r.notPassing} did not pass, ${r.notRun} not checked, ${r.leftOut} left out`];
  lines.push(`  They wait in ${r.dir} and run nowhere. Read them with: factory sealed show ${repo}`);
  return lines.join('\n');
}

const caseList = (a: Args): string[] | undefined => a.multi.case;

function makeRunner(ctx: Context, spec: string, ticketId: string): AgentRunner {
  if (spec === 'docker') return new DockerRunner(ctx);
  const handoff = /^handoff:(.+)$/.exec(spec)?.[1];
  if (handoff) return new HandoffRunner(ctx, resolve(handoff));
  const variant = /^fake:(.+)$/.exec(spec)?.[1];
  if (!variant) throw new Error(`unknown runner "${spec}"; use docker or fake:<variant>`);
  if (!variants()[variant]) throw new Error(`unknown variant "${variant}"; known: ${Object.keys(variants()).join(', ')}`);
  const planFile = join(ctx.paths.root, 'fixtures', 'plans', `${ticketId}.json`);
  if (!existsSync(planFile)) throw new Error(`the fake runner needs a canned plan at ${planFile}`);
  const plan = JSON.parse(readFileSync(planFile, 'utf8')) as { repos: { name: string; dependsOn?: string[] }[] };
  // Variant branches live in the original fixture repos, whatever copy the factory is working against.
  const fixtures = join(ctx.paths.state, 'fixtures');
  const patches: Record<string, string> = {};
  for (const name of Object.keys(ctx.serviceMap.repos)) {
    const patch = variantPatch(fixtures, name, variant);
    if (patch !== null) patches[name] = patch;
  }
  plan.repos = plan.repos.filter((r) => r.name in patches).map((r) => ({ ...r, dependsOn: (r.dependsOn ?? []).filter((d) => d in patches) }));
  return new FakeRunner({ plan, patches });
}

function printResult(result: RunResult, ctx: Context): void {
  say();
  say(`Ticket ${result.ticket}: ${result.outcome}${result.reason ? `\n  ${result.reason}` : ''}`);
  if (result.evidence) {
    say();
    say(evidenceSection(result.evidence));
    if (result.evidence.note.notProvenYet.length) {
      say();
      say('Not proven yet:');
      for (const n of result.evidence.note.notProvenYet) say(`  - ${n}`);
    }
  }
  if (result.prs.length) {
    say();
    say('Draft PR set (merge in this order):');
    for (const pr of result.prs) say(`  ${pr.repo}#${pr.number}  ${pr.branch} @ ${pr.headSha.slice(0, 12)}  ${join(ctx.paths.state, 'runs', result.ticket, `pr-${pr.repo}.md`)}`);
  }
}

function printDoctor(lines: DoctorLine[]): boolean {
  for (const l of lines) say(`${l.ok ? ' ok ' : 'FAIL'}  ${l.check}: ${l.detail}`);
  return lines.every((l) => l.ok);
}

const prompt = askHidden;

/** Fills the environment from the keychain and the other sources, and says in one line if a source could not be read at all. */
function loadAndReportSecrets(): void {
  const sources = configuredSources();
  loadSecrets(process.env, defaultKeychain(), sources);
  for (const s of sources) if (s.problem) console.error(`factory: ${s.problem}`);
}

/** Commands that only read, so they may show the demo workspace inside a repository that is not set up. */
const READ_ONLY = new Set(['status', 'doctor', 'health', 'trace', 'watch', 'summary', 'outcomes', 'playbooks', 'skills', 'mcp', 'config', 'fixtures', 'selftest', 'backtest', 'scan', 'primitives', 'secrets', 'feature-ready', 'mergeable']);
function readOnlyHere(command: string | undefined, args: Args): boolean {
  if (!command || READ_ONLY.has(command)) return true;
  if (command === 'memory') return args.flags.apply !== true;
  if (command === 'queue') return args.positional.length === 0;
  return false;
}

async function main(): Promise<number> {
  // The command is the first word; flags such as --workspace may come before or after it.
  const args = parseArgs(process.argv.slice(2));
  const command = args.positional.shift();
  checkFlags(args, command);
  if (command === 'defaults') {
    const file = defaultsFile();
    if (args.positional[0] === 'init') {
      if (existsSync(file)) throw new Error(`${file} already exists; edit it directly`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, DEFAULTS_TEMPLATE);
      say(`Wrote ${file}. Edit it once; every workspace on this machine starts from it.`);
      return 0;
    }
    say(existsSync(file) ? `${file}:\n${readFileSync(file, 'utf8')}` : `No defaults file yet. Create one with: factory defaults init  (${file})`);
    return 0;
  }
  if (command === 'init') {
    if (args.flags.help === true) {
      say(INIT_USAGE);
      return 0;
    }
    // The doctor checks below read credentials from the environment, so fill it from the keychain and the other sources first, as every other command does.
    loadAndReportSecrets();
    const r = await initProject({ cwd: process.cwd(), name: str(args.flags.name), workspace: str(args.flags.workspace), check: args.flags['no-check'] !== true }, say);
    if (r.code === 0 && r.ctx && r.workspace) {
      say('');
      printDoctor(await doctorBasics(r.ctx));
      say(initNextSteps(r.workspace, r.name));
    }
    return r.code;
  }
  if (command === 'setup') {
    const interactive = process.stdin.isTTY === true && args.flags['non-interactive'] !== true;
    return runSetup({ yes: args.flags.yes === true, nonInteractive: !interactive, figma: args.flags.figma === true }, realSetupDeps({ interactive, say, root: FACTORY_ROOT }));
  }
  if (command === 'config') {
    const [sub = 'show', ...rest] = args.positional;
    const picked = chooseWorkspace({ flag: str(args.flags.workspace), env: process.env.FACTORY_WORKSPACE, cwd: process.cwd() });
    const place: ConfigPlace = { root: FACTORY_ROOT, defaultsFile: defaultsFile(), ...(picked.source !== 'none' ? { workspace: picked.workspace } : {}) };
    const target = args.flags.global === true ? ('global' as const) : undefined;
    if (sub === 'show') return configShow(place, { where: args.flags.where === true, json: args.flags.json === true, key: rest[0] }, say, homedir());
    if (sub === 'set') {
      if (rest.length < 2) throw new Error('usage: factory config set <key> <value> [--global]   for example: factory config set budgets.perTicketUsd 8');
      const c = configSet(place, rest[0]!, rest.slice(1).join(' '), target);
      say(`Set ${c.key} in ${c.file}: ${c.before} to ${c.after}.`);
      return 0;
    }
    if (sub === 'unset') {
      if (rest.length !== 1) throw new Error('usage: factory config unset <key> [--global]');
      const c = configUnset(place, rest[0]!, target);
      say(c ? `Removed ${c.key} from ${c.file} (it was ${c.before}).` : `${rest[0]} is not set in that file, so nothing changed.`);
      return 0;
    }
    if (sub === 'edit') return configEdit(place, target, process.env, say);
    throw new Error('usage: factory config show [key] [--where] [--json] | set <key> <value> | unset <key> | edit   (add --global for your machine-wide defaults)');
  }
  if (command === 'projects') {
    const [sub = 'list', target] = args.positional;
    if (sub === 'list') {
      const all = listProjects();
      if (all.length === 0) say('No projects are registered. Run `factory init` inside a repository.');
      for (const p of all) say(`${p.repo}  ->  ${p.workspace}${existsSync(p.workspace) ? '' : '  (workspace folder is missing)'}`);
      return 0;
    }
    if (sub === 'remove') {
      if (!target) throw new Error('usage: factory projects remove <path-to-repository>');
      if (!unregister(resolve(target))) {
        say(`${resolve(target)} is not registered.`);
        return 1;
      }
      say(`Removed ${resolve(target)}. Its workspace folder was not deleted.`);
      return 0;
    }
    throw new Error('usage: factory projects list | remove <path-to-repository>');
  }
  if (command === 'init-workspace') {
    const dir = args.positional[0];
    if (!dir) throw new Error('usage: init-workspace <dir>');
    const made = initWorkspace(resolve(dir));
    say(`Created workspace ${made}`);
    say('Next: add your repos to service-map.yaml, then run factory with --workspace <dir> (or set FACTORY_WORKSPACE).');
    return 0;
  }
  const workspaceFlag = str(args.flags.workspace);
  // The workspace is the --workspace flag, then FACTORY_WORKSPACE, then the registry entry for the repo around the current folder
  // (`factory init` writes it), then the built-in demo. The selftest always runs on the demo, whatever the shell points at.
  const choice: WorkspaceChoice = command === 'selftest' ? { source: 'none' } : chooseWorkspace({ flag: workspaceFlag, env: process.env.FACTORY_WORKSPACE, cwd: process.cwd() });
  // A repository with no registry entry must not quietly run state-changing commands on the demo workspace.
  if (choice.source === 'none' && choice.unregistered && !readOnlyHere(command, args) && choice.unregistered !== gitRootOf(FACTORY_ROOT)) {
    throw new Error(`this repository is not set up (${choice.unregistered}). Run \`factory init\` in it, or pass --workspace <dir>.`);
  }
  const ctx = loadContext(command === 'selftest' ? { workspace: DEMO_WORKSPACE } : choice.source !== 'none' ? { workspace: choice.workspace } : {});
  if (choice.source === 'registry') say(`(workspace ${choice.workspace}, from the registry for ${choice.repo})`);
  useOsvImage(ctx.config.security.osv.image);
  // Tokens kept in the keychain fill in what the environment lacks. The selftest never sees them.
  if (command !== 'selftest') loadAndReportSecrets();
  if (ctx.paths.workspace === DEMO_WORKSPACE && !['selftest', 'fixtures'].includes(command ?? '')) say('(no workspace given: using the built-in demo workspace; pass --workspace <dir> or set FACTORY_WORKSPACE)');
  const budget = str(args.flags.budget);
  if (budget) {
    const usd = Number(budget);
    if (!Number.isFinite(usd) || usd <= 0) throw new Error('--budget must be a positive number of US dollars');
    ctx.config.budgets.perTicketUsd = usd;
  }
  const plane = { useCache: !args.flags['no-cache'], onProgress: (l: string) => say(`  ${l}`) };
  const runnerSpec = str(args.flags.runner) ?? 'docker';

  switch (command) {
    case 'fixtures': {
      const out = join(ctx.paths.state, 'fixtures');
      for (const [repo, sha] of Object.entries(buildFixtures(out))) say(`${repo}: ${join(out, repo)} main=${sha.slice(0, 12)}`);
      return 0;
    }

    case 'run':
    case 'resume': {
      const target = args.positional[0];
      if (!target) throw new Error(`usage: factory ${command} ${command === 'run' ? '<ticket.json>' : '<TICKET-ID>'}`);
      let id = target;
      let ticketsDir = join(ctx.paths.root, 'fixtures', 'tickets');
      // With a real tracker the argument is the ticket key itself.
      if (command === 'run' && ctx.config.adapters.tracker === 'file') {
        const file = resolve(target);
        id = TicketSchema.parse(JSON.parse(readFileSync(file, 'utf8'))).id;
        if (basename(file) !== `${id}.json`) throw new Error(`ticket file must be named ${id}.json`);
        ticketsDir = dirname(file);
      }
      const wired = wire(ctx, makeRunner(ctx, runnerSpec, id), { ticketsDir, plane });
      if (command === 'resume' && !wired.log.get(`intake:${id}`)) throw new Error(`no ticket ${id} in the event log; use \`factory run\``);
      // A ticket waiting on a question: take the owner's answer from the tracker first, as the service does. Without this a
      // direct run replays the old question, because the answer was only ever read by `factory serve`.
      const waiting = rebuild(wired.log).get(id);
      if (waiting?.phase === 'needs-info') {
        const got = await recordNewAnswers(wired.log, wired.tracker, id, waiting.lastEventAt);
        if (got.recorded > 0) say(`${id}: took ${got.recorded} new answer${got.recorded > 1 ? 's' : ''} from the tracker; planning again.`);
        else say(`${id}: still waiting for an answer to its question (reply on the ticket, then run this again).`);
      }
      say(`${command === 'run' ? 'Running' : 'Resuming'} ${id} with runner ${runnerSpec}`);
      const result = await runTicket(wired, id);
      printResult(result, ctx);
      return result.outcome === 'prs-open' ? 0 : 1;
    }

    case 'status': {
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      const states = [...rebuild(log).values()].filter((s) => !args.positional[0] || s.ticket === args.positional[0]);
      if (states.length === 0) say('No tickets in the event log.');
      const history = outcomeHistory(log);
      for (const s of states) {
        say(`${s.ticket}: ${s.phase}${s.stopReason && (s.phase === 'stopped' || s.phase === 'gate-failed' || s.phase === 'needs-info') ? ` (${s.stopReason})` : ''}`);
        say(`  round ${s.round}, ${s.agentRuns} agent run(s), $${s.spendUsd.toFixed(2)} spent, last event ${s.lastEventAt}`);
        if (s.gate) say(`  evidence ${s.reached}, reproduction ${s.repro}, gate ${s.gate}`);
        for (const pr of s.prs) {
          const past = history.get(`${s.ticket}:${pr.repo}:${pr.number}`) ?? [];
          const last = past[past.length - 1]?.state;
          say(`  PR ${pr.repo}#${pr.number} @ ${pr.headSha.slice(0, 12)}${last ? ` (${last === 'merged-edited' ? 'merged after your edits' : last === 'closed' ? 'closed without merging' : last})` : ''}`);
        }
        if (args.positional[0]) for (const key of s.completedKeys) say(`    done: ${key}`);
      }
      if (!args.positional[0] && states.length > 0) for (const line of renderScore(scoreOf(log), 'PRs')) say(line);
      return 0;
    }

    case 'primitives': {
      const name = args.positional[0];
      const repo = name ? ctx.serviceMap.repos[name] : undefined;
      if (!name || !repo) throw new Error(`usage: factory primitives <repo> [--json]; repos: ${Object.keys(ctx.serviceMap.repos).join(', ')}`);
      const sk = await buildSkeleton(repo.path);
      say(args.flags.json === true ? JSON.stringify(sk, null, 2) : renderSkeleton(sk, 200_000));
      return 0;
    }

    case 'trace': {
      const ticket = args.positional[0];
      if (!ticket) throw new Error('usage: factory trace <TICKET> [--verbose]');
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      for (const line of renderTrace(ctx.paths.state, log, ticket, { verbose: args.flags.verbose === true })) say(line);
      return 0;
    }

    case 'watch': {
      const ticket = args.positional[0];
      if (!ticket) throw new Error('usage: factory watch <TICKET> [--once] [--timeout <minutes>]');
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      const minutes = str(args.flags.timeout);
      await watchTicket(ctx.paths.state, log, ticket, say, { once: args.flags.once === true, maxMs: minutes ? Number(minutes) * 60_000 : undefined });
      return 0;
    }

    case 'summary': {
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      const facts = collectFacts(ctx.paths.state, log, { since: str(args.flags.since), ticket: args.positional[0] });
      const summary = summarise(facts);
      const score = scoreOf(log);
      if (args.flags.json === true) say(JSON.stringify({ summary, tickets: facts, outcomes: score }, null, 2));
      else {
        for (const line of renderSummary(facts, summary)) say(line);
        // What happened to the PRs after they were opened: the running measure of how good they were. Updated by `factory outcomes` and by `serve`.
        if (!args.positional[0]) {
          say();
          for (const line of renderScore(score, 'What you did with the PRs')) say(line);
        }
      }
      return 0;
    }

    case 'evidence': {
      if (args.positional[0] !== 'prune') throw new Error('usage: factory evidence prune [--dry-run]');
      const wlog = new EventLog(join(ctx.paths.state, 'events.db'));
      const d = { ctx, log: wlog, codehost: makeCodeHost(ctx) };
      const plan = await planPrune(d);
      for (const c of plan.candidates) say(`${c.repo}: ${c.folder} (its PRs ended ${c.endedAt.slice(0, 10)})`);
      for (const k of plan.kept) say(`kept ${k.repo}: ${ctx.config.evidence.dir}/${k.ticket}: ${k.why}`);
      if (plan.candidates.length === 0) {
        say('Nothing old enough to prune.');
        return 0;
      }
      if (args.flags['dry-run'] === true) {
        say(`Dry run: ${plan.candidates.length} folder(s) would be deleted; nothing was changed.`);
        return 0;
      }
      const r = await openPrunePrs(d, plan);
      for (const o of r.opened) say(`opened draft PR ${o.repo}#${o.number} on ${o.branch}: ${o.tickets.join(', ')}`);
      for (const s of r.skipped) say(s);
      return 0;
    }

    case 'outcomes': {
      const dirs = args.multi.workspace?.length ? args.multi.workspace.map((d) => resolve(d)) : [ctx.paths.workspace];
      const scores = [];
      let failed = false;
      for (const d of [...new Set(dirs)]) {
        const c = d === ctx.paths.workspace ? ctx : loadContext({ workspace: d });
        const wlog = new EventLog(join(c.paths.state, 'events.db'));
        if (args.flags.offline !== true) {
          const r = await recordOutcomes(wlog, makeCodeHost(c));
          say(`${basename(d)}: asked about ${r.checked} PR(s); ${r.recorded} changed${r.skipped ? `; ${r.skipped} merged earlier, not asked again` : ''}.`);
          for (const p of r.problems) say(`  could not read ${p}`);
          if (r.checked > 0 && r.problems.length === r.checked) failed = true;
        }
        const score = scoreOf(wlog);
        scores.push(score);
        for (const line of renderScore(score, dirs.length > 1 ? basename(d) : 'PRs')) say(line);
      }
      if (scores.length > 1) for (const line of renderScore(combineScores(scores), 'Overall')) say(line);
      return failed ? 1 : 0;
    }

    case 'verify': {
      const kit = assembleKit(ctx, { ticketsDir: join(ctx.paths.workspace, 'tickets'), plane });
      // Three ways in, one policy (src/verify-input.ts): every one builds a VerifyRequest and goes through verifyInputFrom, the same
      // normalisation `run` applies. `<ID>` rebuilds the request from the durable log and the tracker; `--request` reads a whole
      // request (what the CI workflow passes); `--plan --repo ...` is the older explicit form and takes the ticket's kind from --kind.
      let input;
      const requestFile = str(args.flags.request);
      const planFile = str(args.flags.plan);
      if (requestFile || planFile) {
        input = await verifyInputFromFiles(ctx, kit.codehost, {
          requestFile,
          planFile,
          repoSpecs: args.multi.repo ?? [],
          kind: str(args.flags.kind),
          bump: args.flags.bump ? { advisories: args.multi.advisory ?? [] } : undefined,
          out: str(args.flags.out),
        });
      } else {
        const id = args.positional[0];
        if (!id) throw new Error('usage: factory verify <TICKET-ID> | --request <file.json> | --plan <file.json> --repo name=<base>..<head>');
        const log = new EventLog(join(ctx.paths.state, 'events.db'));
        input = await verifyInputFromTicket(ctx, log, kit.tracker(), id);
      }
      const manifest: EvidenceManifest = await kit.verifier.verify(input);
      const saved = writeEvidenceFiles(input.outDir, manifest);
      say();
      say(evidenceSection(manifest));
      for (const r of manifest.reasons) say(`  - ${r}`);
      say(JSON.stringify({ gate: manifest.gate, reached: manifest.reached, repro: manifest.repro.grade, repos: manifest.repos }));
      say(`evidence saved: ${saved.md}\nreview page: ${saved.html}${saved.zip ? `\nbundle: ${saved.zip}` : ""}`);
      return manifest.gate === 'pass' ? 0 : manifest.gate === 'flagged' ? 2 : 1;
    }

    case 'republish': {
      const id = args.positional[0];
      if (!id) throw new Error('usage: factory republish <TICKET-ID> [--force]');
      const kit = assembleKit(ctx, { ticketsDir: join(ctx.paths.workspace, 'tickets'), plane });
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      const result = await republish(kit.republishDeps(log), id, { force: args.flags.force === true });
      if (result.nothing) {
        say(`${id}: every PR branch is where the last verification left it. Nothing to do (--force re-verifies and rewrites the PRs anyway).`);
        return 0;
      }
      for (const c of result.changed) say(`${c.repo}#${c.number}: ${c.from.slice(0, 7)} -> ${c.to.slice(0, 7)}`);
      const ev = result.evidence!;
      say(`verified: gate ${ev.gate}, level ${ev.reached}, reproduction ${ev.repro.grade}. PR title, description and the factory/verification status were rewritten from this evidence.`);
      for (const r of ev.reasons) say(`  - ${r}`);
      say(`evidence: ${result.evidenceDir}`);
      return ev.gate === 'pass' ? 0 : ev.gate === 'flagged' ? 2 : 1;
    }

    case 'approve': {
      const [repo, number] = args.positional;
      const as = str(args.flags.as);
      if (!repo || !number || !as) throw new Error('usage: factory approve <repo> <pr-number> --as <your name>');
      if (ctx.config.adapters.codehost !== 'local') throw new Error('`factory approve` is for the local code host. On GitHub, a person approves the pull request there.');
      const codehost = new LocalCodeHost(ctx.serviceMap, ctx.paths.state);
      const pr = codehost.all(repo).find((p) => p.number === Number(number));
      if (!pr) throw new Error(`${repo} has no PR #${number}`);
      await codehost.approve(repo, pr.number, pr.headSha, as);
      say(`${as} approved ${repo}#${pr.number} at ${pr.headSha.slice(0, 12)}. The approval covers that commit only.`);
      return 0;
    }

    case 'mergeable': {
      const id = args.positional[0];
      if (!id) throw new Error('usage: factory mergeable <TICKET-ID>');
      const codehost = makeCodeHost(ctx);
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      const state = rebuild(log).get(id);
      const prs = state?.prs ?? [];
      if (prs.length === 0) say(`${id} has no PRs.`);
      let all = prs.length > 0;
      // The combination the plane verified: the latest round's commits. Each PR must still be at its verified commit, and the
      // PRs must be exactly the verified repos, or the set as it stands was never tested together.
      let verified: VerifiedSet | undefined;
      // A republish verifies the commits now on the PR branches, so the latest one speaks for the set.
      const lastRepublish = log.all(id).filter((e) => e.type === 'republish').pop()?.payload as { round: number; gate: string; heads: Record<string, string> } | undefined;
      if (lastRepublish) verified = { round: lastRepublish.round, gate: lastRepublish.gate, heads: lastRepublish.heads };
      for (let round = state?.round ?? 0; round >= 0 && !verified; round--) {
        const v = log.get<{ round: number; gate: string; heads: Record<string, string> }>(`verify:${id}:r${round}`)?.payload;
        if (v) verified = { round: v.round, gate: v.gate, heads: v.heads };
      }
      const setProblems = prs.length > 0 ? verifiedSetProblems(verified, prs) : [];
      for (const p of setProblems) say(`  not tested together: ${p}`);
      all &&= setProblems.length === 0;
      for (const pr of prs) {
        const m = await codehost.mergeable(pr.repo, pr.number, verified?.heads[pr.repo]);
        all &&= m.ok;
        say(`${pr.repo}#${pr.number}: ${m.ok ? 'both keys present' : `not mergeable: ${m.reasons.join('; ')}`}`);
      }
      say(all ? 'PR set is mergeable. Merge all, in the order listed in the PRs.' : 'PR set is not mergeable. It is all or nothing.');
      return all ? 0 : 1;
    }

    case 'sealed': {
      const sub = args.positional[0];
      const repo = args.positional[1];
      if (sub === 'list') {
        const rows = listSealed(ctx, repo);
        if (rows.length === 0) say('No hidden cases or drafts yet. Draft some with: factory discover <repo>');
        for (const r of rows) {
          const d = r.drafts;
          say(`${r.repo}: ${r.live} live case${r.live === 1 ? '' : 's'}${d ? `, ${d.total} draft${d.total === 1 ? '' : 's'} waiting (${d.passes} pass on the current code, ${d.didNotPass} did not pass, ${d.didNotRun} not checked)` : ''}`);
        }
        return 0;
      }
      if (!repo) throw new Error('usage: factory sealed list [repo] | draft <repo> | show <repo> | approve <repo> [--case N,N] [--force] | reject <repo> [--case N,N]');
      if (sub === 'draft') {
        say(await sealedDraftSummary(ctx, makeRunner(ctx, runnerSpec, `sealed-${repo}`), repo));
        return 0;
      }
      if (sub === 'show') {
        say(showSealed(ctx, repo));
        return 0;
      }
      if (sub === 'approve') {
        const r = approveSealed(ctx, repo, { cases: caseList(args), force: args.flags.force !== undefined });
        for (const m of r.moved) say(`approved ${m.id}: ${m.file} is now a live hidden case${m.forced ? ' (it did not pass on the current code; approved with --force)' : m.base === 'did-not-run' ? ' (it could not be checked on the current code)' : ''}`);
        for (const x of r.refused) say(`kept ${x.id} as a draft: ${x.reason}`);
        say(`${r.moved.length} approved, ${r.refused.length} kept as drafts. Run \`factory doctor\` to see the live count.`);
        return r.refused.length > 0 && r.moved.length === 0 ? 1 : 0;
      }
      if (sub === 'reject') {
        const r = rejectSealed(ctx, repo, { cases: caseList(args) });
        say(`rejected ${r.removed.length} draft${r.removed.length === 1 ? '' : 's'}: ${r.removed.join(', ') || 'none'}`);
        return 0;
      }
      throw new Error(`unknown sealed command "${sub ?? ''}". Use list, draft, show, approve or reject.`);
    }

    case 'discover': {
      const repo = args.positional[0];
      if (!repo) throw new Error('usage: discover <repo> [--out dir]');
      const outFlag = str(args.flags.out);
      const proposalFile = str(args.flags.proposal);
      // --proposal checks a proposal that was written elsewhere (by a person or another agent) with the same checks.
      const runner = proposalFile ? new FakeRunner({ plan: {}, patches: {}, proposal: JSON.parse(readFileSync(resolve(proposalFile), 'utf8')) as unknown }) : makeRunner(ctx, runnerSpec, `discover-${repo}`);
      const r = await discover(ctx, runner, repo, outFlag ? resolve(outFlag) : undefined);
      say(`${r.accepted ? 'ACCEPTED' : 'REJECTED'}: proposal for ${repo}, $${r.costUsd.toFixed(2)} spent${r.routes !== undefined ? `, app has ${r.routes} routes` : ''}`);
      if (r.journeys) say(`  journeys on the base commit: ${r.journeys.filter((j) => j.passed).length} of ${r.journeys.length} passed`);
      for (const p of r.problems.slice(0, 20)) say(`  problem: ${p}`);
      for (const u of r.unsure) say(`  the agent is unsure: ${u}`);
      // Hidden cases are drafted by a separate agent step into a quarantine nothing runs. A canned proposal (--proposal) has no agent to ask.
      if (!proposalFile && !args.flags['no-sealed-draft'] && ctx.serviceMap.repos[repo]?.stack) {
        say(await sealedDraftSummary(ctx, runner, repo));
      }
      say(`proposal files: ${join(r.dir, 'proposal')}`);
      say(`Nothing was installed. Review the files, then copy them to verification/profiles/${repo}/ and the journeys to verification/journeys/.`);
      return r.accepted ? 0 : 1;
    }

    case 'acceptance': {
      const [sub, ticket] = args.positional;
      if (!ticket || (sub !== 'new' && sub !== 'check')) throw new Error('usage: factory acceptance new <TICKET> [--from-explore] | factory acceptance check <TICKET>');
      if (sub === 'check') {
        const r = checkAcceptance(ctx, ticket);
        say(`${ticket}: ${r.cases} case(s)${r.overlays.length ? `, overlay tests for ${r.overlays.join(', ')}` : ''} in ${r.dir}`);
        for (const p of r.problems) say(`  problem: ${p}`);
        for (const w of r.warnings) say(`  warning: ${w}`);
        say(r.problems.length === 0 ? 'Nothing was run. The plane will read these cases.' : 'Nothing was run. Fix the problems above; the plane cannot use these cases as they are.');
        return r.problems.length === 0 ? 0 : 1;
      }
      const services = [...new Set(Object.values(ctx.serviceMap.repos).flatMap((r) => [r.service, ...r.targets]))];
      let candidates: { heading: string; lines: string[] }[] | undefined;
      if (args.flags['from-explore']) {
        const tracker = makeTracker(ctx, join(ctx.paths.workspace, 'tickets'));
        const t = await tracker.get(ticket);
        const dbFile = join(ctx.paths.state, 'events.db');
        const rec = existsSync(dbFile) ? new EventLog(dbFile).get<Explored>(exploreKey(ticket, t)) : undefined;
        if (!rec) throw new Error(`${ticket} has not been explored at its current text; run \`factory explore ${ticket}\` first (or leave out --from-explore)`);
        const x = rec.payload;
        candidates = [
          { heading: `What the explorer concluded (${x.tag})`, lines: [x.reason] },
          { heading: 'Places a change would touch', lines: x.blastRadius },
          { heading: 'Things it checked in the code', lines: x.evidence.map((e) => `${e.held ? 'the code agrees' : 'the code does NOT agree'}: ${e.claim} (${e.repo}/${e.file}${e.line ? `:${e.line}` : ''})`) },
          { heading: 'Questions it left open (a case could settle each)', lines: x.openQuestions },
        ].filter((c) => c.lines.length > 0);
      }
      const made = scaffoldAcceptance({ workspace: ctx.paths.workspace, ticket, services, repos: Object.keys(ctx.serviceMap.repos), ...(candidates ? { candidates } : {}) });
      for (const f of made) say(`wrote ${f}`);
      say(`These are templates, not cases: the plane reads only .json files. Copy 001.json.example to 001.json, fill it in with invented values, then: factory acceptance check ${ticket}`);
      return 0;
    }

    case 'feature-ready': {
      const ticket = args.positional[0];
      if (!ticket) throw new Error('usage: factory feature-ready <TICKET>');
      let found: { title: string; description: string; kind: string } | undefined;
      let tk: Awaited<ReturnType<ReturnType<typeof makeTracker>['get']>> | undefined;
      try {
        tk = await makeTracker(ctx, join(ctx.paths.workspace, 'tickets')).get(ticket);
        found = { title: tk.title, description: tk.description, kind: tk.kind };
      } catch {
        found = undefined;
      }
      const dbFile = join(ctx.paths.state, 'events.db');
      const log = existsSync(dbFile) ? new EventLog(dbFile) : undefined;
      const pastSpendUsd = log ? [...rebuild(log).values()].map((st) => st.spendUsd) : [];
      const explored = tk && log ? log.get<Explored>(exploreKey(ticket, tk))?.payload.tag : undefined;
      const lines = featureReady({ ctx, ticket, ...(found ? { found } : {}), pastSpendUsd, ...(explored ? { explored } : {}) });
      for (const l of lines) say(`${l.ok ? 'ok     ' : 'PROBLEM'} ${l.label.padEnd(24)} ${l.detail}`);
      const bad = lines.filter((l) => !l.ok).length;
      say(bad === 0 ? `Ready. Run it with: factory run ${ticket}` : `${bad} thing(s) to fix before running ${ticket}. Nothing was run and nothing was changed.`);
      return bad === 0 ? 0 : 1;
    }

    case 'explore': {
      if (args.positional.length === 0) throw new Error('usage: factory explore <TICKET-ID...>');
      const ticketsDir = join(ctx.paths.root, 'fixtures', 'tickets');
      const wired = wire(ctx, makeRunner(ctx, runnerSpec, `explore-${args.positional[0]}`), { ticketsDir, plane });
      const out = await exploreTickets(wired, args.positional);
      for (const r of out.results) {
        say(`${r.ticket}: ${r.tag}${r.asked !== r.tag ? ` (the explorer said ${r.asked})` : ''}${r.duplicateOf ? `, duplicate of ${r.duplicateOf}` : ''}. ${r.reason}`);
        for (const n of r.notes) say(`  note: ${n}`);
      }
      if (out.reused.length > 0) say(`Already explored at their current text, no agent run: ${out.reused.join(', ')}`);
      for (const p of out.problems) say(`  problem: ${p}`);
      say(`$${out.costUsd.toFixed(2)} spent. Each ticket got one comment. Nothing was changed, closed or started.`);
      return out.problems.length === 0 ? 0 : 1;
    }

    case 'maintain': {
      const repo = args.positional[0];
      if (!repo) throw new Error('usage: maintain <repo> [--out dir]');
      const outFlag = str(args.flags.out);
      const m = await maintain(ctx, repo, outFlag ? resolve(outFlag) : undefined);
      say(`${m.outcome.toUpperCase()}: ${repo} at ${m.sha.slice(0, 12)}${m.blockedBecause ? ` (${m.blockedBecause})` : ''}`);
      say(`  journeys: ${m.journeys.filter((j) => j.passed).length} of ${m.journeys.length} pass; new routes: ${m.newRoutes.length}; gone routes: ${m.goneRoutes.length}`);
      for (const j of m.journeys.filter((x) => !x.passed)) say(`  FAIL ${j.file}: ${j.failures.slice(0, 2).join('; ')}`);
      say(`report: ${join(m.dir, 'maintain.md')}`);
      return m.outcome === 'blocked' ? 1 : 0;
    }

    case 'scan': {
      const repo = args.positional[0];
      if (!repo) throw new Error('usage: factory scan <repo> [--json] [--osv] [--github-alerts]');
      const cfg = ctx.serviceMap.repos[repo];
      const token = process.env.GITHUB_TOKEN;
      const sources = {
        osv: args.flags.osv === true || cfg?.scan?.osv === true,
        githubAlerts: args.flags['github-alerts'] === true,
        slug: cfg?.github,
        alertsApi: token ? new JsonApi('GitHub', 'https://api.github.com', { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'software-factory' }) : null,
      };
      const report = await scanDefaultBranch(ctx, repo, async (dir) => addSources(await scanOne(ctx, repo, dir), dir, sources));
      if (args.flags.json === true) say(JSON.stringify(scanJson(report), null, 2));
      else for (const line of renderScan(report)) say(line);
      // 0 when every part of the repo was scanned (advisories or not); 1 when any part could not be.
      return scanComplete(report) ? 0 : 1;
    }

    case 'selftest': {
      const results = await selftest({ only: args.positional, useCache: plane.useCache, onProgress: say });
      say();
      for (const r of results) say(`${r.ok ? ' ok ' : 'FAIL'}  ${r.name} (${r.seconds}s): ${r.proves}${r.ok ? '' : `\n        ${r.problems.join('\n        ')}`}`);
      const failed = results.filter((r) => !r.ok).length;
      say();
      say(failed ? `${failed} of ${results.length} scenario(s) failed. Do not trust the gate until they pass.` : `All ${results.length} scenario(s) passed.`);
      return failed ? 1 : 0;
    }

    case 'backtest': {
      const only = str(args.flags.only);
      // Cases belong to a workspace: use its own backtest/cases.yaml when it has one, or an explicit --cases file.
      const ownCases = join(ctx.paths.workspace, 'backtest', 'cases.yaml');
      const casesFile = str(args.flags.cases) ?? (existsSync(ownCases) ? ownCases : undefined);
      const cases = loadCases(ctx.paths.root, casesFile ? resolve(casesFile) : undefined).filter((c) => !only || c.id === only);
      if (cases.length === 0) throw new Error('no backtest cases selected; see backtest/cases.yaml');
      const reports: CaseReport[] = [];
      for (const c of cases) {
        say(`== ${c.id} with runner ${runnerSpec}`);
        reports.push(await runCase(ctx, c, (caseCtx, bc) => makeRunner(caseCtx, runnerSpec, TicketSchema.parse(JSON.parse(readFileSync(resolve(ctx.paths.root, bc.ticket), 'utf8'))).id), say));
      }
      const file = writeReport(ctx, reports);
      say();
      say(renderReport(reports));
      say(`Report written to ${file}`);
      return reports.some((r) => r.outcome === 'error' || r.suspectedFalseGreen) ? 1 : 0;
    }

    case 'component': {
      const [sub, file] = args.positional;
      if (sub !== 'new' || !file) throw new Error('usage: factory component new <spec.yaml>');
      for (const n of (await createComponent(ctx, file)).notes) say(n);
      return 0;
    }

    case 'campaign': {
      const store = new CampaignStore(join(ctx.paths.state, 'campaigns'));
      // Repos that give a rehearsal command: a step marked `rehearse` needs one, and the lint says so when it is missing.
      const rehearsable = new Set(Object.entries(ctx.serviceMap.repos).filter(([, r]) => r.commands.rehearse).map(([n]) => n));
      const [sub, id, ...rest] = args.positional;
      const load = (): CampaignState => {
        if (!id) throw new Error(`usage: factory campaign ${sub} <id>`);
        const s = store.get(id);
        if (!s) throw new Error(`no campaign ${id}`);
        return s;
      };
      const printChecks = (rs: CheckResult[]): boolean => {
        for (const r of rs) say(`  ${r.ok ? 'holds' : 'FAILS'}  ${r.repo}: ${r.name}${r.ok ? '' : ` (${r.detail})`}`);
        return rs.every((r) => r.ok);
      };
      if (!sub || sub === 'list') {
        const all = store.list();
        if (all.length === 0) say('No campaigns.');
        for (const s of all) say(campaignRender(s));
        return 0;
      }
      if (sub === 'show') {
        const shown = load();
        say(campaignRender(shown));
        for (const l of renderLint(lintCampaign(shown.campaign, { rehearsable }))) say(`  ${l}`);
        return 0;
      }
      if (sub === 'new') {
        if (!id) throw new Error('usage: factory campaign new <campaign.yaml|json>');
        const file = resolve(id);
        const raw = file.endsWith('.json') ? JSON.parse(readFileSync(file, 'utf8')) : parseYaml(readFileSync(file, 'utf8'));
        const c = CampaignSchema.parse(raw);
        for (const r of c.repos) if (!ctx.serviceMap.repos[r]) throw new Error(`the campaign names ${r}, which is not in the service map`);
        if (store.get(c.id)) throw new Error(`campaign ${c.id} already exists`);
        store.save(newCampaign(c));
        say(`Drafted ${c.id} with ${c.steps.length} step(s). Read it with \`factory campaign show ${c.id}\`, then approve it.`);
        for (const l of renderLint(lintCampaign(c, { rehearsable }))) say(l);
        return 0;
      }
      const s = load();
      if (sub === 'check') {
        say('Invariants:');
        const a = printChecks(await runChecks(ctx, s.campaign, 'invariants', (l) => say(`  ${l}`)));
        say('Done checks:');
        const b = printChecks(await runChecks(ctx, s.campaign, 'doneChecks', (l) => say(`  ${l}`)));
        return a && b ? 0 : 1;
      }
      if (sub === 'approve' || sub === 'advance') {
        // A plan with structural problems is refused before anything is run (the engine checks again).
        if (sub === 'approve') {
          const { problems } = lintCampaign(s.campaign, { rehearsable });
          if (problems.length > 0 && !args.flags.force) throw new Error(`campaign ${s.campaign.id} has problems the owner should read first:\n${problems.map((p) => `- ${p}`).join('\n')}\nFix the plan, or approve with --force if you know why they are fine.`);
        }
        // The invariants must hold on the default branch before the campaign starts and before each step is accepted.
        say(`Checking the invariants first (${s.campaign.invariants.length}).`);
        const ok = printChecks(await runChecks(ctx, s.campaign, 'invariants', (l) => say(`  ${l}`)));
        if (!ok && !args.flags.force) throw new Error('an invariant does not hold. Fix that first, or pass --force if you know why it is failing.');
        if (sub === 'approve') campaignApprove(s, { force: Boolean(args.flags.force), rehearsable });
        else {
          // A step marked for rehearsal is rehearsed on the synthetic seed before it is accepted.
          const cur = currentStep(s);
          if (cur >= 0 && needsRehearsal(s, cur) && s.steps[cur]!.status === 'in-review') {
            say(`Rehearsing step ${cur + 1} on the synthetic seed.`);
            recordRehearsal(s, cur, await rehearseStep(ctx, s.campaign, cur, (l) => say(`  ${l}`)));
            say(`  ${s.steps[cur]!.rehearsal!.ok ? 'passed' : `failed: ${s.steps[cur]!.rehearsal!.detail}`}`);
          }
          say(`Step ${campaignAccept(s) + 1} accepted.`);
        }
      } else if (sub === 'rehearse') {
        const cur = currentStep(s);
        if (cur < 0 || !s.campaign.steps[cur]!.rehearse) throw new Error(`campaign ${s.campaign.id} has no current step marked for rehearsal`);
        say(`Rehearsing step ${cur + 1} ("${s.campaign.steps[cur]!.title}") on the synthetic seed, with no network.`);
        recordRehearsal(s, cur, await rehearseStep(ctx, s.campaign, cur, (l) => say(`  ${l}`)));
        say(s.steps[cur]!.rehearsal!.ok ? 'The rehearsal passed.' : `The rehearsal failed: ${s.steps[cur]!.rehearsal!.detail}`);
      } else if (sub === 'pause') pauseCampaign(s, rest.join(' ') || 'paused by the owner');
      else if (sub === 'resume') campaignResume(s);
      else if (sub === 'redo') campaignRedo(s);
      else if (sub === 'abort') campaignAbort(s, rest.join(' ') || 'aborted by the owner');
      else if (sub === 'done-by-hand') campaignDoneByHand(s);
      else throw new Error(`unknown campaign command "${sub}"`);
      // `done-by-hand` and `resume` leave the campaign paused or running; the service picks it up on its next round.
      if (sub === 'done-by-hand' && s.status === 'paused') s.status = 'running';
      store.save(s);
      say(campaignRender(s));
      return 0;
    }

    case 'ticket': {
      if (args.positional[0] !== 'new' || !args.positional[1]) throw new Error('usage: factory ticket new <ticket.json> [--project KEY]');
      if (ctx.config.adapters.tracker !== 'jira' || !ctx.config.adapters.jiraBaseUrl) throw new Error('ticket new writes to Jira: set adapters.tracker: jira and adapters.jiraBaseUrl');
      const project = str(args.flags.project) ?? ctx.config.adapters.jiraProject;
      if (!project) throw new Error('name the Jira project: --project KEY, or adapters.jiraProject');
      const email = secret('JIRA_EMAIL');
      const token = secret('JIRA_API_TOKEN');
      if (!email || !token) throw new Error('JIRA_EMAIL and JIRA_API_TOKEN are needed (factory secrets set NAME)');
      const t = validateTicket(JSON.parse(readFileSync(resolve(args.positional[1]), 'utf8')) as Partial<NewTicket>);
      const api = new JsonApi('Jira', ctx.config.adapters.jiraBaseUrl, { authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`, accept: 'application/json', 'content-type': 'application/json' });
      const key = await createIssue(api, project, t);
      say(`Created ${key}: ${ctx.config.adapters.jiraBaseUrl}/browse/${key}`);
      say(`Labels: ${(t.labels ?? []).join(', ') || '(none)'}. Run it with: factory run ${key}`);
      return 0;
    }

    case 'add':
    case 'onboard': {
      let target = args.positional[0];
      if (command === 'add') {
        // One step: clone (owner/name), look at it, run its checks in a container and add it to the service map.
        if (!target) throw new Error('usage: factory add <path-to-repo | owner/name> [--name N] [--no-check]');
        if (/^[\w.-]+\/[\w.-]+$/.test(target) && !existsSync(resolve(target))) {
          const dest = join(ctx.paths.workspace, 'repos', target.split('/')[1]!);
          if (!existsSync(dest)) {
            mkdirSync(dirname(dest), { recursive: true });
            const cl = spawnSync('gh', ['repo', 'clone', target, dest], { encoding: 'utf8' });
            if (cl.status !== 0) throw new Error(`could not clone ${target}: ${(cl.stderr || cl.stdout).trim().split('\n').slice(-2).join(' ')}`);
          }
          target = dest;
        }
        if (!args.flags['no-check']) args.flags.check = true;
        args.flags.write = true;
      }
      if (!target) throw new Error('usage: factory onboard <repo-path> [--name N] [--check] [--write]');
      return onboardRepo(ctx, { target, name: str(args.flags.name), check: Boolean(args.flags.check), write: Boolean(args.flags.write), force: Boolean(args.flags.force), command: command === 'add' ? 'add' : 'onboard' }, say);
    }

    case 'serve': {
      const dirs = args.multi.workspace?.length ? args.multi.workspace.map((d) => resolve(d)) : [ctx.paths.workspace];
      const hooks = (): ServiceHooks => ({
        wire: (cc, id) => wire(cc, makeRunner(cc, str(args.flags.runner) ?? cc.config.service.runner, id), { ticketsDir: join(cc.paths.workspace, 'tickets'), plane }),
        runTicket,
        maintain,
        say,
      });
      const releases: (() => void)[] = [];
      const services: Service[] = [];
      const claimed = new Set<string>();
      try {
        for (const d of dirs) {
          const c = d === ctx.paths.workspace ? ctx : loadContext({ workspace: d });
          // The same workspace named twice (a symlink, a trailing slash, repeated --workspace) is served once: two Service objects on
          // one state folder would each queue the other's running jobs again.
          const key = canonicalDir(c.paths.state);
          if (claimed.has(key)) {
            say(`${d} is the same workspace as one already listed; serving it once`);
            continue;
          }
          claimed.add(key);
          // Before the Service exists: its start-up queues "running" jobs again, which is only safe if nobody else is running them.
          releases.push(acquireServiceLock(c.paths.state));
          services.push(new Service(c, hooks()));
        }
      } catch (err) {
        for (const release of releases) release();
        throw err;
      }
      say(`Serving ${services.length} workspace(s). Halt with \`factory halt\`; stop with Ctrl-C.`);
      const servers = [];
      for (const svc of services) {
        const w = svc.ctx.config.service.webhook;
        if (!w || args.flags.once) continue;
        const key = secret(w.secret);
        if (!key) throw new Error(`service.webhook is set but ${w.secret} is not in the environment or keychain (factory secrets set ${w.secret})`);
        servers.push(await startWebhook({ port: w.port, bind: w.bind, secret: key, inboxDir: join(svc.ctx.paths.workspace, 'inbox'), onJira: () => { svc.pollBacklogNow = true; }, maxPerMinute: w.maxPerMinute, say }));
        say(`webhook listening on ${w.bind}:${w.port} for ${svc.ctx.paths.workspace}`);
      }
      await serveLoop(services, { once: !!args.flags.once, say });
      for (const s of servers) s.close();
      for (const svc of services) svc.close();
      for (const release of releases) release();
      return 0;
    }

    case 'queue': {
      const queue = new Queue(join(ctx.paths.state, 'queue.db'));
      const [sub, a, ...rest] = args.positional;
      if (sub === 'add') {
        if (!a) throw new Error('usage: factory queue add <TICKET-ID>');
        const r = queue.enqueue({ kind: 'ticket', target: a, source: 'human', dedupeKey: `ticket:${a}` });
        say(r.created ? `queued job ${r.id}` : `not queued: ${r.reason}`);
      } else if (sub === 'maintain') {
        if (!a || !ctx.serviceMap.repos[a]) throw new Error('usage: factory queue maintain <repo>');
        const r = queue.enqueue({ kind: 'maintain', target: a, source: 'human', dedupeKey: `maintain:${a}` });
        say(r.created ? `queued job ${r.id}` : `not queued: ${r.reason}`);
      } else if (sub === 'approve' || sub === 'reject' || sub === 'release') {
        if (!a || Number.isNaN(Number(a))) throw new Error(`usage: factory queue ${sub} <job-id>`);
        if (sub === 'approve') queue.approve(Number(a));
        else if (sub === 'reject') queue.reject(Number(a), rest.join(' '));
        else queue.set(Number(a), 'queued', 'released by a person');
        say(`job ${a}: ${queue.get(Number(a))?.status}`);
      } else if (sub) throw new Error(`unknown queue command "${sub}"`);
      const jobs = queue.list();
      if (jobs.length === 0) say('The queue is empty.');
      for (const j of jobs) say(`${String(j.id).padStart(3)} ${j.status.padEnd(16)} ${j.kind.padEnd(8)} ${j.target.padEnd(14)} ${j.source.padEnd(5)} attempts ${j.attempts}${j.note ? `  ${j.note.slice(0, 100)}` : ''}${j.status === 'pending-approval' && j.data.from ? `  (${String(j.data.from)})` : ''}`);
      return 0;
    }

    case 'answer': {
      const [id, ...words] = args.positional;
      if (!id || words.length === 0) throw new Error('usage: factory answer <TICKET-ID> <text>');
      if (ctx.config.adapters.tracker !== 'file') throw new Error('With Jira, answer by commenting on the ticket; the service reads new comments.');
      new FileTracker(join(ctx.paths.workspace, 'tickets'), ctx.paths.state).addReply(id, words.join(' '));
      say(`Answer recorded for ${id}. The service picks it up on its next round and plans the ticket again.`);
      return 0;
    }

    case 'halt': {
      const file = halt(args.flags.all ? factoryHome() : ctx.paths.state, args.positional.join(' ') || 'halted by a person');
      say(`Halted: ${file}. New jobs stop; a running ticket stops at its next checkpoint. \`factory unhalt${args.flags.all ? ' --all' : ''}\` lifts it.`);
      return 0;
    }

    case 'unhalt': {
      say(unhalt(args.flags.all ? factoryHome() : ctx.paths.state) ? 'Halt removed.' : 'Nothing was halted.');
      return 0;
    }

    case 'memory': {
      const memory = new Memory(ctx.paths.state, ctx.paths.workspace);
      const sub = args.positional[0] === 'list' || args.positional[0] === 'prune' ? args.positional[0] : undefined;
      if (sub === 'list') {
        const which = args.positional[1] ? [args.positional[1]] : Object.keys(ctx.serviceMap.repos);
        let n = 0;
        for (const r of which) {
          for (const e of memory.noteEntries(r)) {
            n++;
            say(`${r}: ${e.line.replace(/^- /, '')}${e.expired ? '   <- expired, agents no longer see it' : ''}`);
          }
        }
        if (n === 0) say('(no notes)');
        return 0;
      }
      if (sub === 'prune') {
        const days = Number(str(args.flags['proposal-days']) ?? 60);
        if (!Number.isFinite(days) || days < 0) throw new Error('--proposal-days must be a number of days');
        const found = memory.prune(Object.keys(ctx.serviceMap.repos), { proposalDays: days, apply: !!args.flags.apply });
        for (const n of found.notes) say(`expired note (${n.repo}, ${n.expires}): ${n.line.replace(/^- /, '')}`);
        for (const p of found.proposals) say(`old proposal (${p.repo}): ${p.line.replace(/^- /, '').slice(0, 140)}`);
        say(`${found.notes.length} expired note(s), ${found.proposals.length} proposal(s) older than ${days} days${args.flags.apply ? ' removed (notes are kept in memory/pruned/)' : '. Nothing changed; add --apply to remove them.'}`);
        return 0;
      }
      const repo = args.positional[0];
      const repos = repo ? [repo] : Object.keys(ctx.serviceMap.repos);
      for (const r of repos) say(memory.notes(r) || `(no notes for ${r})`);
      const outcomes = memory.outcomes(repo ? { repo } : {});
      say(`\n${outcomes.length} recorded ticket(s)`);
      for (const o of outcomes.slice(-10)) say(`  ${o.ticket} (${o.kind}) ${o.outcome}${o.gate ? ` gate ${o.gate}` : ''}${o.repro ? ` repro ${o.repro}` : ''} - ${o.title}`);
      return 0;
    }

    case 'remember': {
      const [repo, ...words] = args.positional;
      if (!repo || words.length === 0) throw new Error('usage: factory remember <repo> <text>');
      if (!ctx.serviceMap.repos[repo]) throw new Error(`unknown repo: ${repo}`);
      const expires = str(args.flags.expires);
      say(`added to ${new Memory(ctx.paths.state, ctx.paths.workspace).addNote(repo, words.join(' '), { expires, owner: str(args.flags.owner) })}\nReview and commit it in the workspace repo; agents will read it from the next run.`);
      return 0;
    }

    case 'knowledge': {
      const repos = args.positional[0] ? [args.positional[0]] : Object.keys(ctx.serviceMap.repos);
      for (const r of repos) {
        if (!ctx.serviceMap.repos[r]) throw new Error(`unknown repo: ${r}`);
        const k = refreshKnowledge(ctx, r);
        say(`${r}: ${k.changed ? 'wrote' : 'already up to date,'} ${k.file}`);
      }
      say('Review and commit it in the workspace repo; agents read it from the next run.');
      return 0;
    }

    case 'backup': {
      const out = str(args.flags.out) ? resolve(str(args.flags.out)!) : backupDir(ctx);
      const { file, manifest } = await createBackup(ctx.paths.state, out, new Date(), { workspaceDir: ctx.paths.workspace });
      say(`${file}\n${manifest.files.length} file(s), ${manifest.files.reduce((n, f) => n + f.bytes, 0)} bytes, checksums in the manifest. No credentials are included.\nLeft out: ${(manifest.omits ?? []).join('; ')}.`);
      return 0;
    }

    case 'restore': {
      const archive = args.positional[0];
      if (!archive) throw new Error('usage: factory restore <archive> [--force]');
      const pid = runningServe(ctx.paths.state);
      if (pid) throw new Error(`serve (pid ${pid}) is running on this workspace; stop it before restoring`);
      const r = restoreBackup(resolve(archive), ctx.paths.state, { force: !!args.flags.force, workspaceDir: ctx.paths.workspace });
      say(`restored ${r.restored.join(', ')} into ${ctx.paths.state}${r.movedTo ? `\nwhat was there is in ${r.movedTo}` : ''}${r.workspaceMemoryAt ? `\nthe workspace's memory notes are in ${r.workspaceMemoryAt}` : ''}`);
      say(r.resumable ? 'This archive holds what a ticket in flight needs, so jobs that were running will continue.' : `HISTORY ONLY: this archive is from before backups kept the patch blobs and evidence. The log and queue are back, but a ticket that was in flight cannot continue from it; ${r.quarantined} running job(s) were held for you. Release one with factory queue release <id> to start it over.`);
      return 0;
    }

    case 'mcp': {
      const sub = args.positional[0] ?? 'list';
      const registry = loadRegistry(ctx.paths.workspace);
      if (sub === 'list') {
        if (!registry.exists) say(`No MCP servers: ${registry.file} does not exist. See mcp/README.md.`);
        const where = whereSecrets(process.env, defaultKeychain(), configuredSources());
        for (const s of registry.servers) {
          say(`${s.name.padEnd(18)} ${s.status.padEnd(9)} ${s.transport}  ${s.transport === 'http' ? s.allowedHosts.join(',') : s.command}`);
          say(`  ${s.purpose}`);
          say(`  tools: ${s.tools.map((t) => t.name).join(', ') || '(none)'}; scrub: ${s.scrub.join(', ')}; roles: ${s.roles.join(', ')}; at most ${s.maxCallsPerTicket} calls per ticket`);
          say(`  token: ${s.tokenSecret ? `${s.tokenSecret} (${where[s.tokenSecret] === '-' ? 'not set' : 'set'})` : 'none'}; used for: ${[...s.usedFor.labels.map((l) => `label ${l}`), ...s.usedFor.kinds.map((k) => `kind ${k}`)].join(', ')}`);
        }
        for (const p of registry.problems) say(`PROBLEM ${p}`);
        return registry.problems.length === 0 ? 0 : 1;
      }
      if (sub === 'check') {
        const name = args.positional[1];
        const broker = new McpBroker({ registry, log: new EventLog(':memory:'), stateDir: ctx.paths.state, secret: (n) => secret(n) });
        let bad = registry.problems.length;
        for (const p of registry.problems) say(`PROBLEM ${p}`);
        const targets = registry.servers.filter((s) => !name || s.name === name);
        if (name && targets.length === 0) throw new Error(`no server named ${name} in ${registry.file}`);
        for (const s of targets) {
          const r = await broker.check(s.name);
          if (s.status !== 'approved') say(`skipped  ${s.name}: ${s.status}, so it is not contacted; the entry is valid`);
          else if (r.ok) say(`ok       ${s.name}: it advertises ${r.advertised.length} tool(s), and every allowlisted tool is there and read-only`);
          else {
            bad++;
            for (const p of r.problems) say(`PROBLEM  ${s.name}: ${p}`);
          }
        }
        return bad === 0 ? 0 : 1;
      }
      throw new Error('usage: factory mcp list | check [name]');
    }

    case 'secrets': {
      const [sub, name] = args.positional;
      const kc = defaultKeychain();
      if (sub === 'list' || !sub) {
        const where = whereSecrets(process.env, kc, configuredSources());
        for (const n of KNOWN_SECRETS) say(`${n.padEnd(24)} ${where[n]}`);
        return 0;
      }
      if (!name || !isKnown(name)) throw new Error(`usage: factory secrets set|remove <NAME>; names: ${KNOWN_SECRETS.join(', ')}`);
      if (sub === 'remove') {
        say(kc.remove(name) ? `removed ${name} from the keychain` : `${name} was not in the keychain`);
        return 0;
      }
      if (sub !== 'set') throw new Error('usage: factory secrets list | set <NAME> | remove <NAME>');
      // The value is read from standard input (a prompt on a terminal), never from an argument, so it stays out of the process list and shell history.
      const value = process.stdin.isTTY ? (await prompt(`${name}: `)).trim() : readFileSync(0, 'utf8').trim();
      kc.set(name, value);
      say(`stored ${name} in the keychain (service "factory")`);
      return 0;
    }

    case 'service': {
      const [sub] = args.positional;
      if (sub !== 'print-unit') throw new Error('usage: factory service print-unit --platform launchd|systemd');
      const platform = str(args.flags.platform);
      if (platform !== 'launchd' && platform !== 'systemd') throw new Error('usage: factory service print-unit --platform launchd|systemd');
      if (ctx.paths.workspace === DEMO_WORKSPACE) throw new Error('name the workspace the unit is for: set FACTORY_WORKSPACE or pass --workspace <dir>');
      // Printed only. Nothing is installed, loaded or written: the owner reads it, saves it and loads it.
      process.stdout.write(renderUnit({ platform, workspace: ctx.paths.workspace, engineRoot: ctx.paths.root, nodePath: stableNodePath(process.execPath), home: factoryHome(), locations: locationEnv(process.env), user: process.env.USER && process.env.USER !== 'root' ? process.env.USER : undefined }));
      return 0;
    }

    case 'health': {
      const file = join(ctx.paths.state, 'service.json');
      const status = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as { at?: string; pid?: number; state?: string }) : null;
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const h = judgeHealth(status, Date.now(), ctx.config.service.alerts.stallSeconds, alive);
      say(h.ok ? `ok: the service wrote its status at ${status!.at} (state "${status!.state}")` : `PROBLEM: ${h.problem}`);
      for (const line of renderHealthExtras(collectHealthExtras(ctx))) say(line);
      if (!h.ok && args.flags.alert) {
        const sent = await new Alerter(ctx.paths.state, ctx.config.service.alerts).send({ key: 'service-unhealthy', title: 'Factory: the service is not healthy', body: h.problem ?? '' });
        say(sent.skipped ? `no alert sent: ${sent.skipped}` : `alert sent through: ${sent.sent.join(', ') || 'no channel worked (see alerts.log)'}`);
      }
      return h.ok ? 0 : 1;
    }

    case 'learn': {
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      try {
        const r = await learnFromReviews(log, makeCodeHost(ctx), ctx.paths.workspace);
        say(`Looked at ${r.checked} factory PR(s); ${r.proposed} new line(s) proposed${r.file ? ` (${r.file})` : ''}.`);
        for (const p of r.problems) say(`  ! ${p}`);
        if (r.proposed > 0) say('Agents do not read these. Turn the ones you agree with into rules with `factory remember <repo> "..."`.');
        return r.problems.length > 0 && r.checked === 0 ? 1 : 0;
      } finally {
        log.close();
      }
    }

    case 'retro': {
      const ticket = args.positional[0];
      if (!ticket) throw new Error('usage: factory retro <TICKET>');
      const log = new EventLog(join(ctx.paths.state, 'events.db'));
      try {
        if (log.all(ticket).length === 0) throw new Error(`no events for ${ticket}`);
        const retro = analyse({ ticket, log, stateDir: ctx.paths.state });
        const file = writeRetro(ctx.paths.workspace, retro);
        const mech = retro.findings.filter((f) => f.kind === 'mechanical').length;
        say(`${ticket}: ${retro.numbers.rounds} round(s), gate ${retro.numbers.finalGate}, $${retro.numbers.costUsd.toFixed(2)}. ${retro.findings.length} proposal(s): ${mech} mechanical, ${retro.findings.length - mech} judgement.`);
        say(`Written to ${file}. Agents do not read it. Turn a line you agree with into a rule with \`factory remember <repo> "..."\`, or into a check.`);
        return 0;
      } finally {
        log.close();
      }
    }

    case 'design': {
      const [sub, id, ...rest] = args.positional;
      if (!sub || !id || !['add', 'show'].includes(sub)) throw new Error('usage: factory design add <ticket> <image...> [--width N --height N] | factory design show <ticket>');
      if (sub === 'add') {
        if (rest.length === 0) throw new Error('give at least one image file');
        const w = args.flags.width ? Number(args.flags.width) : undefined;
        const h = args.flags.height ? Number(args.flags.height) : undefined;
        if ((w === undefined) !== (h === undefined)) throw new Error('give --width and --height together');
        const added = addImages(ctx.paths.workspace, id, rest, w && h ? { width: w, height: h } : undefined);
        for (const i of added) say(`added ${i.name} (${i.type}, ${i.bytes} bytes${i.size ? `, ${i.size.width}x${i.size.height}` : ''})`);
        return 0;
      }
      const ticket = await makeTracker(ctx, join(ctx.paths.workspace, 'tickets')).get(id);
      const b = loadBundle(ctx.paths.workspace, ticket);
      if (!b) {
        say(`${id}: no reference images, no acceptance criteria and no Figma links.`);
        return 0;
      }
      say(`${id}: ${b.images.length} image(s) at ${b.meta.viewport.width}x${b.meta.viewport.height}, ${b.criteria.length} acceptance criteria, ${b.figmaLinks.length} Figma link(s)`);
      for (const i of b.images) say(`  image ${i.name}${i.size ? ` ${i.size.width}x${i.size.height}` : ''}`);
      b.criteria.forEach((c, n) => say(`  ${n + 1}. ${c}`));
      for (const l of b.figmaLinks) say(`  figma (not fetched) ${l}`);
      return 0;
    }

    case 'playbooks': {
      if (args.flags.choices === true) {
        for (const line of renderChoices(choiceRows(new EventLog(join(ctx.paths.state, 'events.db'))))) say(line);
        return 0;
      }
      for (const p of listPlaybooks(ctx.paths.workspace)) say(`${p.name.padEnd(18)} ${p.status.padEnd(9)} ${p.source.padEnd(9)} ${p.status === 'reference' ? `not runnable yet: ${p.needs}` : `roles: ${p.roles.join(', ')}`}`);
      return 0;
    }

    case 'skills': {
      const dirs = dirsFor(ctx);
      if (args.positional[0] === 'lock') {
        const file = join(dirs.engine, 'skills.lock.json');
        const prev = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as SkillLock).sources : {};
        const vendor = args.positional[1];
        const sources = { ...prev };
        if (vendor) {
          // `factory skills lock pstack --commit <sha> --date <date>` moves one source to a new pinned commit; the others are untouched.
          const was = prev[vendor];
          const commit = str(args.flags.commit) ?? was?.commit;
          const repo = str(args.flags.repo) ?? was?.repo;
          const license = str(args.flags.license) ?? was?.license;
          if (!commit || !repo || !license) throw new Error('usage: factory skills lock <vendor> --commit <sha> [--date <date>] [--repo <url> --license <text>] (repo and licence are read from the existing lock when there is one)');
          sources[vendor] = { repo, commit, license, date: str(args.flags.date) ?? was?.date ?? '' };
        }
        const lock = writeLock(dirs.engine, sources);
        say(`Locked ${Object.keys(lock.files).length} vendored files from ${Object.keys(lock.sources).join(', ')}. Review the diff of skills.lock.json with the files it covers before you commit it.`);
        return 0;
      }
      const set = loadSkills(dirs);
      const on = ctx.config.agent.skills.enabled;
      say(`Agent skills are ${on ? 'ON' : 'off'} for this workspace (agent.skills.enabled). Only the investigator and the coder are offered any; the reviewer gets none.`);
      for (const s of [...set.skills].sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name) || a.roles.join().localeCompare(b.roles.join()))) {
        say(`  ok       ${s.name.padEnd(44)} ${s.source.padEnd(10)} ${s.roles.join('+').padEnd(20)} ${String(s.bytes).padStart(6)} B${s.ignored.length > 0 ? `   (not delivered: ${s.ignored.join(', ')})` : ''}`);
      }
      for (const p of set.problems) say(`  REFUSED  ${p.name.padEnd(44)} ${p.source.padEnd(10)} ${p.reason}`);
      say(set.lock.ok ? 'The vendored files match skills.lock.json.' : `LOCK: ${set.lock.problems.join('; ')}`);
      return set.problems.length === 0 && set.lock.ok ? 0 : 1;
    }

    case 'doctor': {
      let ok = printDoctor(await doctorBasics(ctx));
      if (args.flags.stack) ok = printDoctor(await doctorStack(ctx, 2, (l) => say(`  ${l}`))) && ok;
      if (args.flags.sandbox) ok = printDoctor(await doctorSandbox(ctx)) && ok;
      return ok ? 0 : 1;
    }

    case 'gc': {
      await new Sandbox(ctx).stopInfra();
      const stacks = await sweepStacks(0);
      const images = (await run('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}', '--filter', 'reference=factory-stack-*'])).stdout.split('\n').filter(Boolean);
      if (images.length) await run('docker', ['rmi', '-f', ...images]);
      await run('docker', ['volume', 'rm', '-f', 'factory-pnpm-store']);
      // What an agent browser leaves if a run was killed: its sidecar and the network it shared with the agent.
      const browsers = (await run('docker', ['ps', '-aq', '--filter', 'name=factory-browse-'])).stdout.split('\n').filter(Boolean);
      if (browsers.length) await run('docker', ['rm', '-f', '-v', ...browsers]);
      const browseNets = (await run('docker', ['network', 'ls', '--format', '{{.Name}}', '--filter', 'name=factory-browse-net-'])).stdout.split('\n').filter(Boolean);
      if (browseNets.length) await run('docker', ['network', 'rm', ...browseNets]);
      say(`Removed ${stacks.length} running stack(s), ${images.length} stack image(s), the package cache volume, and the sandbox proxies and networks.`);
      say('Docker build cache is shared with your other projects and was left alone; `docker builder prune` clears it.');
      return 0;
    }

    default:
      say(HELP);
      return command && command !== 'help' && command !== '--help' ? 1 : 0;
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`factory: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);

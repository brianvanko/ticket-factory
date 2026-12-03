import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { AgentRunner, RepoAt } from './agents/runner.js';
import { CHOICE_EVENT, resolveChoice, type ResolvedChoice } from './agents/playbook-choice.js';
import { listPlaybooks } from './agents/playbooks.js';
import { availableSkills } from './agents/skill-index.js';
import { BudgetExceeded, type Limits } from './budget/limits.js';
import type { Context } from './config.js';
import type { Ticket, Tracker } from './intake/tracker.js';
import type { EventLog } from './log/eventlog.js';
import { revision, revKey } from './log/revision.js';
import { rebuild } from './log/state.js';
import { newCampaign } from './campaign/engine.js';
import { CampaignStore } from './campaign/store.js';
import { lintCampaign, renderLint } from './campaign/lint.js';
import { Memory } from './memory/store.js';
import { mergeOrder, normalizePlan, waves } from './plan/dag.js';
import { verifyInputFrom } from './verify/request.js';
import { PlanSchema, type Plan } from './plan/schema.js';
import { VERIFICATION_CHECK, type CodeHost, type MergeIntent } from './prset/codehost.js';
import { reconcileSet } from './prset/reconcile.js';
import { Staging } from './prset/staging.js';
import { buildEvidence, dockerConverter, type Converter } from './prset/evidence-folder.js';
import { linksFromRecord, type EvidenceRecord } from './prset/evidence-links.js';
import type { EvidenceLinks } from './prset/evidence-section.js';
import { restoreTagName } from './prset/integrate.js';
import { fileChanges, prTitle, renderPrBody, renderTrackerComment, statusNote, type PrSetMember, type RenderInput } from './prset/render.js';
import { checkReview, type CheckedReview } from './review/reviewer.js';
import { MAX_FIXES, pickCandidate, repairNote, reviewFeedback, type Candidate } from './review/repair.js';
import { validatePatch } from './sandbox/patch-validate.js';
import { skippedNote } from './sandbox/capture.js';
import { getBlob as readBlob, putBlob } from './util/blobs.js';
import { parseCriteria } from './design/bundle.js';
import type { FigmaFetch } from './design/figma.js';
import type { McpAdapter } from './mcp/adapters.js';
import { requestNotes } from './mcp/requests.js';
import type { BuiltinAdapter } from './mcp/sources.js';
import type { McpFetch, McpSpawn } from './mcp/transport.js';
import { prepareTicketContext } from './ticket-context.js';
import { AgentNoteSchema, feedbackFor, type AgentNote, type EvidenceManifest } from './verify/evidence.js';
import type { Verifier } from './verify/verifier.js';

export interface Deps {
  ctx: Context;
  log: EventLog;
  tracker: Tracker;
  codehost: CodeHost;
  runner: AgentRunner;
  verifier: Verifier;
  limits: Limits;
  /** How long a worker may hold a ticket without renewing it. A crashed worker's ticket is free after this. */
  leaseTtlMs?: number;
  /** Where a proposed campaign is saved. Defaults to the workspace state. */
  campaigns?: CampaignStore;
  /** The kill switch: a reason when the factory has been halted. Checked at every checkpoint. */
  halted?: () => string | null;
  /** Waits between CI polls after an autonomous merge. Tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** Turns recordings into GIFs for the evidence folder. Defaults to ffmpeg in a container; tests pass a fake. */
  evidenceConverter?: Converter;
  /** Reading a Figma link: the token (default: FIGMA_TOKEN from the environment or keychain) and the fetch (default: the platform's). Tests pass fakes. */
  figma?: { token?: string; fetch?: FigmaFetch };
  /** MCP adapters and the means to reach their servers. Tests pass fakes; by default no adapter is enabled. */
  mcp?: { adapters?: McpAdapter[]; secret?: (name: string) => string | undefined; fetch?: McpFetch; spawn?: McpSpawn; builtins?: Record<string, BuiltinAdapter> };
}

const DEFAULT_LEASE_TTL_MS = 120_000;

export interface RunResult {
  ticket: string;
  outcome: 'prs-open' | 'gate-failed' | 'stopped' | 'needs-info' | 'campaign-drafted';
  reason?: string;
  evidence?: EvidenceManifest;
  prs: PrSetMember[];
  rounds: number;
  /** Autonomous merges into the integration branch, with the tag to restore from. */
  integrated?: { repo: string; mergedSha: string; restoreTag?: string }[];
  /** Revert PRs opened because a check failed after a merge. */
  reverts?: { repo: string; number: number }[];
  /** Why the PRs were left for a person instead of merged. */
  notIntegrated?: string[];
}

interface PatchRecord {
  repo: string;
  round: number;
  blob: string;
  files: string[];
  claims: AgentNote | null;
}

class Stop extends Error {}
/** The run no longer owns the ticket, or the kill switch is on. Nothing may carry on after this, whatever else has been done. */
class HeldLost extends Stop {}
/** A coder asked for outside data that needs the owner's yes. The question was recorded; the ticket parks like any needs-info. */
class NeedsApproval extends Stop {}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A patch blob, checked against its own hash (blobs are named by it). A changed blob stops the run instead of being used. */
function getBlob(stateDir: string, hash: string): string {
  try {
    return readBlob(stateDir, hash);
  } catch (err) {
    throw new Stop(`${err instanceof Error ? err.message : String(err)}; the log is the record, so the run stopped instead of using it`);
  }
}

/**
 * Drives one ticket from intake to a PR set. Every step is keyed in the event
 * log, so calling this again after a crash or a restart picks up where it left
 * off without repeating a side effect. Running and resuming are the same call.
 */
export async function runTicket(deps: Deps, ticketId: string): Promise<RunResult> {
  // One worker at a time per ticket. A second worker is turned away, not queued behind the first.
  const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const ttl = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  if (!deps.log.acquire(ticketId, owner, ttl)) {
    const held = deps.log.holder(ticketId);
    const until = held ? ` until ${new Date(held.expiresAt).toISOString()}` : '';
    return { ticket: ticketId, outcome: 'stopped', reason: `another worker (${held?.owner ?? 'unknown'}) holds this ticket${until}`, prs: [], rounds: 0 };
  }
  // Keep the lease alive while working. If it is ever lost, the next checkpoint stops this run.
  let lost = false;
  const beat = setInterval(() => {
    if (!deps.log.renew(ticketId, owner, ttl)) lost = true;
  }, Math.max(1000, ttl / 3));
  beat.unref();
  const stillHeld = (): void => {
    if (lost) throw new HeldLost('lease lost: another worker took over this ticket');
    // The heartbeat is a timer: a paused process (laptop asleep, SIGSTOP) misses its beats, so the flag above can be stale.
    // Ask the log now. `renew` succeeds only while this owner's row is still the lease, and extends it; if another worker took
    // an expired lease over in the meantime, it fails and this run stops before the next external write.
    if (!deps.log.renew(ticketId, owner, ttl)) {
      lost = true;
      throw new HeldLost('lease lost: another worker took over this ticket');
    }
    const why = deps.halted?.();
    if (why) throw new HeldLost(why);
  };
  try {
    const done = await drive(deps, ticketId, stillHeld);
    await remember(deps, done);
    return done;
  } catch (err) {
    if (err instanceof BudgetExceeded || err instanceof Stop) {
      const reason = err.message;
      deps.log.append({ key: `stopped:${ticketId}:${Date.now()}`, type: 'stopped', ticket: ticketId, payload: { reason } });
      const stopped: RunResult = { ticket: ticketId, outcome: 'stopped', reason, prs: [], rounds: 0 };
      await remember(deps, stopped);
      return stopped;
    }
    throw err;
  } finally {
    clearInterval(beat);
    deps.log.release(ticketId, owner);
  }
}

/** Keeps a record of how the ticket ended. A failure to write it never changes the result of the run. */
async function remember(deps: Deps, result: RunResult): Promise<void> {
  try {
    const { ctx, log, tracker } = deps;
    const ticket = await tracker.get(result.ticket).catch(() => null);
    const plan = log.get<Plan>(revKey('plan', result.ticket, revision(log, result.ticket)))?.payload;
    new Memory(ctx.paths.state, ctx.paths.workspace).recordOutcome({
      ticket: result.ticket,
      title: ticket?.title ?? result.ticket,
      kind: plan?.kind ?? ticket?.kind ?? 'bug',
      repos: plan?.repos.map((r) => r.name) ?? Object.keys(ctx.serviceMap.repos),
      // The files the last round's patches touched, so a later ticket on the same files finds this one in its brief.
      files: (plan?.repos ?? []).flatMap((r) => log.get<{ files?: string[] }>(`patch:${r.name}:${result.ticket}:r${Math.max(0, result.rounds - 1)}`)?.payload.files ?? []).slice(0, 40),
      outcome: result.outcome,
      gate: result.evidence?.gate,
      reached: result.evidence?.reached,
      repro: result.evidence?.repro.grade,
      rounds: result.rounds,
      costUsd: rebuild(log).get(result.ticket)?.spendUsd,
      reason: result.reason,
      flags: result.evidence?.flags.map((f) => f.kind),
      at: new Date().toISOString(),
    });
  } catch {
    // Memory is a record, not part of the run.
  }
}

async function drive(deps: Deps, id: string, stillHeld: () => void): Promise<RunResult> {
  const { ctx, log, tracker, codehost, runner, verifier, limits } = deps;
  const { config, serviceMap, paths } = ctx;

  const intaken = await log.once<Ticket>(`intake:${id}`, 'intake', id, () => tracker.get(id));
  // Everything read about the ticket before planning: design attachments, the owner's answers, Figma, MCP and the data channel.
  const { ticket, rev, figma, channel, briefFor } = await prepareTicketContext(deps, id, intaken, stillHeld);
  // A dependency bump runs only where the owner turned it on, and then under a narrower patch rule.
  const bump = ticket.labels.includes('security-bump') ? { advisories: ticket.labels.flatMap((l) => (l.startsWith('advisory:') ? [l.slice('advisory:'.length)] : [])) } : undefined;
  if (bump && !config.security.dependencyBumps.enabled) throw new Stop('dependency bumps are not enabled in this workspace (security.dependencyBumps.enabled in factory.config.yaml)');

  // Commit dates derive from intake time, so a retried push yields the same SHA.
  const intakeAt = log.get(`intake:${id}`)!.at;
  const commitMessage = (round: number): string => `${id}: ${ticket.title}\n\nFactory candidate, round ${round}. Not reviewed by a person.`;

  // Pin base commits once. A resume works against the same commits.
  const base = await log.once<Record<string, string>>(revKey('base', id, rev), 'base', id, async () => {
    const out: Record<string, string> = {};
    for (const [name, repo] of Object.entries(serviceMap.repos)) // With autonomy on, changes are built on, verified against and merged into the integration branch, so a second
    // ticket always sees the first one's merged work.
    out[name] = await codehost.headSha(name, config.autonomy.integrationBranch ?? repo.defaultBranch);
    return out;
  });
  // Candidates are built and verified in a local staging repo; the real code host sees one only after the gate passed.
  const staging = new Staging(paths.state, codehost);
  for (const name of Object.keys(serviceMap.repos)) await staging.prepare(name);
  const at = (name: string, sha = base[name]!): RepoAt => ({ name, source: staging.source(name), sha });

  const planBrief = briefFor('investigator');
  const askPlan = async (dataAnswer?: string): Promise<Plan> => {
    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const out = await limits.agentRun(id, (maxCostUsd) =>
        runner.plan({ ticket, repos: Object.keys(serviceMap.repos).map((n) => at(n)), model: config.models.investigator, maxCostUsd, ...(attempt > 0 && lastError ? { previousError: lastError } : {}), ...(planBrief ? { dataBrief: planBrief } : {}), ...(dataAnswer ? { dataAnswer } : {}) }),
      );
      try {
        const parsed = PlanSchema.parse(out.plan);
        if (parsed.ticket !== id) throw new Error(`plan is for ${parsed.ticket}, not ${id}`);
        return normalizePlan(parsed, serviceMap, ticket.kind);
      } catch (err) {
        // An agent that failed outright is reported as that, not as a schema error.
        lastError = out.receipt.error ? `the agent run failed (${out.receipt.error})` : err instanceof Error ? err.message : String(err);
      }
    }
    throw new Stop(`planner did not produce a valid plan: ${lastError.slice(0, 500)}`);
  };
  const plan = await log.once<Plan>(revKey('plan', id, rev), 'plan', id, async () => {
    const first = await askPlan();
    if (!channel || first.needsInfo || first.campaign || !first.dataRequests?.length) return first;
    // The investigator asked for outside data. The engine decides; at most one more round, whose own requests are ignored.
    const more = await channel.handle('investigator', undefined, 0, first.dataRequests);
    if (more.kind === 'none') return { ...first, dataRequests: [] };
    if (more.kind === 'wait') return PlanSchema.parse({ ticket: id, kind: first.kind, summary: first.summary, rootCause: first.rootCause, repos: [], needsInfo: more.question });
    try {
      return { ...(await askPlan(more.section)), dataRequests: [] };
    } catch (err) {
      // Out of budget, or the second plan could not be read: the first plan stands.
      if (err instanceof HeldLost || !(err instanceof BudgetExceeded || err instanceof Stop)) throw err;
      return { ...first, dataRequests: [] };
    }
  });

  // How the playbook was chosen: what the investigator named, what the engine's old rule would have used, and which was used. Recorded
  // for every ticket (`factory playbooks --choices` compares them). The coder follows the resolved one; an owner's label always wins.
  const choice = await log.once<ResolvedChoice>(revKey('playbook', id, rev), CHOICE_EVENT, id, () =>
    resolveChoice({ ticket, plan, playbooks: listPlaybooks(paths.workspace), mode: config.agent.playbookChoice, skillNames: availableSkills(ctx, 'coder')?.map((s) => s.name) ?? null }),
  );

  // The investigator found the work cannot be done safely without an answer. Nothing is coded and no PR is opened:
  // the question goes back to the ticket for a person to answer.
  if (plan.needsInfo) {
    await tracker.comment(id, revKey('needs-info', id, rev), `Factory needs information before it can change anything.\n\n${plan.needsInfo}\n\nRoot cause so far: ${plan.rootCause || '(none)'}`);
    await log.once(revKey('needs-info', id, rev), 'needs-info', id, () => ({ question: plan.needsInfo }));
    return { ticket: id, outcome: 'needs-info', reason: plan.needsInfo, prs: [], rounds: 0 };
  }

  // The investigator proposed a multi-step change. It is saved as a draft for the owner to read and approve; nothing is coded.
  if (plan.campaign) {
    const store = deps.campaigns ?? new CampaignStore(join(paths.state, 'campaigns'));
    if (!store.get(id)) store.save(newCampaign({ id, title: plan.summary, goal: plan.campaign.goal, repos: plan.campaign.repos, invariants: plan.campaign.invariants, doneChecks: plan.campaign.doneChecks, steps: plan.campaign.steps }));
    const drafted = store.get(id);
    const rehearsable = new Set(Object.entries(serviceMap.repos).filter(([, r]) => r.commands.rehearse).map(([n]) => n));
    const lint = drafted ? renderLint(lintCampaign(drafted.campaign, { rehearsable })) : [];
    await tracker.comment(id, `campaign:${id}`, `Factory drafted a campaign of ${plan.campaign.steps.length} step(s) for ${id}. Nothing has been changed. Read it with \`factory campaign show ${id}\` and approve it with \`factory campaign approve ${id}\`.\n\n${plan.campaign.steps.map((st, n) => `${n + 1}. ${st.irreversible ? '[a person does this] ' : ''}${st.title}`).join('\n')}${lint.length ? `\n\n${lint.join('\n')}` : ''}`);
    await log.once(`campaign:${id}`, 'campaign', id, () => ({ steps: plan.campaign!.steps.length }));
    return { ticket: id, outcome: 'campaign-drafted', reason: `${plan.campaign.steps.length} step(s) drafted, waiting for approval`, prs: [], rounds: 0 };
  }

  let evidence!: EvidenceManifest;
  let heads: Record<string, string> = {};
  let patches: Record<string, PatchRecord> = {};
  let feedback: string | undefined;
  let feedbackImages: { name: string; file: string }[] = [];
  let round = 0;
  // Rounds that got past the gate, each with the review written about exactly that candidate. A round that applies the reviewer's
  // fixes is a new candidate; if it is worse than the one before (it fails the gate, or is reviewed worse) the earlier one is
  // used, so a fix round can never leave the owner with less than they would have had without it.
  type Reviewed = CheckedReview & { round: number };
  const candidates: Candidate<{ heads: Record<string, string>; patches: Record<string, PatchRecord>; evidence: EvidenceManifest }>[] = [];
  let gateRepairs = 0;
  let reviewFixes = 0;
  let roundsRun = 0;
  // Why a round after the first candidate could not finish, when it could not. The earlier candidate is then used.
  let fixRoundStopped: string | undefined;
  const coderBrief = briefFor('coder');

  try {
  for (; ; round++) {
    stillHeld();
    const prior = patches;
    heads = {};
    patches = {};
    for (const wave of waves(plan)) {
      // Every task of a wave is awaited, even after one fails, so none is still running (and able to push) when
      // the run ends and its lease is released. The first failure is then re-thrown.
      const settled = await Promise.allSettled(
        wave.map(async (name) => {
          const task = plan.repos.find((r) => r.name === name)!;
          const repoConfig = serviceMap.repos[name]!;
          const rec = await log.once<PatchRecord>(`patch:${name}:${id}:r${round}`, 'patch', id, async () => {
            let fb = feedback;
            let errors: string[] = [];
            // One retry when the patch itself is rejected.
            for (let attempt = 0; attempt < 2; attempt++) {
              const codeInput = (maxCostUsd: number, dataAnswer?: string) => ({
                maxCostUsd,
                ticket,
                plan,
                task,
                target: at(name),
                // Providers from earlier waves are shown at their candidate commit.
                context: plan.repos.filter((r) => r.name !== name).map((r) => at(r.name, heads[r.name] ?? base[r.name])),
                baseRepos: Object.keys(serviceMap.repos).map((n) => at(n)),
                round,
                playbookChoice: choice,
                priorPatch: prior[name] ? getBlob(paths.state, prior[name].blob) : undefined,
                feedback: fb,
                feedbackImages,
                model: config.models.coder,
                ...(coderBrief ? { dataBrief: coderBrief } : {}),
                ...(dataAnswer ? { dataAnswer } : {}),
              });
              let out = await limits.agentRun(id, (maxCostUsd) => runner.code(codeInput(maxCostUsd)));
              if (bump && config.security.dependencyBumps.repos.length > 0 && !config.security.dependencyBumps.repos.includes(name)) throw new Stop(`${name} is not in security.dependencyBumps.repos`);
              // A bump may touch dependency files and nothing else, whatever the repo's own allowed paths say.
              const check = (patch: string) => validatePatch(codehost.source(name), base[name]!, patch, bump
                ? { ...config.patch, allowDependencyChanges: true, allowManifestFields: [], allowedPaths: config.patch.dependencyPaths, maxFiles: Math.min(config.patch.maxFiles, 8), evidenceDir: config.evidence.dir }
                : { ...config.patch, allowedPaths: repoConfig.allowedPaths, ui: repoConfig.ui, evidenceDir: config.evidence.dir });
              let verdict = await check(out.patch);
              if (verdict.ok && channel) {
                // The coder asked for outside data. The engine decides; at most one more run of this coder, whose own requests are ignored.
                const asked = AgentNoteSchema.safeParse(out.claims);
                const more = await channel.handle('coder', name, round, asked.success ? (asked.data.dataRequests ?? []) : [], candidates.length === 0);
                if (more.kind === 'wait') throw new NeedsApproval(more.question);
                if (more.kind === 'answer') {
                  try {
                    const second = await limits.agentRun(id, (maxCostUsd) => runner.code(codeInput(maxCostUsd, more.section)));
                    const again = await check(second.patch);
                    if (again.ok) {
                      out = second;
                      verdict = again;
                    }
                  } catch (err) {
                    // Out of budget: the first output stands.
                    if (!(err instanceof BudgetExceeded)) throw err;
                  }
                }
              }
              if (verdict.ok) {
                const claims = AgentNoteSchema.safeParse(out.claims);
                return { repo: name, round, blob: putBlob(paths.state, verdict.canonicalPatch), files: verdict.files, claims: claims.success ? { ...claims.data, dataRequests: [] } : null };
              }
              errors = out.receipt.error ? [`the agent run failed (${out.receipt.error})`, ...verdict.errors] : verdict.errors;
              const left = skippedNote(out.skippedIgnored ?? [], config.patch.includeIgnored);
              if (left) errors = [...errors, left];
              fb = `Your patch was rejected before verification:\n${errors.map((e) => `- ${e}`).join('\n')}`;
            }
            throw new Stop(`${name}: patch rejected twice: ${errors.join('; ')}`);
          });
          patches[name] = rec;
          // A sibling of a failed task must not push once the run is over or the lease is gone.
          stillHeld();
          // Staged, not pushed: the candidate lives in the local staging repo until the gate has passed.
          const staged = await log.once<{ repo: string; round: number; headSha: string }>(`stage:${name}:${id}:r${round}`, 'stage', id, async () => ({
            repo: name,
            round,
            headSha: await staging.stage({
              repo: name,
              baseSha: base[name]!,
              patch: getBlob(paths.state, rec.blob),
              message: commitMessage(round),
              date: intakeAt,
            }),
          }));
          heads[name] = staged.headSha;
        }),
      );
      const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed) throw failed.reason;
    }

    const outDir = join(paths.state, 'runs', id, `r${round}`);
    const manifestFile = join(outDir, 'evidence.json');
    const repos = plan.repos.map((r) => ({ name: r.name, baseSha: base[r.name]!, headSha: heads[r.name]! }));
    stillHeld();
    await log.once(`verify:${id}:r${round}`, 'verify', id, async () => {
      mkdirSync(outDir, { recursive: true });
      const manifest = await verifier.verify(
        // The same request builder `verify <ID>` and CI use, so a re-check applies the policy this run did.
        verifyInputFrom(ctx, { ticket: id, round, plan, repos, ticketKind: ticket.kind, bump, ...(figma && figma.notes.length > 0 ? { designNotes: figma.notes } : {}), design: Object.values(patches).flatMap((p) => p.claims?.design ?? []), criteria: { texts: parseCriteria(ticket.description), claims: Object.values(patches).flatMap((p) => p.claims?.criteria ?? []) }, proofs: Object.values(patches).flatMap((p) => p.claims?.proofs ?? []) }, outDir, base),
      );
      // Evidence counts only for the exact commits that were requested.
      for (const r of repos) {
        if (manifest.repos.find((m) => m.name === r.name)?.headSha !== r.headSha) {
          throw new Error(`verification returned evidence for a different commit of ${r.name}`);
        }
      }
      const text = JSON.stringify(manifest, null, 2);
      writeFileSync(manifestFile, text);
      return { round, gate: manifest.gate, reached: manifest.reached, repro: manifest.repro.grade, manifestFile, heads, manifestSha256: sha256(text) };
    });
    // The evidence file is outside the log. Use it only if it is exactly what was written when the step was recorded.
    const recorded = log.get<{ manifestSha256?: string }>(`verify:${id}:r${round}`)?.payload.manifestSha256;
    const text = existsSync(manifestFile) ? readFileSync(manifestFile, 'utf8') : null;
    if (!recorded || text === null || sha256(text) !== recorded) {
      throw new Stop(`the evidence file for round ${round} is missing or does not match the hash the log recorded (${manifestFile}); re-run \`factory verify ${id}\` rather than trusting it`);
    }
    evidence = JSON.parse(text) as EvidenceManifest;
    roundsRun = round + 1;
    if (evidence.gate === 'fail') {
      if (gateRepairs >= config.verification.repairRounds) break;
      gateRepairs++;
      feedback = feedbackFor(evidence);
      feedbackImages = (evidence.visual?.cases ?? []).flatMap((c) => (c.files ? Object.values(c.files).map((f) => ({ name: f, file: join(outDir, 'visual', f) })) : [])).filter((i) => existsSync(i.file));
      continue;
    }

    // The gate did not fail. The independent reviewer reads the staged candidate now, before anything is pushed: the review
    // does not need the push, and a fix round must be able to replace this candidate without a branch already on the host.
    const reviewed = await log.once<Reviewed>(`review:${id}:r${round}`, 'review', id, async () => {
      const out = await limits.agentRun(id, (maxCostUsd) =>
        runner.review({
          maxCostUsd,
          ticket,
          plan,
          diffs: plan.repos.map((r) => ({ repo: r.name, diff: getBlob(paths.state, patches[r.name]!.blob) })),
          repos: plan.repos.map((r) => at(r.name, heads[r.name])),
          evidence,
          model: config.models.reviewer,
        }),
      );
      return { round, ...checkReview(out.review, evidence) };
    });
    candidates.push({ round, gate: evidence.gate, review: reviewed, state: { heads, patches, evidence } });
    // Only a valid request for changes can buy a fix round, and only for what the reviewer called fixable without a decision.
    const fixes = reviewed.valid && reviewed.review?.verdict === 'request_changes' ? reviewed.review.fixable.filter((f) => f.trim()).slice(0, MAX_FIXES) : [];
    if (fixes.length === 0 || reviewFixes >= config.verification.reviewFixRounds) break;
    reviewFixes++;
    feedback = reviewFeedback(fixes);
    feedbackImages = [];
  }
  } catch (err) {
    // A round after the first candidate is an improvement attempt. If it cannot finish (the budget is spent, a patch is rejected
    // twice), the candidate that already passed the gate and was reviewed is still the answer. A lost lease or the kill switch is
    // never swallowed: nothing may go on after those.
    if (err instanceof NeedsApproval) {
      await tracker.comment(id, revKey('needs-info', id, rev), `Factory needs information before it can change anything.\n\n${err.message}`);
      await log.once(revKey('needs-info', id, rev), 'needs-info', id, () => ({ question: err.message }));
      return { ticket: id, outcome: 'needs-info', reason: err.message, prs: [], rounds: round };
    }
    if (candidates.length > 0 && !(err instanceof HeldLost) && (err instanceof BudgetExceeded || err instanceof Stop)) fixRoundStopped = err.message;
    else throw err;
  }

  const chosen = pickCandidate(candidates);
  if (!chosen) {
    const reason = evidence.reasons.join('; ');
    await log.once(`gate-failed:${id}`, 'gate-failed', id, () => ({ round, reason }));
    stillHeld();
    await tracker.comment(id, `gate-failed:${id}`, `Factory did not open PRs. Verification failed after ${roundsRun} round(s):\n${evidence.reasons.map((r) => `- ${r}`).join('\n')}`);
    return { ticket: id, outcome: 'gate-failed', reason, evidence, prs: [], rounds: roundsRun };
  }
  // From here on the candidate is the chosen round's, which is the last round unless a fix round made things worse.
  ({ heads, patches, evidence } = chosen.state);
  round = chosen.round;
  const review = chosen.review;
  const reviewNote = repairNote(candidates, chosen, roundsRun, fixRoundStopped);

  // A candidate that passed outright goes to `factory/<ticket>`. One the gate only flagged (its proof is incomplete) goes to
  // `factory/flagged/<ticket>`, a separate namespace, so a target repo can keep its own privileged push workflows off it
  // (see docs/runbook.md, "Branch namespaces and your CI"). The gate result is in the log, so this is stable across a resume.
  const branch = evidence.gate === 'pass' ? `factory/${id}` : `factory/flagged/${id}`;
  stillHeld();
  // The gate did not fail: the verified candidate (and only that commit) goes to the real code host now. The commit is rebuilt
  // deterministically, so it must come out as the SHA that was verified; anything else is a bug and stops the run.
  for (const { name } of plan.repos) {
    stillHeld();
    await log.once<{ repo: string; round: number; headSha: string }>(`branch:${name}:${id}:r${round}`, 'branch', id, async () => {
      const pushed = await codehost.pushBranch({
        repo: name,
        branch,
        baseSha: base[name]!,
        patch: getBlob(paths.state, patches[name]!.blob),
        message: commitMessage(round),
        date: intakeAt,
        // Nothing of ours is on the host yet: the branch must not exist (or must already be this very commit).
        expectPrevious: null,
        // The verified object itself is pushed, from staging, and compared with the verified sha before anything is written.
        staged: staging.staged(name, heads[name]!),
        expectSha: heads[name]!,
      });
      if (pushed !== heads[name]) throw new Stop(`${name}: the commit pushed (${pushed.slice(0, 12)}) is not the one that was verified (${heads[name]!.slice(0, 12)})`);
      return { repo: name, round, headSha: pushed };
    });
  }

  const order = mergeOrder(plan);
  const members: PrSetMember[] = [];
  for (const name of order) {
    stillHeld();
    const member = (number: number): PrSetMember => ({ repo: name, number, branch, headSha: heads[name]! });
    members.push(
      // The log entry and the PR cannot be written atomically, so an intent is recorded first and an
      // existing PR is adopted on a retry instead of a second one being opened.
      await log.onceEffect<PrSetMember>(`pr:${name}:${id}`, 'pr', id, {
        find: async () => {
          const existing = await codehost.findPr(name, branch);
          return existing ? member(existing.number) : null;
        },
        run: async () => {
          const pr = await codehost.openPr({
            repo: name,
            branch,
            base: config.autonomy.integrationBranch ?? serviceMap.repos[name]!.defaultBranch,
            title: prTitle(ticket, name, evidence),
            body: 'Evidence is being attached.',
            headSha: heads[name]!,
          });
          return member(pr.number);
        },
      }),
    );
  }

  // Evidence in the repo: one commit from the factory (never an agent) on top of the verified commit, holding the browser's pictures
  // for this ticket. Only when turned on, and only for a ticket whose checks ran journeys. The verified commit stays the evidence's
  // commit: a head that is that commit plus this folder is still "what was verified" (see prset/evidence-integrity.ts).
  const evidenceFolder: Record<string, EvidenceLinks> = {};
  const evidenceShas: Record<string, string> = {};
  if (config.evidence.enabled && codehost.publishEvidence) {
    const runDir = join(paths.state, 'runs', id, `r${round}`);
    let built: Awaited<ReturnType<typeof buildEvidence>> | undefined;
    for (const m of members) {
      stillHeld();
      const done = await log.once<EvidenceRecord>(`evidence:${m.repo}:${id}`, 'evidence', id, async () => {
        built ??= await buildEvidence({ ticket: id, outDir: runDir, manifest: evidence, maxKb: config.evidence.maxKb, maxScreenshots: config.evidence.maxScreenshots, converter: deps.evidenceConverter ?? dockerConverter(ctx) });
        if (built.files.length === 0) return { repo: m.repo, sha: null, files: [], notes: [] };
        const sha = await codehost.publishEvidence!({
          repo: m.repo,
          branch,
          verifiedSha: heads[m.repo]!,
          ticket: id,
          files: built.files.map((f) => ({ path: f.path, data: f.data })),
          message: `${id}: evidence from the browser journeys\n\nAdded by the factory after verification. It changes only ${config.evidence.dir}/${id}/ and nothing an agent wrote. Not reviewed by a person.`,
          date: intakeAt,
        });
        const folder = `${config.evidence.dir}/${id}`;
        return { repo: m.repo, sha, files: built.files.map((f) => ({ path: `${folder}/${f.path}`, kind: f.kind })), notes: built.notes };
      });
      const links = linksFromRecord(done, `${config.evidence.dir}/${id}`, codehost);
      if (links && done.sha !== heads[m.repo]) {
        evidenceShas[m.repo] = done.sha!;
        evidenceFolder[m.repo] = links;
      }
    }
  }
  const prMembers: PrSetMember[] = members.map((m) => (evidenceShas[m.repo] ? { ...m, evidenceSha: evidenceShas[m.repo]! } : m));

  const agentRequests = requestNotes(log, id, rev);
  const renderInput: RenderInput = {
    ticket,
    plan,
    evidence,
    review,
    members: prMembers,
    mergeOrder: order,
    playbookChoice: choice,
    ...(Object.keys(evidenceFolder).length > 0 ? { evidenceFolder } : {}),
    claims: Object.fromEntries(Object.entries(patches).map(([name, p]) => [name, p.claims])),
    changes: Object.fromEntries(Object.entries(patches).map(([name, p]) => [name, fileChanges(getBlob(paths.state, p.blob))])),
    ...(reviewNote ? { reviewNote } : {}),
    ...(agentRequests.length > 0 ? { agentRequests } : {}),
  };
  await log.once(`prset:${id}`, 'prset', id, async () => {
    const dir = join(paths.state, 'runs', id);
    for (const m of prMembers) {
      const body = renderPrBody(renderInput, m.repo);
      await codehost.updatePr(m.repo, m.number, { body, headSha: m.evidenceSha ?? m.headSha, title: prTitle(ticket, m.repo, evidence) });
      await codehost.recordCheck(m.repo, m.headSha, VERIFICATION_CHECK, evidence.gate, statusNote(review, evidence));
      // The same result on the evidence commit: it is the PR's head, and the checks are read at the head.
      if (m.evidenceSha) await codehost.recordCheck(m.repo, m.evidenceSha, VERIFICATION_CHECK, evidence.gate, statusNote(review, evidence));
      writeFileSync(join(dir, `pr-${m.repo}.md`), body);
    }
    return { members, mergeOrder: order, gate: evidence.gate, reached: evidence.reached, repro: evidence.repro.grade, round };
  });
  stillHeld();
  await tracker.comment(id, `prset:${id}`, renderTrackerComment(renderInput));

  const result: RunResult = { ticket: id, outcome: 'prs-open', evidence, prs: members, rounds: roundsRun };
  const integrationBranch = config.autonomy.integrationBranch;
  if (!integrationBranch) return result;
  const why: string[] = [];
  if (evidence.gate !== 'pass') why.push(`the gate is "${evidence.gate}"`);
  if (!review.valid || review.review?.verdict !== 'approve') why.push('the reviewer did not give a valid approval');
  if (why.length > 0) return { ...result, notIntegrated: why };

  const stamp = await log.once<string>(`integrate-at:${id}`, 'integrate-at', id, () => new Date().toISOString());
  const merged: NonNullable<RunResult['integrated']> = [];
  let refused: string | undefined;
  // A crash between a merge and its log record leaves the host ahead of the log. Ask the host what is really merged, record
  // it, and stop short of merging more into a set that is already half done.
  const intents = new Map<string, MergeIntent>();
  for (const m of members) {
    const recorded = log.get<MergeIntent>(`merge-intent:${m.repo}:${id}`)?.payload;
    if (recorded) intents.set(m.repo, recorded);
  }
  const found = await reconcileSet(codehost, members, intents);
  const adopted: NonNullable<RunResult['integrated']> = [];
  for (const m of found.merged) {
    adopted.push(await log.once<NonNullable<RunResult['integrated']>[number]>(`integrated:${m.repo}:${id}`, 'integrated', id, () => ({ repo: m.repo, mergedSha: m.mergedSha, restoreTag: restoreTagName(id, stamp) })));
  }
  let anomaly = false;
  if (found.anomalies.length > 0) {
    // Someone merged a PR of this set in a way the factory did not intend (or never said it would). It is not adopted as the
    // factory's and nothing is reverted: the factory cannot tell what it is. A person looks.
    anomaly = true;
    merged.push(...adopted);
    const report = `MERGE ANOMALY: ${found.anomalies.map((a) => `${a.repo}#${a.number} is merged but ${a.why}`).join('; ')}`;
    log.append({ key: `merge-anomaly:${id}:${stamp}`, type: 'merge-anomaly', ticket: id, payload: { anomalies: found.anomalies, adopted: found.merged, report } });
    refused = `${report}. Nothing more was merged and nothing was reverted; a person must check which branch it went to`;
  } else if (found.half) {
    merged.push(...adopted);
    const report = `HALF-MERGED SET: ${found.merged.map((m) => `${m.repo}#${m.number}`).join(', ')} already merged into ${integrationBranch}, ${found.unmerged.map((m) => `${m.repo}#${m.number} (${m.state})`).join(', ')} not`;
    log.append({ key: `half-merged:${id}:${stamp}`, type: 'half-merged', ticket: id, payload: { merged: found.merged, unmerged: found.unmerged, report } });
    refused = `${report}. Nothing more was merged; revert PRs were opened for the merged part`;
  }
  // Before the first merge: the whole recorded set must still be what was verified. Each PR at its recorded head,
  // and each integration branch at the tip the change was built on (members already merged by an earlier attempt
  // are skipped; their own merge moved the tip).
  const liveHeads: Record<string, string> = {};
  for (const m of refused ? [] : members) {
    if (log.get(`integrated:${m.repo}:${id}`)) continue;
    const live = await codehost.findPr(m.repo, branch);
    const tip = await codehost.headSha(m.repo, integrationBranch).catch(() => null);
    // The PR may carry one factory commit that adds only the evidence folder on top of the verified commit; anything else moved it.
    const headOk = !!live && (live.headSha === m.headSha || ((await codehost.headIsVerified?.(m.repo, m.headSha, live.headSha))?.ok ?? false));
    if (live) liveHeads[m.repo] = live.headSha;
    if (!live || !headOk) refused = `${m.repo}#${m.number} is not at the commit that was verified and reviewed`;
    else if (tip !== base[m.repo]) refused = `${m.repo}: ${integrationBranch} moved since this change was verified; it must be verified again`;
    if (refused) break;
  }
  for (const m of refused ? [] : members) {
    stillHeld();
    // Written down BEFORE the host is asked to merge. After a crash this is what tells the factory's merge from anyone else's.
    await log.once<MergeIntent>(`merge-intent:${m.repo}:${id}`, 'merge-intent', id, () => ({ repo: m.repo, number: m.number, headSha: liveHeads[m.repo] ?? m.headSha, base: integrationBranch, expectedBase: base[m.repo]!, restoreTag: restoreTagName(id, stamp) }));
    const res = await codehost.integrate(m.repo, m.number, { integrationBranch, ticket: id, at: stamp, expectedHead: m.headSha, expectedBase: base[m.repo]! });
    if (!res.merged || !res.mergedSha) {
      refused = `${m.repo}#${m.number} was not merged: ${res.reasons.join('; ')}`;
      break;
    }
    // The first record wins: a retry finds the PR already merged and no longer knows the restore tag.
    merged.push(await log.once<NonNullable<RunResult['integrated']>[number]>(`integrated:${m.repo}:${id}`, 'integrated', id, () => ({ repo: m.repo, mergedSha: res.mergedSha!, restoreTag: res.restoreTag })));
  }

  // A failed set, or a failed check after the merge, is undone with revert PRs (a person merges those) and
  // the restore tags stay in place. Nothing is force-pushed or deleted.
  const revertAll = async (reason: string): Promise<RunResult['reverts']> => {
    const reverts: NonNullable<RunResult['reverts']> = [];
    for (const m of merged) {
      stillHeld();
      const pr = await log.once(`revert:${m.repo}:${id}`, 'revert', id, async () => {
        const opened = await codehost.openRevert({ repo: m.repo, mergedSha: m.mergedSha, ticket: id, integrationBranch, at: stamp });
        return { repo: m.repo, number: opened.number };
      });
      reverts.push(pr);
    }
    stillHeld();
    await tracker.comment(id, `revert:${id}`, `Factory opened revert PRs because ${reason}. Restore tags: ${merged.map((m) => `${m.repo} ${m.restoreTag ?? '(none)'}`).join(', ')}.`);
    return reverts;
  };
  if (refused) {
    const reverts = merged.length > 0 && !anomaly ? await revertAll(`the PR set could not be merged completely (${refused})`) : undefined;
    return { ...result, integrated: merged.length > 0 ? merged : undefined, reverts, notIntegrated: [refused] };
  }

  // The repo's own CI on the merge commit is the post-merge check. No CI at all means no signal, and that is said plainly.
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + config.autonomy.postMergeWaitSeconds * 1000;
  const verdicts: string[] = [];
  for (const m of merged) {
    let state = await codehost.ciState(m.repo, m.mergedSha);
    // "none" right after a merge can mean CI has not registered yet. Give it a few polls before believing it.
    let graceLeft = 3;
    while ((state === 'pending' || (state === 'none' && graceLeft > 0)) && Date.now() < deadline) {
      stillHeld();
      if (state === 'none') graceLeft--;
      await sleep(config.autonomy.postMergePollSeconds * 1000);
      state = await codehost.ciState(m.repo, m.mergedSha);
    }
    if (state === 'failure') {
      const reverts = await revertAll(`CI failed on ${m.repo} after the merge`);
      return { ...result, integrated: merged, reverts, notIntegrated: [`CI failed on ${m.repo} after the merge`] };
    }
    verdicts.push(`${m.repo}: ${state === 'success' ? 'CI passed' : state === 'none' ? 'no CI result to check' : 'CI still pending when the wait ended'}`);
  }
  stillHeld();
  await tracker.comment(id, `integrated:${id}`, `Factory merged into ${integrationBranch}. ${verdicts.join('; ')}. Restore tags: ${merged.map((m) => `${m.repo} ${m.restoreTag}`).join(', ')}.`);
  return { ...result, integrated: merged };
}

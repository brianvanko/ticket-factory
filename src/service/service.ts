import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { readProxyLedger } from '../budget/ledger.js';
import { Limits } from '../budget/limits.js';
import { createBackup, pruneBackups, workspaceId } from '../memory/backup.js';
import { refreshKnowledge } from '../memory/knowledge.js';
import { learnFromReviews, type LearnResult } from '../memory/learn.js';
import { recordOutcomes, type RefreshResult } from '../outcomes.js';
import { openPrunePrs, planPrune, type PruneResult } from '../prset/evidence-prune.js';
import { backupDir } from '../memory/schedule.js';
import { assembleKit, makeCodeHost, makeJiraApi, makeTracker } from '../wiring.js';
import { createStepIssue, type JiraRequest } from '../campaign/jira-steps.js';
import type { CampaignState } from '../campaign/model.js';
import { republish } from '../prset/republish.js';
import { doctorDockerHelper } from '../doctor.js';
import { slowDockerCommands } from '../util/exec.js';
import type { EvidenceManifest } from '../verify/evidence.js';
import { Alerter, type AlerterDeps } from './alert.js';
import { PinnedTracker, SnapshotChanged } from '../intake/pinned.js';
import { FileTracker, TicketSchema, type TicketSnapshot, type Tracker } from '../intake/tracker.js';
import { EventLog } from '../log/eventlog.js';
import { answersFor } from '../log/revision.js';
import { analyse, writeRetro } from '../memory/retro.js';
import { recordNewAnswers } from '../intake/answers.js';
import type { MaintainResult } from '../maintain.js';
import type { Deps, RunResult } from '../orchestrator.js';
import { currentStep, finish as finishCampaign, needsRehearsal, next as nextAction, pause as pauseCampaign, recordRehearsal, stepTicket } from '../campaign/engine.js';
import { rehearseStep } from '../campaign/rehearse.js';
import { runChecks, type CheckResult } from '../campaign/check.js';
import { CampaignConflictError, CampaignStore } from '../campaign/store.js';
import { scanOne } from '../security/bump.js';
import { withOsv } from '../security/merge.js';
import { isToolchainFinding, withPatchedVersions } from '../security/triage.js';
import type { Advisory } from '../security/scan.js';
import { cloneAt, revParse, syncBranchFromOrigin } from '../util/git.js';
import { haltReason } from './halt.js';
import { hasFindings, parseFindings, ticketsFromFindings } from '../security/findings.js';
import { AlertSchema, alertKey, ticketFromAlert, ticketsFromAdvisories } from './triggers.js';
import { Queue, type Job } from './queue.js';

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** The ids the factory gives its own tickets under an external tracker: a project part of 11 or more letters is never a Jira key. */
/** An owner's answer that has not come after this long is worth a nudge, once. */
const WAITING_ALERT_MS = 24 * 3_600_000;
const SELF_ID = /^FACTORY(?:ALERT|MAINT|SECURITY)-\d+$/;

export interface ServiceHooks {
  /** Everything one ticket run needs, wired for this workspace. */
  wire(ctx: Context, ticketId: string): Deps;
  runTicket(deps: Deps, ticketId: string): Promise<RunResult>;
  maintain(ctx: Context, repo: string): Promise<MaintainResult>;
  /** Runs a campaign's invariant or done-check commands. Defaults to the real thing; tests pass a stub. */
  /** Scans a repo's default branch for known vulnerable dependencies. Defaults to the real scanner; tests pass a stub. */
  scan?(ctx: Context, repo: string): Promise<{ advisories?: Advisory[]; unsupported?: string }>;
  /** The Jira REST client used to create a campaign step's issue. Defaults to the real one; tests pass a fake. */
  jiraSteps?(ctx: Context): JiraRequest;
  campaignChecks?(ctx: Context, campaign: import('../campaign/model.js').Campaign, which: 'invariants' | 'doneChecks'): Promise<CheckResult[]>;
  /** Runs the repo's own rehearsal for a campaign step on the synthetic seed. Defaults to the real one; tests pass a stub. */
  campaignRehearse?(ctx: Context, campaign: import('../campaign/model.js').Campaign, step: number): Promise<import('../campaign/model.js').Rehearsal>;
  /** Reads the owner's reviews of the factory's PRs. Defaults to the real code host; tests pass a stub. */
  learn?(ctx: Context): Promise<LearnResult>;
  /** Asks the code host how each PR stands and records it. Defaults to the real code host; tests pass a stub. */
  outcomes?(ctx: Context): Promise<RefreshResult>;
  /** Re-verifies a ticket's stored PR commits and rewrites the PRs (no agent cost). Defaults to the real one; tests pass a stub. */
  republish?(ctx: Context, id: string): Promise<{ evidence?: EvidenceManifest; nothing?: boolean }>;
  /** Opens the PR that deletes old evidence folders. Defaults to the real one; tests pass a stub. */
  evidencePrune?(ctx: Context): Promise<PruneResult>;
  /** Writes a backup of the memory, event log and queue. Defaults to the real one; tests pass a stub. */
  backup?(ctx: Context): Promise<{ file: string }>;
  alertDeps?: AlerterDeps;
  now?: () => number;
  say?: (line: string) => void;
}

export interface TickReport {
  campaigns?: number;
  halted?: string;
  ran: string[];
  requeued: number;
  scheduled: number;
}

/**
 * One workspace's worker. `tick()` does one round: stop if halted; answer-or-expire waiting jobs; add scheduled jobs that
 * are due; then run queued jobs up to the concurrency limit. `factory serve` calls it in a loop. Nothing here is tied to
 * a project: everything it needs comes from the workspace's config and service map.
 */
export class Service {
  readonly queue: Queue;
  private readonly log: EventLog;
  private readonly tracker: Tracker;
  readonly campaigns: CampaignStore;
  private readonly limits: Limits;
  /** The UTC day the daily maintenance last ran. */
  private maintainedOn = '';
  readonly alerter: Alerter;
  private readonly lastBacklogPoll = new Map<string, number>();
  /** Set by the webhook receiver: poll the backlog on the next tick instead of waiting for the interval. */
  pollBacklogNow = false;
  private current: string | null = null;
  private lastError = '';
  private stopRequested = false;

  constructor(
    readonly ctx: Context,
    private readonly hooks: ServiceHooks,
    readonly ticketsDir = join(ctx.paths.workspace, 'tickets'),
  ) {
    this.queue = new Queue(join(ctx.paths.state, 'queue.db'));
    this.log = new EventLog(join(ctx.paths.state, 'events.db'));
    this.tracker = makeTracker(ctx, ticketsDir);
    this.campaigns = new CampaignStore(join(ctx.paths.state, 'campaigns'));
    this.limits = new Limits(this.log, ctx.config.budgets, () => readProxyLedger(ctx.paths.state));
    this.alerter = new Alerter(ctx.paths.state, ctx.config.service.alerts, { now: hooks.now, ...hooks.alertDeps });
    const back = this.queue.recoverRunning();
    if (back) this.say(`${back} job(s) were running when the service last stopped; they are queued again`);
  }

  /**
   * The process was told to stop (SIGTERM from systemd or launchd, Ctrl-C). A running ticket stops at its next checkpoint, the way
   * it does for the kill switch, and goes back in the queue without an attempt counted, so the service can exit well inside a
   * supervisor's stop timeout instead of waiting for a ticket that may take half an hour.
   */
  requestStop(): void {
    this.stopRequested = true;
  }

  private haltedReason(): string | null {
    return haltReason(this.ctx.paths.state) ?? (this.stopRequested ? 'halted (service stopping): the ticket continues after the service starts again' : null);
  }

  private now(): number {
    return (this.hooks.now ?? Date.now)();
  }

  private say(line: string): void {
    (this.hooks.say ?? (() => undefined))(`[${this.ctx.paths.workspace.split('/').pop()}] ${line}`);
  }

  async tick(): Promise<TickReport> {
    const report: TickReport = { ran: [], requeued: 0, scheduled: 0 };
    const stopped = haltReason(this.ctx.paths.state);
    if (stopped) {
      report.halted = stopped;
      this.writeStatus(stopped);
      return report;
    }
    if (this.stopRequested) {
      report.halted = 'the service is stopping';
      this.writeStatus('stopping');
      return report;
    }
    await this.checkBudget();
    this.dailyMaintenance();
    report.requeued = await this.checkWaiting();
    report.scheduled = this.schedule();
    report.campaigns = await this.driveCampaigns();
    report.scheduled += await this.runTriggers();
    const slots = this.ctx.config.service.concurrency - this.queue.runningCount();
    const jobs: Job[] = [];
    for (let i = 0; i < slots; i++) {
      const job = this.queue.claim(this.now());
      if (!job) break;
      jobs.push(job);
    }
    await Promise.all(
      jobs.map(async (job) => {
        report.ran.push(`${job.kind}:${job.target}`);
        await this.run(job);
      }),
    );
    this.writeStatus(jobs.length ? 'ran jobs' : 'idle');
    return report;
  }

  /**
   * Once per UTC day (and once at start-up): jobs held only for the previous day's budget go back in the queue, and finished jobs
   * older than 30 days are deleted so the queue file does not grow without end.
   */
  private dailyMaintenance(): void {
    const today = utcDay(this.now());
    if (this.maintainedOn === today) return;
    this.maintainedOn = today;
    for (const job of this.queue.list('held')) {
      if (job.data.holdReason !== 'daily-budget' || typeof job.data.heldDay !== 'string' || job.data.heldDay >= today) continue;
      this.queue.set(job.id, 'queued', 'released: a new day, so the daily budget is new', { attempts: Math.max(0, job.attempts - 1) }, this.now());
      this.say(`released ${job.kind}:${job.target}, held for the daily budget on ${job.data.heldDay}`);
    }
    const pruned = this.queue.prune(30 * DAY_MS, this.now());
    if (pruned > 0) this.say(`removed ${pruned} finished job(s) older than 30 days from the queue`);
  }

  /** The tracker a job's ticket lives in: a ticket the factory filed for itself lives in the workspace, whatever tracker is configured. */
  private trackerFor(job: Job): Tracker {
    return job.source === 'self' && job.data.ticket && this.ctx.config.adapters.tracker !== 'file' ? new FileTracker(this.ticketsDir, this.ctx.paths.state) : this.tracker;
  }

  /** Waiting jobs whose owner has answered go back in the queue with the answer; the ones past their time are closed. */
  private async checkWaiting(): Promise<number> {
    let back = 0;
    for (const job of this.queue.list('waiting')) {
      const since = String(job.data.since ?? new Date(job.updatedAt).toISOString());
      // Each answer is recorded once, by the tracker's id for the comment. If the service stopped after the record but
      // before the requeue, the comment is found again here and only the requeue is repeated.
      const { found } = await recordNewAnswers(this.log, this.trackerFor(job), job.target, since);
      if (found > 0) {
        // An answer starts the ticket afresh: tries spent before the question do not count against what comes after it.
        this.queue.set(job.id, 'queued', `answered (${found} comment${found > 1 ? 's' : ''})`, { notBefore: 0, attempts: 0 }, this.now());
        this.say(`${job.target}: answered, queued again`);
        back++;
      } else if (this.now() - job.updatedAt > this.ctx.config.service.waitingTimeoutHours * 3_600_000) {
        this.queue.set(job.id, 'failed', `no answer after ${this.ctx.config.service.waitingTimeoutHours} hours`, {}, this.now());
        this.say(`${job.target}: no answer, closed`);
        await this.alertOnce(`waiting-closed:${job.id}`, job.target, `Factory: ${job.target} was closed without an answer`, `${job.target} asked a question and nobody answered in ${this.ctx.config.service.waitingTimeoutHours} hours, so the job was closed. Answer on the ticket and queue it again if you still want it.`);
      } else if (this.now() - job.updatedAt > WAITING_ALERT_MS) {
        await this.alertOnce(`waiting-old:${job.id}:${job.updatedAt}`, job.target, `Factory: ${job.target} is waiting for your answer`, `${job.target} has waited more than 24 hours for an answer to: ${String(job.data.question ?? job.note).replace(/\s+/g, ' ').slice(0, 300)}`);
      }
    }
    return back;
  }

  private jiraRequest(): JiraRequest {
    return (this.hooks.jiraSteps ?? makeJiraApi)(this.ctx);
  }

  /**
   * Words on the Jira tickets once a step's issue is made: on the new issue when this is a retry (the key of the attempt it replaces),
   * and on the campaign's own ticket when the campaign id is one. Neither can fail the step, and each is posted once (the tracker keys
   * a comment by its marker).
   */
  private async noteStepIssue(s: CampaignState, i: number, key: string): Promise<void> {
    const st = s.steps[i]!;
    const attempt = st.attempt ?? 1;
    const post = async (on: string, marker: string, body: string): Promise<void> => {
      try {
        await this.tracker.comment(on, marker, body);
      } catch {
        // a note is a courtesy; the step does not depend on it
      }
    };
    if (st.previousTicket) await post(key, `step-retry:${key}`, `This is attempt ${attempt} of step ${i + 1} of campaign ${s.campaign.id}. The earlier attempt was ${st.previousTicket}; this issue replaces it.`);
    if (/^[A-Z][A-Z0-9_]+-\d+$/.test(s.campaign.id)) await post(s.campaign.id, `campaign-step:${s.campaign.id}:${i + 1}:${attempt}`, `Step ${i + 1} of ${s.campaign.steps.length} ("${s.campaign.steps[i]!.title}") was created as ${key}.`);
  }

  /**
   * Moves each running campaign one step along. A step becomes an ordinary ticket job; when its job is done the step waits
   * for the owner to merge and accept it. Irreversible steps are never started: the campaign pauses for a person.
   */
  private async driveCampaigns(): Promise<number> {
    let changed = 0;
    // A campaign file that cannot be read is named once and skipped; it must never stop the other work.
    for (const p of this.campaigns.problems()) {
      await this.alertOnce(`campaign-unreadable:${p.file}:${p.reason.slice(0, 60)}`, p.file, `Factory: campaign file ${p.file} is unreadable`, `campaign file ${p.file} is unreadable: ${p.reason}; the other work continues. Fix or remove the file in the campaigns folder of this workspace's state.`);
    }
    for (const s of this.campaigns.list()) {
      if (s.status !== 'running') continue;
      try {
        changed += await this.driveCampaign(s);
      } catch (err) {
        // The owner (or another process) changed this campaign while a long check ran. Their change stands; the next tick reads it.
        if (!(err instanceof CampaignConflictError)) throw err;
        this.say(`campaign ${s.campaign.id}: changed by someone else while it was being driven; picking it up again next round`);
      }
    }
    return changed;
  }

  /** One round for one running campaign. Returns 1 when it saved a change. */
  private async driveCampaign(s: CampaignState): Promise<number> {
    const i = currentStep(s);
    if (i < 0) {
      const results = await (this.hooks.campaignChecks ?? runChecks)(this.ctx, s.campaign, 'doneChecks');
      const bad = results.filter((r) => !r.ok);
      if (bad.length === 0) finishCampaign(s);
      else pauseCampaign(s, `every step is accepted but a done check fails: ${bad.map((b) => `${b.name} (${b.detail})`).join('; ').slice(0, 300)}`);
    } else {
      const st = s.steps[i]!;
      // Before a person is asked to do an irreversible step, the owner's rehearsal runs on the synthetic seed; a failed one
      // is retried each time the campaign is resumed, so the person is never the first to try it.
      if (st.status === 'pending' && s.campaign.steps[i]!.irreversible && needsRehearsal(s, i)) {
        recordRehearsal(s, i, await (this.hooks.campaignRehearse ?? rehearseStep)(this.ctx, s.campaign, i));
      }
      const n = nextAction(s);
      if (n.do === 'person' && st.status === 'pending') pauseCampaign(s, n.why);
      else if (n.do === 'start' && !['file', 'jira'].includes(this.ctx.config.adapters.tracker)) pauseCampaign(s, `campaign steps cannot be created under the ${this.ctx.config.adapters.tracker} tracker; use the file or jira tracker`);
      else if (n.do === 'start') {
        let ticket = stepTicket(s, i);
        let created = false;
        if (this.ctx.config.adapters.tracker === 'file') {
          mkdirSync(this.ticketsDir, { recursive: true });
          writeFileSync(join(this.ticketsDir, `${ticket.id}.json`), JSON.stringify(ticket, null, 2));
        } else if (!st.ticketKey) {
          // Under Jira the step is a real issue. Its key is saved in the campaign file before the step is queued, so a restart
          // reuses it; and the issue carries a label naming this attempt, so a crash between creating and saving finds it again.
          const project = this.ctx.config.adapters.jiraProject;
          if (!project) {
            pauseCampaign(s, 'campaign steps under Jira need adapters.jiraProject (the project to create each step in)');
            this.campaigns.save(s);
            return 1;
          }
          try {
            const made = await createStepIssue(this.jiraRequest(), project, ticket, s.campaign.id, i + 1, st.attempt ?? 1, this.ctx.config.campaign.stepLabels);
            st.ticketKey = made.key;
            created = !made.reused;
          } catch (err) {
            pauseCampaign(s, `could not create the Jira issue for step ${i + 1}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
            this.campaigns.save(s);
            return 1;
          }
          this.campaigns.save(s);
          ticket = stepTicket(s, i);
        }
        if (created) await this.noteStepIssue(s, i, ticket.id);
        // The attempt is part of the key: a step that starts over after a held or failed job must get its own job, not be bound
        // to the old one. The job of an earlier attempt that never started is retired.
        const stepKey = `campaign:${s.campaign.id}:${i}`;
        const dedupeKey = `${stepKey}:a${st.attempt ?? 1}`;
        const retired = this.queue.supersede(`${stepKey}:`, dedupeKey, `replaced by attempt ${st.attempt ?? 1} of step ${i + 1}`, this.now());
        if (retired > 0) this.say(`campaign ${s.campaign.id}: retired ${retired} job(s) of earlier attempts of step ${i + 1}`);
        const res = this.queue.enqueue({ kind: 'ticket', target: ticket.id, source: 'self', needsApproval: false, dedupeKey }, this.now());
        st.status = 'running';
        st.ticket = ticket.id;
        st.jobId = res.id;
        s.history.push({ at: new Date(this.now()).toISOString(), event: `step ${i + 1} started as ${ticket.id}` });
        this.say(`campaign ${s.campaign.id}: step ${i + 1} queued as ${ticket.id}`);
      } else if (st.status === 'running' && st.jobId !== undefined) {
        const job = this.queue.get(st.jobId);
        if (!job) {
          // The queue was restored from an older backup, or the file was replaced: nothing will ever finish this step.
          pauseCampaign(s, `step ${i + 1} (${st.ticket}) points at job ${st.jobId}, which is not in the queue (it may have been restored from an older backup); resume the campaign to start the step again`);
          st.status = 'failed';
          st.note = 'its job is not in the queue';
        } else if (job.status === 'done') {
          st.status = 'in-review';
          st.note = job.note;
        } else if (['failed', 'held', 'rejected'].includes(job.status)) {
          st.status = 'failed';
          st.note = job.note;
          pauseCampaign(s, `step ${i + 1} (${st.ticket}) ${job.status}: ${job.note}`.slice(0, 300));
        } else return 0;
      } else return 0;
    }

    this.campaigns.save(s);
    return 1;
  }

  private schedule(): number {
    let added = 0;
    const entries = [...this.ctx.config.service.schedule];
    // The quality score is kept current without being asked, when there is a real host to ask.
    if (this.ctx.config.service.outcomes.enabled && this.ctx.config.adapters.codehost === 'github' && !entries.some((e) => e.job === 'outcomes')) entries.push({ job: 'outcomes', everyHours: 6 });
    // Old evidence is pruned weekly, but only once a person says so: the job waits for approval like other work the factory files itself.
    if (this.ctx.config.evidence.enabled && !entries.some((e) => e.job === 'evidence-prune')) entries.push({ job: 'evidence-prune', everyHours: 168 });
    for (const entry of entries) {
      // learn, backup, outcomes and evidence-prune cover the whole workspace, so each is one job, not one per repo.
      const wide = entry.job === 'learn' || entry.job === 'backup' || entry.job === 'outcomes' || entry.job === 'evidence-prune';
      const repos = wide ? ['workspace'] : entry.repo ? [entry.repo] : Object.keys(this.ctx.serviceMap.repos);
      for (const repo of repos) {
        if (!wide && !this.ctx.serviceMap.repos[repo]) continue;
        if (this.now() - this.queue.lastCreated(entry.job, repo) < entry.everyHours * 3_600_000) continue;
        const r = this.queue.enqueue({ kind: entry.job, target: repo, source: 'self', needsApproval: entry.job === 'evidence-prune', dedupeKey: `${entry.job}:${repo}` }, this.now());
        if (r.created) added++;
      }
    }
    return added;
  }

  private async run(job: Job): Promise<void> {
    this.current = `${job.kind}:${job.target}`;
    this.say(`running ${this.current} (attempt ${job.attempts})`);
    // A monitor reads service.json: write it when the job starts and every 30 seconds while it runs, so a long job
    // does not look like a dead process.
    this.writeStatus('running');
    const heartbeat = setInterval(() => this.writeStatus('running'), 30_000);
    heartbeat.unref();
    // Docker's credential helper can hang and stall every build without any error. Ask it every five minutes while a job runs, so
    // `factory health` says so instead of the service looking merely busy.
    const probe = setInterval(() => void this.probeDocker(), 300_000);
    probe.unref();
    try {
      if (job.kind === 'maintain') await this.runMaintain(job);
      else if (job.kind === 'scan') await this.runScan(job);
      else if (job.kind === 'learn') await this.runLearn(job);
      else if (job.kind === 'outcomes') await this.runOutcomes(job);
      else if (job.kind === 'evidence-prune') await this.runEvidencePrune(job);
      else if (job.kind === 'republish') await this.runRepublish(job);
      else if (job.kind === 'knowledge') this.runKnowledge(job);
      else if (job.kind === 'backup') await this.runBackup(job);
      else await this.runTicket(job);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.retryOrFail(job, this.lastError);
    } finally {
      clearInterval(heartbeat);
      clearInterval(probe);
      this.helperNote = undefined;
      this.current = null;
    }
  }

  private retryOrFail(job: Job, why: string): void {
    const max = this.ctx.config.service.maxAttempts;
    if (job.attempts < max) this.queue.set(job.id, 'queued', `attempt ${job.attempts} failed: ${why.slice(0, 300)}`, { notBefore: this.now() + 60_000 * job.attempts }, this.now());
    else {
      this.queue.set(job.id, 'failed', `failed after ${job.attempts} attempts: ${why.slice(0, 300)}`, {}, this.now());
      void this.alert(`job-failed:${job.kind}:${job.target}`, `Factory: ${job.kind} ${job.target} failed`, `It failed ${job.attempts} times and is left for you. Last error: ${why.slice(0, 400)}. See factory queue and factory status ${job.target}.`);
    }
  }

  private async runTicket(job: Job): Promise<void> {
    const id = job.target;
    const draft = job.data.ticket;
    const selfFiled = job.source === 'self' && !!draft;
    const external = this.ctx.config.adapters.tracker !== 'file';
    // Under Jira a self-filed id must be one Jira cannot hold, or the ticket, its log and its comments would be mixed up with
    // an issue of the same key. A job from before this rule (or a hand-made one) is refused, not looked up in Jira.
    if (selfFiled && external && !SELF_ID.test(id)) {
      this.queue.set(job.id, 'failed', `refused: ${id} is not in the factory's own ticket namespace (${SELF_ID.source}), so it could be a Jira issue`, {}, this.now());
      return;
    }
    // A ticket the factory filed for itself becomes a real ticket only now, after a person approved the job.
    if (draft && selfFiled) {
      const file = join(this.ticketsDir, `${id}.json`);
      if (!existsSync(file)) {
        mkdirSync(this.ticketsDir, { recursive: true });
        writeFileSync(file, JSON.stringify(TicketSchema.parse(draft), null, 2));
      }
    }
    // Every job gets this one Limits, so the concurrency cap and the day's remaining budget are shared by tickets that run together.
    const deps = { ...this.hooks.wire(this.ctx, id), limits: this.limits, halted: () => this.haltedReason() };
    if (selfFiled && external) deps.tracker = new FileTracker(this.ticketsDir, this.ctx.paths.state);
    // A ticket an owner approved by label is read only while it still matches what they approved (until the first read is logged).
    const pinned = job.data.snapshot as TicketSnapshot | undefined;
    if (!selfFiled && pinned && !this.log.get(`intake:${id}`)) deps.tracker = new PinnedTracker(deps.tracker, pinned);
    let result: RunResult;
    try {
      result = await this.hooks.runTicket(deps, id);
    } catch (err) {
      if (!(err instanceof SnapshotChanged)) throw err;
      const why = `changed after it was approved: ${err.changed.join(', ')}. Not started. Remove the label and add it again to approve the new version.`;
      this.queue.set(job.id, 'held', why, { data: { ...job.data, snapshotChanged: true } }, this.now());
      await deps.tracker.comment(id, `snapshot-changed:${id}:${pinned!.hash.slice(0, 12)}`, `Factory did not start this ticket: it changed after it was approved (${err.changed.join(', ')}). Remove the work label and add it again to approve this version.`).catch(() => undefined);
      void this.alert(`snapshot-changed:${id}`, `Factory: ${id} changed after approval`, `${why}`);
      return;
    }
    switch (result.outcome) {
      case 'campaign-drafted':
        this.queue.set(job.id, 'done', result.reason ?? 'campaign drafted', {}, this.now());
        break;
      case 'prs-open':
        this.queue.set(job.id, 'done', `draft PR(s) open, gate ${result.evidence?.gate ?? '?'}`, {}, this.now());
        // Some checks could not run because Docker misbehaved: verify the same commits again later. It costs no agent time.
        if (result.evidence?.flags.some((f) => f.kind === 'infrastructure-fault')) this.scheduleReverify(id, 0);
        // A set merged only in part is the one state nobody verified. Say so loudly, once.
        if (result.notIntegrated?.some((n) => /HALF-MERGED/.test(n))) void this.alert(`half-merged:${id}`, `Factory: ${id} is half merged`, `${result.notIntegrated.join(' ')} Revert PRs were opened for the merged part; a person must check both repos.`);
        break;
      case 'gate-failed':
        this.queue.set(job.id, 'failed', `gate failed: ${(result.reason ?? '').slice(0, 300)}`, {}, this.now());
        await this.alertOnce(`job-failed:ticket:${id}:gate`, id, `Factory: ${id} did not pass the gate`, `${id} ended with a failed gate and no pull request. ${(result.reason ?? '').replace(/\s+/g, ' ').slice(0, 300)} See factory status ${id}.`);
        break;
      case 'needs-info': {
        // A read-only security audit answers with findings, not a question: file each as a draft ticket and close the job.
        const audited = this.fileAuditFindings(job, result.reason ?? '');
        if (audited) {
          this.queue.set(job.id, 'done', audited, {}, this.now());
          break;
        }
        this.queue.set(job.id, 'waiting', `needs an answer: ${(result.reason ?? '').slice(0, 300)}`, { data: { ...job.data, question: result.reason, since: new Date(this.now()).toISOString() } }, this.now());
        break;
      }
      case 'stopped': {
        const why = result.reason ?? '';
        // Given back by the service, not failed by the work: the try is not counted against the job.
        if (why.startsWith('halted')) this.queue.set(job.id, 'queued', why, { notBefore: this.now() + 30_000, attempts: job.attempts - 1 }, this.now());
        else if (/another worker/.test(why)) this.queue.set(job.id, 'queued', why, { notBefore: this.now() + 60_000, attempts: job.attempts - 1 }, this.now());
        else if (/budget|not enabled|is not in security/i.test(why)) {
          // A hold for the day's budget lifts itself on the next UTC day; the other holds wait for a person.
          const daily = /of today's \$[\d.]+ budget/i.test(why);
          this.queue.set(job.id, 'held', why, daily ? { data: { ...job.data, holdReason: 'daily-budget', heldDay: utcDay(this.now()) } } : {}, this.now());
        }
        else this.retryOrFail(job, why);
        break;
      }
    }
    if (['prs-open', 'gate-failed', 'needs-info'].includes(result.outcome) || (result.outcome === 'stopped' && this.queue.get(job.id)?.status !== 'queued')) await this.retro(id, result.outcome);
  }

  /**
   * After a ticket finishes, writes what `factory retro` would: a file of proposals under memory/proposed. Once per ticket, answer
   * round and outcome, so a restart does not write it twice; a ticket that is answered and finishes again gets a fresh one.
   * It reads only the event log and the run folder, costs nothing, and never reaches an agent. A failure here never fails the job.
   */
  private async retro(id: string, outcome: string): Promise<void> {
    if (!this.ctx.config.service.retro) return;
    try {
      await this.log.once(`retro:${id}:${answersFor(this.log, id).length}:${outcome}`, 'retro', id, () => {
        if (this.log.all(id).length === 0) return { written: false };
        const file = writeRetro(this.ctx.paths.workspace, analyse({ ticket: id, log: this.log, stateDir: this.ctx.paths.state }));
        this.say(`${id}: retro written to memory/proposed/${file.split('/').pop()}`);
        return { written: true, file: `memory/proposed/retro-${id}.md` };
      });
    } catch (err) {
      this.say(`${id}: retro failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async runLearn(job: Job): Promise<void> {
    const r = await (this.hooks.learn ?? ((c: Context) => learnFromReviews(this.log, makeCodeHost(c), c.paths.workspace)))(this.ctx);
    this.queue.set(job.id, 'done', `looked at ${r.checked} PR(s); ${r.proposed} new proposed lesson(s)${r.problems.length ? `; ${r.problems.length} problem(s): ${r.problems[0]}` : ''}`, {}, this.now());
    if (r.proposed > 0) void this.alert(`learn:${r.file}`, 'Factory: new lessons proposed from your reviews', `${r.proposed} new line(s) in ${r.file}. Agents do not read them until you approve one with factory remember.`);
  }

  /** Records how the owner's review of each PR stands, for the running quality score. Read-only on the code host. */
  private async runOutcomes(job: Job): Promise<void> {
    const r = await (this.hooks.outcomes ?? ((c: Context) => recordOutcomes(this.log, makeCodeHost(c))))(this.ctx);
    // Every question failing is the host being unreachable or the token wrong: retry, and alert after the last try. One failing PR is a note.
    if (r.checked > 0 && r.problems.length === r.checked) throw new Error(`could not read any PR: ${r.problems[0]}`);
    this.queue.set(job.id, 'done', `asked about ${r.checked} PR(s); ${r.recorded} changed${r.problems.length ? `; ${r.problems.length} could not be read: ${r.problems[0]}` : ''}`, {}, this.now());
  }

  /** Opens one draft PR per repo that deletes the evidence folders of finished tickets. It runs only after the owner approved the job. */
  /** Minutes between tries of a verification that a Docker problem blocked, and how many tries before the owner is told. */
  static readonly REVERIFY_DELAY_MS = 10 * 60_000;
  static readonly REVERIFY_TRIES = 3;

  private scheduleReverify(id: string, tries: number): void {
    this.queue.enqueue(
      { kind: 'republish', target: id, source: 'self', needsApproval: false, dedupeKey: `republish:${id}:${tries}`, data: { tries }, notBefore: this.now() + Service.REVERIFY_DELAY_MS },
      this.now(),
    );
  }

  /**
   * Verifies a ticket's stored commits again and rewrites its pull requests. Used when the first verification could not run some
   * checks because of a Docker problem. If the problem is still there after a few tries, the owner is told once and it is left.
   */
  private async runRepublish(job: Job): Promise<void> {
    const id = job.target;
    const done = Number(job.data.tries ?? 0) + 1;
    const r = await (this.hooks.republish ?? ((c: Context, t: string) => this.republishFor(c, t)))(this.ctx, id);
    const still = r.evidence?.flags.some((f) => f.kind === 'infrastructure-fault') === true;
    if (!still) {
      this.queue.set(job.id, 'done', r.nothing ? 'nothing to re-verify' : `re-verified: gate ${r.evidence?.gate ?? '?'}, level ${r.evidence?.reached ?? '?'}`, {}, this.now());
      return;
    }
    if (done < Service.REVERIFY_TRIES) {
      this.scheduleReverify(id, done);
      this.queue.set(job.id, 'done', `still a Docker problem (try ${done} of ${Service.REVERIFY_TRIES}); trying again in ${Math.round(Service.REVERIFY_DELAY_MS / 60_000)} minutes`, {}, this.now());
      return;
    }
    this.queue.set(job.id, 'done', `a Docker problem still blocks verification after ${done} tries; left for you`, {}, this.now());
    await this.alertOnce(`infra-blocked:${id}`, id, `Factory: Docker problem blocked verification of ${id}`, `Some checks of ${id} could not run, and ${done} tries ten minutes apart did not help. The change itself has not failed any check. Fix Docker (see docs/runbook.md, "When Docker misbehaves"), then run \`factory republish ${id} --force\`.`);
  }

  private async republishFor(c: Context, id: string): Promise<{ evidence?: EvidenceManifest; nothing?: boolean }> {
    const kit = assembleKit(c, { ticketsDir: this.ticketsDir });
    const res = await republish(kit.republishDeps(this.log), id, { force: true });
    return { evidence: res.evidence, nothing: res.nothing };
  }

  private helperNote: string | undefined;

  /** Asks Docker's credential helper whether it answers. A note in service.json while it does not. */
  private async probeDocker(): Promise<void> {
    try {
      const line = await doctorDockerHelper();
      this.helperNote = line.ok ? undefined : `docker seems hung: ${line.detail.slice(0, 220)}`;
    } catch {
      this.helperNote = undefined;
    }
  }

  private async runEvidencePrune(job: Job): Promise<void> {
    const r = await (this.hooks.evidencePrune ?? (async (c: Context) => {
      const codehost = makeCodeHost(c);
      const d = { ctx: c, log: this.log, codehost };
      return openPrunePrs(d, await planPrune(d));
    }))(this.ctx);
    this.queue.set(job.id, 'done', r.opened.length ? `opened ${r.opened.map((o) => `${o.repo}#${o.number} (${o.tickets.length} ticket(s))`).join(', ')}` : `nothing to prune${r.skipped.length ? `: ${r.skipped[0]}` : ''}`, {}, this.now());
  }

  /** Rewrites a repo's standing summary when what it is built from changed. Needs no model. */
  private runKnowledge(job: Job): void {
    const r = refreshKnowledge(this.ctx, job.target);
    this.queue.set(job.id, 'done', r.changed ? `rewrote ${r.file}` : 'already up to date', {}, this.now());
  }

  /** Backs up the memory, event log and queue, and keeps only the newest few. A failed backup alerts the owner. */
  private async runBackup(job: Job): Promise<void> {
    try {
      const made = await (this.hooks.backup ?? ((c: Context) => createBackup(c.paths.state, backupDir(c), new Date(this.now()), { workspaceDir: c.paths.workspace })))(this.ctx);
      const removed = pruneBackups(backupDir(this.ctx), this.ctx.config.service.backup.keep, workspaceId(this.ctx.paths.state));
      this.queue.set(job.id, 'done', `wrote ${made.file}${removed ? `; removed ${removed} old` : ''}`, {}, this.now());
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.queue.set(job.id, 'failed', `backup failed: ${why.slice(0, 300)}`, {}, this.now());
      void this.alert('backup-failed', 'Factory: the backup failed', `${why.slice(0, 400)}. The last good backup is still there; the memory and the log are not backed up since.`);
    }
  }

  /** An alert that is sent once for what it is about, through the event log, so a restart does not send it again. */
  private async alertOnce(key: string, ticket: string, title: string, body: string): Promise<void> {
    try {
      await this.log.once(`alert:${key}`, 'alert', ticket, async () => {
        await this.alert(key, title, body);
        return { sent: true };
      });
    } catch {
      // alerting must never stop the service
    }
  }

  /** Sends an alert; a failing channel never reaches the caller. */
  private async alert(key: string, title: string, body: string): Promise<void> {
    try {
      await this.alerter.send({ key, title, body });
    } catch {
      // alerting must never stop the service
    }
  }

  /** Warns once a day when spend passes the configured share of the daily budget. */
  private async checkBudget(): Promise<void> {
    const { dailyUsd } = this.ctx.config.budgets;
    const spent = new Limits(this.log, this.ctx.config.budgets, () => readProxyLedger(this.ctx.paths.state)).dailySpend(new Date(this.now()));
    if (spent >= dailyUsd * this.ctx.config.service.alerts.budgetWarnAt) {
      await this.alert(`budget:${new Date(this.now()).toISOString().slice(0, 10)}`, 'Factory: daily budget nearly used', `$${spent.toFixed(2)} of $${dailyUsd} spent today. New agent runs stop at the limit.`);
    }
  }

  private async runMaintain(job: Job): Promise<void> {
    const r = await this.hooks.maintain(this.ctx, job.target);
    let filed = 0;
    let skipped = 0;
    if (r.outcome === 'blocked') {
      for (const draftId of r.tickets) {
        const file = join(r.dir, 'tickets', `${draftId}.json`);
        if (!existsSync(file)) continue;
        // The daily limit is on tickets the factory files for itself. Over it, the draft stays in the maintain folder.
        if (this.queue.selfMadeSince(this.now() - DAY_MS) >= this.ctx.config.service.selfMadeMaxPerDay) {
          skipped++;
          continue;
        }
        const draft = JSON.parse(readFileSync(file, 'utf8')) as { id: string; title: string; description: string };
        const key = `maintain-ticket:${job.target}:${draft.title}`;
        const id = this.nextSelfId('MAINT');
        const res = this.queue.enqueue({ kind: 'ticket', target: id, source: 'self', dedupeKey: key, data: { ticket: { ...draft, id }, from: `maintain ${job.target} at ${r.sha.slice(0, 12)}` } }, this.now());
        if (res.created) filed++;
      }
    }
    this.queue.set(job.id, 'done', `${r.outcome}${filed ? `; filed ${filed} ticket(s) for approval` : ''}${skipped ? `; ${skipped} draft(s) kept off the queue: daily limit` : ''}`, {}, this.now());
  }

  private nextSelfId(base: string): string {
    // Under Jira a self-filed id carries a project part longer than Jira allows (10 letters by default), so it cannot be an issue key.
    const prefix = this.ctx.config.adapters.tracker === 'file' ? base : `FACTORY${base === 'SEC' ? 'SECURITY' : base}`;
    const re = new RegExp(`^${prefix}-(\\d+)$`);
    const used = this.queue
      .list()
      .map((j) => re.exec(j.target)?.[1])
      .filter((n): n is string => !!n)
      .map(Number);
    return `${prefix}-${(used.length ? Math.max(...used) : 0) + 1}`;
  }

  /**
   * The findings of a `security-audit` ticket, filed as `security-fix` tickets that wait for the owner. Only findings that name
   * a repo in the service map are filed, at most the daily limit. Returns the job's closing note, or undefined when the
   * answer is not an audit's.
   */
  private fileAuditFindings(job: Job, reason: string): string | undefined {
    if (!hasFindings(reason)) return undefined;
    const { findings, problems } = parseFindings(reason);
    let filed = 0;
    let over = 0;
    let unknownRepo = 0;
    for (const { ticket, key, repo } of ticketsFromFindings(findings)) {
      if (!this.ctx.serviceMap.repos[repo]) unknownRepo++;
      else if (this.queue.selfMadeSince(this.now() - DAY_MS) >= this.ctx.config.service.selfMadeMaxPerDay) over++;
      else if (this.fileSelfTicket({ ...ticket, id: this.nextSelfId('SEC') }, key, `security audit ${job.target}`)) filed++;
    }
    return `security audit: ${findings.length} finding(s); filed ${filed} security-fix ticket(s) for approval${over ? `; ${over} over the daily limit` : ''}${unknownRepo ? `; ${unknownRepo} named a repo that is not in the service map` : ''}${problems.length ? `; ${problems.length} line(s) not understood` : ''}`;
  }

  /** Files a ticket for the owner to approve, within the daily limit. Returns false when over the limit or already queued. */
  private fileSelfTicket(ticket: { id: string }, key: string, from: string): boolean {
    if (this.queue.selfMadeSince(this.now() - DAY_MS) >= this.ctx.config.service.selfMadeMaxPerDay) return false;
    return this.queue.enqueue({ kind: 'ticket', target: ticket.id, source: 'self', dedupeKey: key, data: { ticket, from } }, this.now()).created;
  }

  /** Vulnerability scans, the alert inbox and the labelled backlog. Everything filed here waits for approval, except backlog. */
  private async runTriggers(): Promise<number> {
    let added = 0;
    for (const t of this.ctx.config.service.triggers) {
      if (t.type === 'vulnerability') {
        if (!this.ctx.config.security.dependencyBumps.enabled) continue;
        const repos = t.repos.length ? t.repos : Object.keys(this.ctx.serviceMap.repos);
        for (const repo of repos) {
          if (!this.ctx.serviceMap.repos[repo]) continue;
          if (this.now() - this.queue.lastCreated('scan', repo) < t.everyHours * 3_600_000) continue;
          if (this.queue.enqueue({ kind: 'scan', target: repo, source: 'self', needsApproval: false, dedupeKey: `scan:${repo}` }, this.now()).created) added++;
        }
      } else if (t.type === 'inbox') added += this.readInbox();
      else if (t.type === 'backlog') added += await this.readBacklog(t.label, t.everyMinutes);
    }
    // A webhook's "poll now" has been honoured by every backlog trigger of this tick.
    this.pollBacklogNow = false;
    return added;
  }

  private readInbox(): number {
    const dir = join(this.ctx.paths.workspace, 'inbox');
    if (!existsSync(dir)) return 0;
    let added = 0;
    const move = (file: string, to: string): void => {
      mkdirSync(join(dir, to), { recursive: true });
      renameSync(join(dir, file), join(dir, to, file));
    };
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      let alert;
      try {
        alert = AlertSchema.parse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      } catch {
        move(file, 'rejected');
        this.say(`inbox: ${file} is not a valid alert; moved to inbox/rejected`);
        continue;
      }
      const ticket = ticketFromAlert(alert, this.nextSelfId('ALERT'));
      // Over the daily limit the file stays where it is and is tried again after the window moves on.
      if (this.queue.selfMadeSince(this.now() - DAY_MS) >= this.ctx.config.service.selfMadeMaxPerDay) break;
      this.fileSelfTicket(ticket, alertKey(alert), `alert from ${alert.source}`);
      move(file, 'processed');
      added++;
    }
    return added;
  }

  /** A held job whose ticket changed after approval is started again only if an owner added the label again after that. */
  private async reapprove(job: Job, label: string): Promise<void> {
    const old = job.data.snapshot as TicketSnapshot | undefined;
    if (job.status !== 'held' || !job.data.snapshotChanged || !old || !this.tracker.snapshot) return;
    try {
      const now = await this.tracker.snapshot(job.target, label);
      if (!old.approvedAt || !now.approvedAt || now.approvedAt <= old.approvedAt) return;
      this.queue.set(job.id, 'queued', 'approved again after the change', { data: { ...job.data, snapshot: now, snapshotChanged: false } }, this.now());
      this.say(`${job.target}: approved again, queued`);
    } catch {
      // try again next poll
    }
  }

  private async readBacklog(label: string, everyMinutes: number): Promise<number> {
    // One timer per label: two backlog triggers must not reset each other's clock. A webhook's "poll now" applies to all.
    const last = this.lastBacklogPoll.get(label) ?? 0;
    if ((this.now() - last < everyMinutes * 60_000 && !this.pollBacklogNow) || !this.tracker.listByLabel) return 0;
    this.lastBacklogPoll.set(label, this.now());
    let added = 0;
    let ids: string[];
    try {
      ids = await this.tracker.listByLabel(label);
    } catch (err) {
      // A list that could not be read in full (a search cut off at the page limit, Jira down) starts nothing and says so.
      const why = err instanceof Error ? err.message : String(err);
      this.say(`backlog "${label}": ${why}`);
      void this.alert(`backlog-failed:${label}`, `Factory: could not read the "${label}" backlog`, `${why.slice(0, 400)}. Nothing was started from it this time.`);
      return 0;
    }
    if (this.tracker.problems?.length) void this.alert(`backlog-problems:${label}`, `Factory: ${this.tracker.problems.length} ticket(s) in the "${label}" backlog could not be judged`, this.tracker.problems.slice(0, 5).join('; '));
    for (const id of ids) {
      const existing = this.queue.list().find((j) => j.kind === 'ticket' && j.target === id);
      if (existing) {
        await this.reapprove(existing, label);
        continue;
      }
      if (this.log.get(`intake:${id}`)) continue;
      // A person put the label on it, so it is queued like a ticket a person added. What they approved is pinned with it.
      let snapshot: TicketSnapshot | undefined;
      try {
        snapshot = await this.tracker.snapshot?.(id, label);
      } catch (err) {
        this.say(`backlog "${label}": could not pin ${id}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (this.queue.enqueue({ kind: 'ticket', target: id, source: 'human', dedupeKey: `ticket:${id}`, data: snapshot ? { snapshot } : {} }, this.now()).created) added++;
    }
    return added;
  }

  private async runScan(job: Job): Promise<void> {
    const repo = job.target;
    const cfg = this.ctx.serviceMap.repos[repo];
    if (!cfg) throw new Error(`unknown repo ${repo}`);
    const scan =
      (await this.hooks.scan?.(this.ctx, repo)) ??
      (await (async () => {
        await syncBranchFromOrigin(cfg.path, cfg.defaultBranch);
        const sha = await revParse(cfg.path, `refs/heads/${cfg.defaultBranch}`);
        if (!sha) return { unsupported: `branch ${cfg.defaultBranch} not found` };
        const dir = mkdtempSync(join(tmpdir(), 'factory-scan-'));
        await cloneAt(cfg.path, sha, dir);
        const one = await scanOne(this.ctx, repo, dir);
        // A repo that opted in (`scan.osv`) also gets OSV-Scanner's findings, so an advisory only OSV knows becomes a ticket too.
        return cfg.scan?.osv ? withOsv(one, dir) : one;
      })());
    if (!scan.advisories) {
      this.queue.set(job.id, 'done', `could not scan: ${scan.unsupported}`, {}, this.now());
      return;
    }
    // Findings about the toolchain image (pip itself) are not the repo's to fix. Patched versions are looked up here, outside the sandbox,
    // from GitHub's public advisory database, so the ticket tells the agent (which has no network) what to raise each package to.
    const own = scan.advisories.filter((a) => !isToolchainFinding(a));
    const advisories = this.hooks.scan ? own : await withPatchedVersions(own, (url, init) => fetch(url, init), process.env.GITHUB_TOKEN);
    let filed = 0;
    let over = 0;
    for (const { ticket, key } of ticketsFromAdvisories(repo, advisories)) {
      if (this.queue.selfMadeSince(this.now() - DAY_MS) >= this.ctx.config.service.selfMadeMaxPerDay) over++;
      else if (this.fileSelfTicket({ ...ticket, id: this.nextSelfId('SEC') }, key, `vulnerability scan of ${repo}`)) filed++;
    }
    this.queue.set(job.id, 'done', `${scan.advisories.length} known vulnerabilit${scan.advisories.length === 1 ? 'y' : 'ies'}; filed ${filed} bump ticket(s) for approval${over ? `; ${over} over the daily limit` : ''}`, {}, this.now());
  }

  /** What `factory queue` and a monitor read. */
  private writeStatus(state: string): void {
    const counts: Record<string, number> = {};
    for (const j of this.queue.list()) counts[j.status] = (counts[j.status] ?? 0) + 1;
    mkdirSync(this.ctx.paths.state, { recursive: true });
    // A Docker command that normally answers in seconds and has run for minutes, or a credential helper that does not answer.
    const slow = slowDockerCommands();
    const dockerNote = slow.length > 0 ? `docker seems hung: ${[...new Set(slow)].join(', ')} has been running for over five minutes` : this.current ? this.helperNote : undefined;
    writeFileSync(join(this.ctx.paths.state, 'service.json'), JSON.stringify({ at: new Date(this.now()).toISOString(), pid: process.pid, state, current: this.current, lastError: this.lastError, jobs: counts, ...(dockerNote ? { dockerNote } : {}) }, null, 2));
  }

  close(): void {
    this.queue.close();
    this.log.close();
  }
}

import { UiConfigSchema } from './design/library.js';
import { DOC_GLOBS } from './primitives/doc-globs.js';
import { AlertsConfigSchema } from './service/alert.js';
import { TriggerSchema } from './service/triggers.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { envOr } from './util/env.js';
import { parse } from 'yaml';
import { deepMerge, defaultsFile, readDefaults } from './defaults.js';
import { z } from 'zod';
import { DEFAULT_DEPENDENCY_PATHS } from './sandbox/dependency-files.js';

export const RepoSchema = z.object({
  /** Clone source. A local path for the local code host; a URL once a real host is wired in. */
  path: z.string(),
  defaultBranch: z.string().default('main'),
  /** `owner/name` on GitHub. Needed only when the code host adapter is `github`. */
  github: z.string().regex(/^[^/\s]+\/[^/\s]+$/).optional(),
  /** Compose service name this repo builds. */
  service: z.string(),
  /**
   * Every service name a journey may use as a `target` for this repo, when it runs more than one service (for example an
   * API and a dashboard). When empty, the only target is `service`. The plane rejects a plan whose journey names any other target.
   */
  targets: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).default([]),
  /** Repos whose API this one calls. Providers are built before consumers. */
  consumes: z.array(z.string()).default([]),
  commands: z.object({
    install: z.string(),
    l0: z.string(),
    l1: z.string(),
    /** Prefix for running a subset of test files; the file list is appended. */
    testFiles: z.string(),
    /**
     * Optional. A command that mutation-tests the files the ticket changed and writes a result file (see
     * `src/verify/mutation.ts` for the contract). Advisory: it can flag a pull request, never fail it. Leave it out to skip.
     */
    mutation: z.string().optional(),
    /**
     * Optional. A command that finds code and packages nothing uses and writes knip's JSON report to `FACTORY_UNUSED_OUT` (see
     * `src/verify/unused.ts`). For a JS or TS repo: `npx --yes knip --no-exit-code --no-progress --reporter json > "$FACTORY_UNUSED_OUT"`.
     * Run on the base and the candidate; only what the change introduced is flagged. Advisory: it never fails a pull request.
     */
    unused: z.string().optional(),
    /**
     * Optional. A command that scans the code with a static analyser and writes Semgrep's JSON report to `FACTORY_SAST_OUT` (see
     * `src/verify/sast.ts`). Semgrep OSS needs no account: `semgrep scan --config p/default --json --quiet --metrics=off . > "$FACTORY_SAST_OUT"`
     * (the rules download needs the network in the toolchain container). Run on the base and the candidate; only what the change
     * introduced is flagged. Advisory: it never fails a pull request.
     */
    sast: z.string().optional(),
    /**
     * Optional. Tests that need a real Postgres (the ones a repo skips when `DB_DSN` is not set). The plane starts a throwaway
     * database, runs this command with `DB_BACKEND`, `DB_DSN`, `AUTH_DB_DSN`, `SCRIPT_QUEUE_DB_BACKEND` and `PG_INTEGRATION_TEST=1`
     * set, and removes it (check `P1`). It runs once the unit tests pass. Leave it out to skip.
     */
    postgres: z.string().optional(),
    /**
     * Optional. Applies a migration to the repo's synthetic seed and checks the result (and, if the migration can be undone,
     * the undo). Run by `factory campaign` for a step marked `rehearse`, in a container with no network after the install,
     * and never against a real database. Exit 0 means the rehearsal passed. Leave it out and no step can be rehearsed.
     */
    rehearse: z.string().optional(),
  }),
  /** Folder under docker/ with this repo's own toolchain Dockerfile (for example `python`). Defaults to the shared Node image. */
  toolchain: z.string().regex(/^[a-z][a-z0-9-]*$/).optional(),
  testGlobs: z.array(z.string()).default(['**/*.spec.ts', '**/*.test.ts', '**/*.test.tsx']),
  allowedPaths: z.array(z.string()).default(['**']),
  /** A repo with a component library (shadcn, Storybook). Agents get an index of it, and a new component needs a story and a test. */
  ui: UiConfigSchema.optional(),
  /**
   * How this repo takes part in the integration stack. Leave it out for a repo with nothing to boot (a library, a CLI,
   * a script collection): it is then checked at L0 to L2 only, and L3, L4 and sealed cases are "not applicable" for it.
   */
  stack: z.object({
    /** Dockerfile in the factory repo, relative to its root. A patch cannot change how the stack is built. */
    dockerfile: z.string(),
    /** Compose variable that receives the built image tag. */
    imageEnv: z.string(),
    /** Partial-integration run for when this repo changes. */
    l3: z.object({
      profile: z.string(),
      journeys: z.string(),
      /** Compose variable that receives the provider's spec path, for a mocked provider. */
      specEnv: z.string().optional(),
    }),
    /** Full-stack run. Defaults to the shared `full` profile and `journeys/l4`. Repos in one change must agree. */
    l4: z.object({ profile: z.string(), journeys: z.string(), /** Folder under `sealed/` holding this stack's sealed cases. Default: `sealed/cases`. */ sealed: z.string().regex(/^[a-z][a-z0-9-]*$/).refine((v) => v !== 'proposed', 'proposed is the quarantine folder for drafted cases; pick another name').optional() }).optional(),
  }).optional(),
  /**
   * Which parts of the repo are scanned for known vulnerable dependencies, and how. Leave it out and the plane looks for package
   * manifests (up to three folders deep) and scans each one in its own ecosystem. Name targets here to scan exactly those, or to
   * say how a target is scanned: `commands` replace the scanner's own, run in the target's folder, and the last must print the
   * ecosystem's audit report (npm audit, pnpm audit, pip-audit or govulncheck JSON) on standard output.
   */
  scan: z
    .object({
      /** Also ask OSV-Scanner (no account needed) in `factory scan` and in the vulnerability trigger, and merge its findings with the native scanners'. */
      osv: z.boolean().default(false),
      targets: z
        .array(
        z.object({
          path: z
            .string()
            .regex(/^(\.|[A-Za-z0-9_-][A-Za-z0-9._/-]*)$/)
            .refine((p) => !p.split('/').includes('..'), 'a scan target path stays inside the repo')
            .default('.'),
          ecosystem: z.enum(['node', 'python', 'go', 'rust']),
          commands: z.array(z.string().min(1)).min(1).optional(),
        }),
        )
        .optional(),
    })
    .optional(),
  contract: z
    .object({
      provides: z.object({ generate: z.string(), spec: z.string() }).optional(),
      consumes: z.object({ from: z.string(), generate: z.string(), output: z.string(), specEnv: z.string() }).optional(),
    })
    .default({}),
});
export type RepoConfig = z.infer<typeof RepoSchema>;

/** A repository's name in the service map: it becomes a folder name and a service name, so no path separators, spaces or non-ASCII. */
export const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const ServiceMapSchema = z.object({
  repos: z.record(z.string().regex(REPO_NAME, 'is not a safe repository name: use letters, digits, dot, dash and underscore, starting with a letter or digit'), RepoSchema),
});
export type ServiceMap = z.infer<typeof ServiceMapSchema>;

export const ConfigSchema = z.object({
  /** Which outside systems the factory talks to. The defaults are the local stand-ins. */
  adapters: z
    .object({
      tracker: z.enum(['file', 'jira']).default('file'),
      codehost: z.enum(['local', 'github']).default('local'),
      /** Jira site, for example `https://your-site.atlassian.net`. Credentials come from JIRA_EMAIL and JIRA_API_TOKEN. */
      jiraBaseUrl: z.string().url().optional(),
      /** Jira account ids whose labels start work and whose comments answer questions. Required for the backlog trigger and ask-and-wait. */
      jiraOwners: z.array(z.string()).default([]),
      /** The Jira project `factory ticket new` writes into (for example FAC). Not used to choose which tickets run. */
      jiraProject: z.string().optional(),
      /** Only for GitHub Enterprise Server. The token comes from GITHUB_TOKEN. */
      githubApiUrl: z.string().url().optional(),
      githubGitUrl: z.string().url().optional(),
      /**
       * GitHub logins whose approval counts for a merge. When it is empty, an approval counts only from
       * the repo's owner, a member or a collaborator, and never from the pull request's own author.
       */
      githubApprovers: z.array(z.string()).optional(),
    })
    .default({}),
  /**
   * Autonomous merging. Off unless `integrationBranch` is set. That branch must not deploy: a merge into
   * main or master is refused in code, whatever is configured here.
   */
  autonomy: z
    .object({
      /** Must be named `factory-integration` (optionally with a suffix): a deploying branch cannot be configured by accident. */
      integrationBranch: z
        .string()
        .regex(/^factory-integration([/.-][A-Za-z0-9._/-]+)?$/, 'the integration branch must be named factory-integration (or factory-integration-<name>)')
        .optional(),
      /** How long to wait for the repo's own CI on the merge commit before giving up on a verdict. */
      postMergeWaitSeconds: z.number().int().min(0).default(900),
      postMergePollSeconds: z.number().int().positive().default(20),
    })
    .default({}),
  /**
   * Security fixes. A dependency bump is a ticket labelled `security-bump`. It is refused unless enabled here. When it runs, a
   * patch may change only dependency manifests and lock files, and the verification plane scans the base and the candidate
   * for known vulnerabilities and fails a bump that fixes nothing or adds a new one. Secret rotation is never done.
   */
  security: z
    .object({
      dependencyBumps: z
        .object({
          enabled: z.boolean().default(false),
          /** Repos that may take a bump. Empty means every repo in the service map. */
          repos: z.array(z.string()).default([]),
        })
        .default({}),
      /** OSV-Scanner, the second opinion in `factory scan`. The image is a released tag (never `latest`); change it to take a newer one. */
      osv: z.object({ image: z.string().min(1).default('ghcr.io/google/osv-scanner:v2.7.1') }).default({}),
    })
    .default({}),
  /** The long-running `factory serve` process. Every field has a safe default. */
  service: z
    .object({
      /** How agents run: `docker` (needs ANTHROPIC_API_KEY) or `handoff:<dir>`. */
      runner: z.string().default('docker'),
      /** Jobs one workspace runs at once. Tickets in different repos could run together; one is the safe default. */
      concurrency: z.number().int().positive().default(1),
      pollSeconds: z.number().positive().default(5),
      /** How long a ticket waits for an answer to a needs-info question before it is closed as unanswered. */
      waitingTimeoutHours: z.number().positive().default(72),
      /** Tries before a failing job is left for a person. */
      maxAttempts: z.number().int().positive().default(2),
      /** Jobs the factory files for itself (from maintain, feeds, alerts) wait for approval, and at most this many per day. */
      selfMadeMaxPerDay: z.number().int().min(0).default(5),
      /** Periodic jobs. `repo` omitted means every repo in the service map. */
      /** Where to tell the owner that something needs a person. */
      alerts: AlertsConfigSchema,
      /** A small HTTP listener for alert and Jira webhooks. Off unless a port is given. */
      webhook: z
        .object({
          port: z.number().int().min(1).max(65535),
          bind: z.string().default('127.0.0.1'),
          /** Name of the secret holding the shared signing key. */
          secret: z.string().default('FACTORY_WEBHOOK_SECRET'),
          maxPerMinute: z.number().int().positive().default(30),
        })
        .optional(),
      schedule: z.array(z.object({ job: z.enum(['maintain', 'learn', 'knowledge', 'backup', 'outcomes', 'evidence-prune']), repo: z.string().optional(), everyHours: z.number().positive() })).default([]),
      /**
       * The running quality score: every few hours the service asks the code host how each PR it opened stands (merged, merged after
       * edits, closed, open) and records it. On by default with a GitHub code host, every 6 hours; a `schedule` entry for `outcomes`
       * changes the interval. It only reads.
       */
      outcomes: z.object({ enabled: z.boolean().default(true) }).default({}),
      /** Where `backup` puts its archives (default: `backups/` in the state folder; use another disk) and how many it keeps. */
      backup: z.object({ dir: z.string().optional(), keep: z.number().int().positive().default(7) }).default({}),
      /** After a ticket finishes, write memory/proposed/retro-<TICKET>.md like `factory retro` does. Nothing is promoted without the owner. */
      retro: z.boolean().default(true),
      /** Other ways to start work: vulnerability scans, an inbox of alerts, a labelled backlog. See service/triggers.ts. */
      triggers: z.array(TriggerSchema).default([]),
    })
    .default({}),
  models: z
    .object({
      investigator: z.string(),
      coder: z.string(),
      reviewer: z.string(),
      /** Where the Claude models are reached: with an Anthropic API key (default) or through Amazon Bedrock. */
      provider: z.enum(['anthropic', 'bedrock']).default('anthropic'),
      /** Used only when `provider` is `bedrock`. */
      bedrock: z
        .object({
          /** The AWS region of the Bedrock endpoint, for example us-east-1. */
          region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/, 'an AWS region such as us-east-1').optional(),
          /** Our model name (as in investigator, coder, reviewer) to the Bedrock model id or inference profile id that serves it. */
          modelIds: z.record(z.string().min(1)).default({}),
          /** An AWS profile name, used to fetch short-lived credentials with the aws CLI (for example after `aws sso login`). */
          profile: z.string().min(1).optional(),
        })
        .default({}),
    })
    .superRefine((m, ctx) => {
      if (m.provider === 'bedrock' && !m.bedrock.region) ctx.addIssue({ code: 'custom', path: ['bedrock', 'region'], message: 'set models.bedrock.region (for example us-east-1) when models.provider is bedrock' });
    }),
  budgets: z.object({
    perTicketUsd: z.number().positive(),
    dailyUsd: z.number().positive(),
    maxConcurrentAgents: z.number().int().positive(),
    /** Charged when an agent run dies without reporting its cost, so a crashing run is never free. */
    unknownRunCostUsd: z.number().min(0),
  }),
  /** USD per million tokens, by model. Used to estimate a run's cost while it is still running. */
  pricing: z.record(z.object({ input: z.number().min(0), output: z.number().min(0), cacheRead: z.number().min(0), cacheWrite: z.number().min(0) })).default({}),
  agent: z.object({
    image: z.string(),
    cpus: z.number().positive(),
    memory: z.string(),
    /**
     * Sizes of the two writable in-memory disks. A Python repo's dependencies can need several hundred MB under the home folder;
     * 256 MB ran out ("No space left on device"). They are RAM, so a full disk counts against `memory`: raise that with them.
     */
    tmpSize: z.string().regex(/^\d+[mg]$/).default('768m'),
    homeSize: z.string().regex(/^\d+[mg]$/).default('768m'),
    timeoutMinutes: z.number().positive(),
    maxTurns: z.number().int().positive(),
    /**
     * Lets the investigator and the coder look at the running app in a browser: a throwaway stack of the BASE commit on a network with
     * no route out, and a `browse` command that talks to a Playwright sidecar on a network shared with the agent only. Off by default.
     * What an agent sees is never evidence: the plane still runs and judges the journeys itself, on exact commits.
     */
    browser: z
      .object({
        enabled: z.boolean().default(false),
        /** How long the stack may take to build and boot. A stack that is not up by then is skipped and the agent is told so. */
        timeoutMinutes: z.number().positive().default(15),
        /** Docker's own memory in GB, below which a stack and an agent are not run side by side. The agent is told the browser is unavailable. */
        minDockerMemoryGb: z.number().positive().default(6),
      })
      .default({}),
    /**
     * Agent Skills (SKILL.md folders, the agentskills.io format Claude Code reads) for the investigator and the coder. Off by default.
     * They are instructions only, reviewed and pinned: no scripts, no executable files. The reviewer never gets any, so its view stays
     * independent. Delivered read-only at /workspace/.claude/skills, where Claude Code discovers project skills; the agent cannot change them
     * and they are never part of a patch. `vendored` names the vendored skills to offer (empty means every valid one the role may have);
     * `workspace` also offers the owner's own skills from `<workspace>/skills/`.
     */
    skills: z
      .object({
        enabled: z.boolean().default(false),
        vendored: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/)).default([]),
        workspace: z.boolean().default(true),
        /** At most this many skills are offered to one agent: every skill's description sits in its context. */
        maxSkills: z.number().int().min(1).max(40).default(16),
      })
      .default({}),
    /**
     * Who chooses the playbook. `agent` (the default): the investigator reads an index of the playbooks and skills and names the one that
     * fits, or designs a procedure with `figure-it-out`; an owner's `playbook:<name>` label and the control labels still decide. `label-only`
     * is the old rule: the engine picks from the label, the control labels and the ticket kind, and the agent's choice is only recorded.
     */
    playbookChoice: z.enum(['label-only', 'agent']).default('agent'),
  }),
  patch: z.object({
    maxBytes: z.number().int().positive(),
    maxFiles: z.number().int().positive(),
    protectedPaths: z.array(z.string()),
    /** Dependency manifests and lock files an agent may not change. Defaults to the built-in list for every ecosystem. */
    dependencyPaths: z.array(z.string()).default(DEFAULT_DEPENDENCY_PATHS),
    /** Lets a patch change dependencies. Off by default: that is a decision for a person. */
    allowDependencyChanges: z.boolean().default(false),
    /**
     * Lets a patch edit the `scripts` block of a package.json and nothing else in it (on by default). Install-time and publish
     * hooks, scripts that fetch from the network or run an unpinned package, and any other manifest field are still refused.
     */
    allowScriptEdits: z.boolean().default(true),
    /**
     * With `allowDependencyChanges`, a patch may change only dependency fields of a package.json. A workspace that is carrying out a
     * migration can list more fields it allows: `scripts` (still refused if it adds an install, publish or pack hook, or a script that
     * fetches from the network or runs an unpinned package), `engines` and `type`. Off by default, and never applied to a security bump.
     */
    allowManifestFields: z.array(z.enum(['scripts', 'engines', 'type'])).default([]),
    /** Files a repo's .gitignore matches are left out of a patch, except new ones under these paths (documentation by default). */
    includeIgnored: z.array(z.string()).default(DOC_GLOBS),
  }),
  /** Campaigns (a series of pull-request steps). */
  campaign: z
    .object({
      /**
       * Labels put on the Jira issue made for each step, besides `campaign:<id>`. Empty by default, and `factory` is never added unless
       * it is listed here: the service polls that label, so a step carrying it could be started by another workspace.
       */
      stepLabels: z.array(z.string()).default([]),
    })
    .default({}),
  /** How the pull request looks on the code host. */
  prset: z
    .object({
      /**
       * What the `factory/verification` commit status shows when the gate is "flagged" (the proof is incomplete and a person should look;
       * nothing failed). `pending` shows yellow, `failure` red, `success` green. `success` still never lets the factory merge on its own:
       * `mergeable` and `integrate` read the status text and treat "Needs a human look" as not passed. A gate that FAILED is always red.
       */
      flaggedStatus: z.enum(['pending', 'failure', 'success']).default('pending'),
    })
    .default({}),
  /**
   * Evidence in the repository. When on, every pull request for a ticket whose checks ran browser journeys gets ONE extra commit
   * from the factory (never from an agent) on top of the verified commit, holding a folder `<dir>/<TICKET>/` with an index, a few
   * screenshots and a GIF per journey, so a reviewer sees what the browser did without leaving the PR. The change is only inside
   * that folder, so the verified evidence still applies to the head. Off by default: turning it on adds a commit to every such PR.
   * `factory evidence prune` (and a weekly self-filed job) opens a PR that deletes the folders of finished tickets after `keepDays`;
   * that removes files from the tree, not from git history, so the caps are small on purpose.
   */
  evidence: z
    .object({
      enabled: z.boolean().default(false),
      dir: z.string().min(1).default('factory-evidence'),
      /** Total size of one ticket's folder. Over it, videos go first, then GIFs (longest first), then screenshots from the end. */
      maxKb: z.number().int().positive().default(4000),
      /** At most this many screenshots per ticket, each at most 150 KB and 960 px wide. */
      maxScreenshots: z.number().int().min(0).max(40).default(8),
      /** Folders of finished tickets older than this many days are listed by `factory evidence prune`. */
      keepDays: z.number().positive().default(7),
      /** The image that turns the recorded videos into GIFs and shrinks screenshots (ffmpeg). Built from docker/evidence on first use. */
      image: z.string().default('factory-evidence:0.2.0'),
    })
    .default({}),
  verification: z.object({
    /**
     * An image build, pull or stack boot that fails because Docker or the registry misbehaved (a hung credential helper, a rate limit,
     * a full disk, a dropped connection) is tried again this many more times, waiting `infraBackoffSeconds` times the attempt number
     * between tries. If it still fails the level is "not run: infrastructure", never failed: nothing was learned about the change.
     */
    infraRetries: z.number().int().min(0).max(5).default(2),
    infraBackoffSeconds: z.number().min(0).default(20),
    image: z.string(),
    /** Journey runner with Playwright and a headless Chromium. */
    journeyImage: z.string().default('factory-journey:0.2.0'),
    stackBootTimeoutSeconds: z.number().int().positive(),
    commandTimeoutMinutes: z.number().positive(),
    repairRounds: z.number().int().min(0),
    /**
     * Extra rounds the reviewer's `fixable` requests may buy. Each runs the coder, the whole verification plane and a new
     * review, and is paid for from the ticket's budget. 0 turns it off. If a fix round is worse, the earlier candidate is used.
     */
    reviewFixRounds: z.number().int().min(0).max(3).default(1),
    /**
     * When true, a pull request whose ticket has a requirement the plane could not show (claimed only, not shown, or none listed) is flagged
     * for the owner. It flags and never fails: the table of requirements is evidence for you, and you decide. Off by default.
     */
    requireRequirementsShown: z.boolean().default(false),
    /** How surviving mutants are judged for a repo that has `commands.mutation`. Advisory: a low score flags, it never fails. */
    mutation: z
      .object({
        minMutants: z.number().int().min(1).default(5),
        minKilledRatio: z.number().min(0).max(1).default(0.6),
        timeoutMinutes: z.number().positive().default(10),
      })
      .default({}),
    /** Limits for `commands.unused` (check U1). Advisory: it flags, it never fails. */
    unused: z.object({ timeoutMinutes: z.number().positive().default(10) }).default({}),
    /** Limits for `commands.sast` (check S1). Advisory: it flags, it never fails. */
    sast: z
      .object({
        timeoutMinutes: z.number().positive().default(10),
        /**
         * A tool image to run `commands.sast` in, with the checkout copied in, instead of the repo's own toolchain image. Use it for
         * a repo whose toolchain has no Python (the shared Node image has none), for example `semgrep/semgrep:1.99.0`. Pin a version.
         * The image needs `sh` and `sleep`; the rules download needs the network. The repo's install command is not run in it.
         */
        image: z.string().min(1).optional(),
      })
      .default({}),
    /** The throwaway Postgres behind `commands.postgres` (check P1). The image is pinned here. */
    postgres: z
      .object({
        image: z.string().min(1).default('postgres:16-alpine'),
        startTimeoutSeconds: z.number().int().positive().default(60),
        timeoutMinutes: z.number().positive().default(10),
      })
      .default({}),
    /** How many full stacks the plane may run at once (the hidden cases, the everyday journeys and the repro each get their own). A stack idles at about 170 MB. */
    stackConcurrency: z.number().int().min(1).max(8).default(3),
  }),
});
export type FactoryConfig = z.infer<typeof ConfigSchema>;

export interface Paths {
  /** The factory (engine) repo root: images, the journey runner, the base stack, demo fixtures. */
  root: string;
  /**
   * The workspace: everything that belongs to one group of projects. Its service map, config, profiles, journeys,
   * sealed cases, stack additions and state. The engine never contains a workspace's project files.
   */
  workspace: string;
  /** Mutable state: event log, runs, cache. Git-ignored. */
  state: string;
  /** Results of checks keyed by exact tree content. Safe to delete. */
  cache: string;
  /** Default sealed cases folder. A repo's `stack.l4.sealed` names a folder under `<workspace>/sealed/`. */
  sealed: string;
  /** Quarantine for drafted sealed cases, one folder per repo. No coding agent reads it and the plane never runs it. See `src/sealed/paths.ts`. */
  sealedProposed: string;
  /** Journey folders: `<workspace>/verification/journeys`. */
  journeys: string;
  /** Verification profiles live under `<workspace>/verification/profiles/<repo>/`. */
  profiles: string;
  /** The engine's base compose file (network, journey runner, mock API). */
  stack: string;
  /** The workspace's own compose file, merged over the base. May not exist. */
  workspaceStack: string;
}

export interface Context {
  config: FactoryConfig;
  serviceMap: ServiceMap;
  paths: Paths;
}

export const FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The built-in demo workspace: two tiny services (orders api and web) used by the selftest and `factory run BUG-1`. */
export const DEMO_WORKSPACE = join(FACTORY_ROOT, 'fixtures', 'workspace');

export interface LoadOptions {
  root?: string;
  /** The workspace folder. Defaults to `FACTORY_WORKSPACE`, then the built-in demo workspace. */
  workspace?: string;
  state?: string;
  serviceMapFile?: string;
  cache?: string;
}

/** Looks a workspace-relative file up in the workspace first, then in the engine (for shared Dockerfiles). */
export function inWorkspace(paths: Pick<Paths, 'workspace' | 'root'>, rel: string): string {
  const mine = resolve(paths.workspace, rel);
  return existsSync(mine) ? mine : resolve(paths.root, rel);
}

/**
 * Paths an agent may never change, whatever a workspace's own list says. A workspace can add to the list; it cannot remove
 * these. They define how code is built, run, deployed and checked.
 */
export const PROTECTED_FLOOR = [
  '.github/**', '.gitlab-ci.yml', '.circleci/**', '**/Jenkinsfile',
  'Dockerfile', '**/Dockerfile', '**/Dockerfile.*', '**/*.dockerfile',
  'compose.y*ml', '**/compose.y*ml', '**/compose.*.y*ml', '**/docker-compose*.y*ml',
  '.env*', '**/.env*', 'deploy/**', 'fly.toml', '**/migrations/**',
  '**/eslint.config.*', '**/.eslintrc*',
  // Files that run code when something is installed or committed, or define how an image is built.
  '**/.pnpmfile.cjs', '**/.yarn/releases/**', '**/.yarn/plugins/**', '**/bunfig.toml', '**/.husky/**',
  '**/Containerfile', '**/Containerfile.*', '**/Makefile', '**/GNUmakefile',
];

/** Reads a YAML file. A file that does not parse is an error that names the file. */
function parseYamlFile(file: string): unknown {
  try {
    return parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${file} is not valid YAML: ${(err as Error).message.split('\n')[0]}`);
  }
}

/** A settings problem, naming the highest layer that sets the key so the person knows which file to edit. */
function configProblem(issue: { path: (string | number)[]; message: string }, layers: { name: string; file: string; doc: unknown }[]): string {
  const at = (doc: unknown): boolean => {
    let cur: unknown = doc;
    for (const k of issue.path) {
      if (cur === null || typeof cur !== 'object' || !(k in (cur as object))) return false;
      cur = (cur as Record<string | number, unknown>)[k];
    }
    return true;
  };
  const layer = [...layers].reverse().find((l) => at(l.doc));
  const key = issue.path.join('.') || 'the settings';
  return layer ? `${key}: ${issue.message}. It is set in ${layer.name}: ${layer.file}` : `${key}: ${issue.message}`;
}

export function loadContext(opts: LoadOptions = {}): Context {
  const root = opts.root ?? FACTORY_ROOT;
  const workspace = resolve(opts.workspace ?? envOr('FACTORY_WORKSPACE') ?? DEMO_WORKSPACE);
  if (!existsSync(workspace)) throw new Error(`workspace folder does not exist: ${workspace} (create one with \`factory init-workspace <dir>\`)`);
  const isDemo = workspace === DEMO_WORKSPACE;
  const state = resolve(opts.state ?? envOr('FACTORY_STATE_DIR') ?? (isDemo ? join(root, '.factory') : join(workspace, '.factory')));
  mkdirSync(state, { recursive: true });
  // A workspace may carry its own settings (budgets, models, protected paths); otherwise the engine's defaults apply.
  const configFile = existsSync(join(workspace, 'factory.config.yaml')) ? join(workspace, 'factory.config.yaml') : join(root, 'factory.config.yaml');
  // Layers, lowest first: the engine's file, the machine-wide defaults (never for the demo, so the selftest stays isolated), the workspace's file.
  const engineFile = join(root, 'factory.config.yaml');
  const layers: { name: string; file: string; doc: unknown }[] = [{ name: "the engine's defaults", file: engineFile, doc: parseYamlFile(engineFile) }];
  if (!isDemo) {
    const file = defaultsFile();
    layers.push({ name: 'your shared defaults', file, doc: readDefaults(file) });
  }
  if (configFile !== engineFile) layers.push({ name: "this workspace's settings", file: configFile, doc: parseYamlFile(configFile) ?? {} });
  const parsed = ConfigSchema.safeParse(layers.map((l) => l.doc).reduce((a, b) => deepMerge(a, b)));
  if (!parsed.success) throw new Error(configProblem(parsed.error.issues[0]!, layers));
  const config = parsed.data;
  config.patch.protectedPaths = [...new Set([...PROTECTED_FLOOR, ...config.patch.protectedPaths])];
  const mapFile = opts.serviceMapFile ?? envOr('FACTORY_SERVICE_MAP') ?? join(workspace, 'service-map.yaml');
  if (!existsSync(mapFile)) throw new Error(`no service map at ${mapFile}`);
  const mapParsed = ServiceMapSchema.safeParse(parseYamlFile(mapFile));
  if (!mapParsed.success) throw new Error(`${mapFile}: ${mapParsed.error.issues[0]!.path.join('.') || 'the file'}: ${mapParsed.error.issues[0]!.message}`);
  const serviceMap = mapParsed.data;
  for (const repo of Object.values(serviceMap.repos)) {
    if (!isAbsolute(repo.path) && !/^[a-z+]+:\/\//.test(repo.path)) repo.path = resolve(workspace, repo.path);
  }
  for (const [name, repo] of Object.entries(serviceMap.repos)) {
    for (const dep of repo.consumes) {
      if (!serviceMap.repos[dep]) throw new Error(`service map: ${name} consumes unknown repo ${dep}`);
    }
  }
  return {
    config,
    serviceMap,
    paths: {
      root,
      workspace,
      state,
      cache: resolve(opts.cache ?? envOr('FACTORY_CACHE_DIR') ?? join(state, 'cache')),
      sealed: envOr('FACTORY_SEALED_DIR') ?? join(workspace, 'sealed', 'cases'),
      sealedProposed: join(workspace, 'sealed', 'proposed'),
      journeys: join(workspace, 'verification', 'journeys'),
      profiles: join(workspace, 'verification', 'profiles'),
      stack: join(root, 'stack'),
      workspaceStack: join(workspace, 'stack'),
    },
  };
}

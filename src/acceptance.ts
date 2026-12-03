import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from './config.js';
import { JourneySchema, type Journey } from './plan/schema.js';
import { loadProfile, type LoadedProfile } from './profile/load.js';
import { covers, parseRoute, type RouteKey } from './profile/routes.js';
import { containsEmail, redactEmails } from './util/pii.js';

/**
 * Acceptance cases are written by a person before a feature ticket runs, and the plane reads them as hidden cases
 * (`<workspace>/acceptance/<TICKET>/*.json`, the journey format, plus optional repo tests under `overlay/<repo>/`).
 * This file helps the owner write and check them. It never writes a live case: a template is a `.example` file the plane does
 * not read, so a ticket stays "no acceptance cases" until a person renames and fills one. Acceptance criteria come from a
 * person, never from the coder and never from the explorer.
 */

export const TICKET_ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

export const acceptanceDir = (workspace: string, ticket: string): string => {
  if (!TICKET_ID.test(ticket)) throw new Error(`"${ticket}" is not a ticket id (like PROJ-12)`);
  return join(workspace, 'acceptance', ticket);
};

/** What the plane counts as a case: a `.json` file directly in the folder. Everything else in it is ignored. */
export const caseFiles = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []);

const oneLine = (s: string, max = 240): string => redactEmails(s.replace(/\s+/g, ' ').trim()).slice(0, max);

export interface ScaffoldInput {
  workspace: string;
  ticket: string;
  /** Services a step may target, from the service map, so the templates name real ones. */
  services: string[];
  /** Repos of the service map, for the overlay note. */
  repos: string[];
  /** Candidate behaviours from the ticket's exploration, written as notes only. */
  candidates?: { heading: string; lines: string[] }[];
}

const README = (ticket: string, repos: string[]): string => `# Acceptance cases for ${ticket}

Write these yourself, before the ticket runs. They are hidden: the coder never sees them, and a failing case fails the gate.
A feature ticket with no case here cannot pass (the gate is flagged).

How it works
- Every file ending in .json in this folder is one case: a journey (a name and 1 to 20 steps). The plane runs them against the
  full stack and reports counts only.
- Files ending in .example are templates. They are NOT read. Copy one to a name ending in .json (001.json, 002.json) and fill it in.
- Optional: tests in the repo's own language go under overlay/<repo>/ (one of: ${repos.join(', ') || 'your repos'}), laid over the
  candidate and run with the repo's test command. They count together as one hidden case.
- Use invented values only (a fake customer, a fake order). No real data and no email addresses.

Write a case so that it FAILS on today's code and passes when the feature is right. A case that already passes proves nothing.
Check your work without running anything: factory acceptance check ${ticket}
See whether the ticket is ready to run: factory feature-ready ${ticket}
`;

const example = (services: string[]): Record<string, unknown> => {
  const api = services.find((s) => /api/.test(s)) ?? services[0] ?? 'api';
  const web = services.find((s) => /web|app|dashboard/.test(s)) ?? services[1] ?? services[0] ?? 'web';
  return {
    http: {
      name: 'EXAMPLE (an HTTP check): a customer can read the new field on an order',
      steps: [
        {
          target: api,
          method: 'GET',
          path: '/orders/1',
          expect: { status: 200, json: { 'total.currency': 'USD' }, bodyContains: ['total'], jsonAbsent: ['internalNotes'] },
        },
      ],
    },
    browser: {
      name: 'EXAMPLE (a browser flow): a signed-in user opens the page and sees the new button',
      steps: [
        { target: web, open: '/orders/1', expect: { status: 200, visible: ['Order 1'] } },
        { target: web, click: { role: 'button', name: 'Download invoice' }, expect: { visible: ['Invoice ready'], notVisible: ['Error'] } },
      ],
    },
    probe: {
      name: 'EXAMPLE (a stored result): after the action, the database holds exactly one invoice row',
      steps: [
        { target: api, method: 'POST', path: '/orders/1/invoice', body: { note: 'synthetic' }, expect: { status: 201 } },
        { probe: 'invoice-count', expect: { count: 1 } },
      ],
    },
  };
};

/** Writes the folder with templates and notes. Refuses to overwrite anything that exists. Returns the files it made. */
export function scaffoldAcceptance(input: ScaffoldInput): string[] {
  const dir = acceptanceDir(input.workspace, input.ticket);
  const files: Record<string, string> = { 'README.md': README(input.ticket, input.repos) };
  const ex = example(input.services);
  files['001.json.example'] = `${JSON.stringify(ex.http, null, 2)}\n`;
  files['002.json.example'] = `${JSON.stringify(ex.browser, null, 2)}\n`;
  files['003.json.example'] = `${JSON.stringify(ex.probe, null, 2)}\n`;
  if (input.candidates && input.candidates.length > 0) {
    files['CANDIDATES.md'] = [
      `# Things the explorer noticed about ${input.ticket}`,
      '',
      'These are NOT acceptance cases and nothing reads this file. They are prompts for you: the explorer is an agent, and what counts as',
      'done is your decision. Turn the ones you agree with into your own cases, in your own words, and ignore the rest.',
      '',
      ...input.candidates.flatMap((c) => [`## ${c.heading}`, ...c.lines.map((l) => `- ${oneLine(l)}`), '']),
    ].join('\n');
  }
  const clash = Object.keys(files).filter((f) => existsSync(join(dir, f)));
  if (clash.length > 0) throw new Error(`${dir} already has ${clash.join(', ')}; nothing was written (move or delete them first)`);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { flag: 'wx' });
  return Object.keys(files).map((f) => join(dir, f));
}

export interface CheckResult {
  ticket: string;
  dir: string;
  cases: number;
  overlays: string[];
  /** Things that stop the plane from using the cases, or make a case worthless. */
  problems: string[];
  /** Worth a look, but not wrong. */
  warnings: string[];
}

export const stepAsserts = (s: Journey['steps'][number]): { any: boolean; strong: boolean } => {
  if ('probe' in s) return { any: true, strong: true };
  const e = (s.expect ?? {}) as Record<string, unknown>;
  if ('path' in s) {
    const strong = ['bodyContains', 'bodyNotContains', 'json', 'jsonAbsent'].some((k) => e[k] !== undefined);
    return { any: strong || e.status !== undefined, strong };
  }
  const strong = ['visible', 'notVisible', 'urlPath'].some((k) => e[k] !== undefined);
  return { any: strong || e.status !== undefined, strong };
};

const stepPaths = (s: Journey['steps'][number]): string[] => ('path' in s ? [s.path] : 'open' in s ? [s.open] : []);

/**
 * Looks at the owner's cases without starting anything: the same schema the plane and the runner use, then what a schema cannot
 * tell: a case that asserts nothing, a service the repos do not have, a probe the profile does not define, a path no feature
 * documents (a warning, because a new feature's route is not documented yet).
 */
export function checkAcceptance(ctx: Pick<Context, 'serviceMap'> & { paths: { workspace: string } }, ticket: string, profileFor: (repo: string) => LoadedProfile | undefined = defaultProfiles(ctx.paths.workspace)): CheckResult {
  const dir = acceptanceDir(ctx.paths.workspace, ticket);
  const result: CheckResult = { ticket, dir, cases: 0, overlays: [], problems: [], warnings: [] };
  if (!existsSync(dir)) {
    result.problems.push(`there is no folder ${dir}; run: factory acceptance new ${ticket}`);
    return result;
  }
  const repos = ctx.serviceMap.repos;
  const services = new Set(Object.values(repos).flatMap((r) => [r.service, ...r.targets]));
  const probes = new Set<string>();
  const routes: RouteKey[] = [];
  for (const name of Object.keys(repos)) {
    const lp = profileFor(name);
    if (!lp) continue;
    for (const p of Object.keys(lp.profile.probes)) probes.add(p);
    for (const f of lp.features) for (const r of f.routes) { const k = parseRoute(r); if (k) routes.push(k); }
    for (const u of lp.unmapped) { const k = parseRoute(u); if (k) routes.push(k); }
  }

  const files = caseFiles(dir);
  const names = new Map<string, string>();
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    if (containsEmail(text)) result.problems.push(`${f}: contains an email address; use invented values only (the owner's rule: no personal data)`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      result.problems.push(`${f}: not valid JSON (${(e as Error).message.slice(0, 80)})`);
      continue;
    }
    const parsed = JourneySchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      result.problems.push(`${f}: not a readable case: ${first ? `${first.path.join('.') || 'case'}: ${first.message}` : 'invalid'}${parsed.error.issues.length > 1 ? ` (and ${parsed.error.issues.length - 1} more)` : ''}`);
      continue;
    }
    result.cases++;
    const j = parsed.data;
    const before = names.get(j.name);
    if (before) result.warnings.push(`${f}: has the same name as ${before}`);
    names.set(j.name, f);
    if (/^EXAMPLE\b/.test(j.name)) result.problems.push(`${f}: still has the template's "EXAMPLE" name; this looks like an unedited template`);
    const asserts = j.steps.map(stepAsserts);
    if (!asserts.some((a) => a.any)) result.problems.push(`${f}: asserts nothing (no step checks a status, text, field, page or stored row), so it can never fail`);
    else if (!asserts.some((a) => a.strong)) result.warnings.push(`${f}: only checks status codes; a check on the content (bodyContains, json, visible) says much more`);
    j.steps.forEach((s, i) => {
      if ('probe' in s) {
        if (probes.size > 0 && !probes.has(s.probe)) result.problems.push(`${f} step ${i + 1}: probe "${s.probe}" is not defined in any repo's profile (${[...probes].join(', ') || 'none defined'})`);
        else if (probes.size === 0) result.warnings.push(`${f} step ${i + 1}: probe "${s.probe}" could not be checked; no profile defines probes`);
        return;
      }
      if (!services.has(s.target)) result.problems.push(`${f} step ${i + 1}: service "${s.target}" is not one the service map runs (${[...services].join(', ')})`);
      for (const p of stepPaths(s)) {
        const k = parseRoute(p);
        if (k && routes.length > 0 && !routes.some((r) => covers(r, k))) {
          result.warnings.push(`${f} step ${i + 1}: ${p} is not in any profile's feature map yet; fine for a new route, check the spelling`);
        }
      }
    });
  }

  const unfilled = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.example')) : [];
  if (unfilled.length > 0) result.warnings.push(`templates not used (ignored by the plane): ${unfilled.join(', ')}`);

  const overlayRoot = join(dir, 'overlay');
  if (existsSync(overlayRoot) && statSync(overlayRoot).isDirectory()) {
    for (const entry of readdirSync(overlayRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (!(entry.name in repos)) result.problems.push(`overlay/${entry.name}: ${entry.name} is not a repo of the service map (${Object.keys(repos).join(', ')})`);
      else if (readdirSync(join(overlayRoot, entry.name)).length === 0) result.problems.push(`overlay/${entry.name}: is empty`);
      else result.overlays.push(entry.name);
    }
  }
  if (result.cases === 0 && result.overlays.length === 0 && !result.problems.some((p) => p.includes('not a readable') || p.includes('not valid JSON'))) {
    result.problems.push(`no cases: put at least one .json case (or overlay tests) in ${dir}${unfilled.length ? ' (the .example files are templates; copy one to a .json name)' : ''}`);
  }
  return result;
}

function defaultProfiles(workspace: string): (repo: string) => LoadedProfile | undefined {
  return (repo) => {
    try {
      return loadProfile(workspace, repo);
    } catch {
      return undefined;
    }
  };
}

export interface ReadyLine {
  label: string;
  ok: boolean;
  detail: string;
}

export interface ReadyInput {
  ctx: Pick<Context, 'serviceMap' | 'config'> & { paths: { workspace: string } };
  ticket: string;
  /** The ticket as the tracker has it, or undefined if it could not be found. */
  found?: { title: string; description: string; kind: string };
  /** What past tickets in this workspace cost, in dollars (those that cost something). */
  pastSpendUsd?: number[];
  /** The exploration tag when the ticket has been explored. */
  explored?: string;
  profileFor?: (repo: string) => LoadedProfile | undefined;
}

/** What a feature typically costs, in dollars: the pilot's larger tickets ran $2 to $5, and one went past $5. */
export const TYPICAL_FEATURE_USD = 5;

/** One screen: is this ticket ready to run as a feature? Read-only; the caller prints the lines and exits 1 if any is not ok. */
export function featureReady(input: ReadyInput): ReadyLine[] {
  const { ctx, ticket } = input;
  const out: ReadyLine[] = [];
  const t = input.found;
  if (!t) out.push({ label: 'ticket', ok: false, detail: `${ticket} was not found in the tracker` });
  else {
    const thin = t.description.trim().length < 40;
    out.push({ label: 'ticket text', ok: !thin, detail: thin ? 'the description is nearly empty; say what the feature should do, from the user\'s point of view' : `"${oneLine(t.title, 80)}", ${t.description.trim().length} characters of description` });
    out.push({ label: 'ticket kind', ok: t.kind === 'feature', detail: t.kind === 'feature' ? 'feature, so acceptance cases are required' : `it is a ${t.kind}; set the kind to feature, or acceptance cases are not required and the gate will not ask for them` });
  }
  const check = checkAcceptance(ctx, ticket, input.profileFor);
  out.push({
    label: 'acceptance cases',
    ok: check.problems.length === 0,
    detail: check.problems.length === 0 ? `${check.cases} case(s)${check.overlays.length ? ` and overlay tests for ${check.overlays.join(', ')}` : ''}${check.warnings.length ? `, ${check.warnings.length} warning(s) (run: factory acceptance check ${ticket})` : ', no warnings'}` : `${check.problems.length} problem(s); first: ${check.problems[0]} (run: factory acceptance check ${ticket})`,
  });
  const missing: string[] = [];
  const noStack: string[] = [];
  const noUi: string[] = [];
  for (const [name, repo] of Object.entries(ctx.serviceMap.repos)) {
    if (!repo.stack) { noStack.push(name); continue; }
    // A verification profile tells the plane how to drive a UI. A repo with no level 3 journeys has none to drive, unless the ticket is a UI one.
    if (!repo.stack.l3 && input.found?.kind !== 'ui') { noUi.push(name); continue; }
    const lp = (input.profileFor ?? defaultProfiles(ctx.paths.workspace))(name);
    if (!lp) missing.push(name);
  }
  out.push({
    label: 'verification profiles',
    ok: missing.length === 0,
    detail: missing.length > 0 ? `no readable profile for ${missing.join(', ')} (verification/profiles/<repo>/profile.yaml); without one the stack cannot be driven` : `found for every repo that has a UI to drive${noUi.length ? `; ${noUi.join(', ')} has no UI journeys, so needs none` : ''}${noStack.length ? `; ${noStack.join(', ')} has no stack and is checked at L0 to L2 only` : ''}`,
  });
  const cap = ctx.config.budgets.perTicketUsd;
  const past = (input.pastSpendUsd ?? []).filter((x) => x > 0).sort((a, b) => a - b);
  const history = past.length >= 3 ? `; past tickets here cost $${past[Math.floor(past.length / 2)]!.toFixed(2)} at the median and $${past[past.length - 1]!.toFixed(2)} at most` : '';
  out.push({
    label: 'budget',
    ok: cap >= TYPICAL_FEATURE_USD,
    detail: cap >= TYPICAL_FEATURE_USD ? `$${cap} per ticket; a feature usually costs $2 to $${TYPICAL_FEATURE_USD}${history}` : `$${cap} per ticket is below what a feature usually costs ($2 to $${TYPICAL_FEATURE_USD})${history}; for this run: --budget ${TYPICAL_FEATURE_USD * 2}`,
  });
  if (input.explored) out.push({ label: 'exploration', ok: true, detail: `explored: ${input.explored}` });
  return out;
}

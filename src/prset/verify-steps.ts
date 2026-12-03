import type { Plan } from '../plan/schema.js';
import { findSecrets } from '../sandbox/secret-screen.js';
import { containsEmail } from '../util/pii.js';
import type { AgentNote, EvidenceManifest } from '../verify/evidence.js';
import { plainCheckId } from './plain.js';
import { capAtWord } from './text.js';

/**
 * "How to check it yourself": the steps a reviewer can follow by hand. Two sources. The agents' own steps (the coder's, else the
 * investigator's) are screened lightly and shown first. Then a fixed block of what the engine itself knows: the commands the plane
 * ran, the journeys that ran, the hidden-case count, and for a bug how to run the failing-before, passing-after proof. Nothing here
 * is invented: every machine step is read from the manifest.
 */

export const MAX_STEP_CHARS = 200;
export const MAX_AGENT_STEPS = 8;

export interface ScreenedSteps {
  steps: string[];
  /** One plain note for each step that was left out, and why. Never the step's text. */
  dropped: string[];
}

/**
 * Light validation of steps an agent wrote: a step that holds an email address or a secret-looking string is dropped (the owner's
 * rules: no email addresses and no credentials in anything the factory publishes), the rest are cut at a word to 200 characters, and
 * at most eight are kept.
 */
export function screenSteps(raw: unknown): ScreenedSteps {
  const steps: string[] = [];
  const dropped = new Set<string>();
  if (!Array.isArray(raw)) return { steps, dropped: [] };
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = item.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (containsEmail(text)) {
      dropped.add('a check step was left out: it contained an email address');
      continue;
    }
    if (findSecrets(text).length > 0) {
      dropped.add('a check step was left out: it looked like it contained a secret');
      continue;
    }
    if (steps.length >= MAX_AGENT_STEPS) {
      dropped.add(`only the first ${MAX_AGENT_STEPS} check steps are shown`);
      break;
    }
    steps.push(capAtWord(text, MAX_STEP_CHARS));
  }
  return { steps, dropped: [...dropped] };
}

/** The steps to show: the coder's when it wrote any that survive the screen, otherwise the investigator's. Notes for what was dropped from either. */
export function agentSteps(plan: Plan, claim: AgentNote | null | undefined): ScreenedSteps {
  const dropped: string[] = [];
  for (const raw of [claim?.verifySteps, plan.verifySteps]) {
    const r = screenSteps(raw);
    dropped.push(...r.dropped);
    if (r.steps.length > 0) return { steps: r.steps, dropped: [...new Set(dropped)] };
  }
  return { steps: [], dropped: [...new Set(dropped)] };
}

const short = (sha: string): string => sha.slice(0, 7);

/**
 * The machine-known block. `journeys` are the names of the journeys whose pictures are in the PR (empty when unknown).
 * Each step is a plain sentence ending in what to expect.
 */
export function machineSteps(evidence: EvidenceManifest, plan: Plan, repo: string, journeys: string[] = []): string[] {
  const out: string[] = [];
  const add = (text: string): void => {
    const t = capAtWord(text, MAX_STEP_CHARS);
    if (findSecrets(t).length === 0 && !containsEmail(t)) out.push(t);
  };

  // The commands the plane ran for this repo, once each. A failed check is not a step to repeat; it is already in "Needs your eye".
  const seen = new Set<string>();
  for (const check of evidence.levels.flatMap((l) => l.checks)) {
    const [kind, name, what] = check.id.split(':');
    if (name !== repo || !check.passed || !check.command || what === 'install' || what === 'boot' || what === 'journeys') continue;
    if (!/^[LP]\d?$/.test(kind ?? '') || seen.has(check.command)) continue;
    seen.add(check.command);
    const label = plainCheckId(check.id);
    add(`Run \`${check.command}\` in ${repo}${label !== check.id ? ` (${label})` : ''}; it exits 0, as it did for the plane.`);
  }

  const allChecks = evidence.levels.flatMap((l) => l.checks);
  if (allChecks.some((c) => c.passed && /:journeys$/.test(c.id))) {
    add(journeys.length > 0 ? `Journeys that ran in a browser against a throwaway stack and passed: ${journeys.join(', ')}.` : 'The browser journeys ran against a throwaway stack and passed; the Evidence section shows what they captured.');
  }

  const s = evidence.sealed;
  if (!s.notApplicable && s.status !== 'did_not_run' && s.total > 0) {
    add(`${s.passed} of ${s.total} hidden cases passed. They are sealed, so the count is what the plane recorded; you cannot run them yourself.`);
  }

  // A bug: how to see it fail before and pass after.
  if (plan.kind === 'bug') {
    const r = evidence.repro;
    const where = evidence.repos.find((x) => x.name === repo);
    if (r.grade === 'R1') {
      const before = r.checks?.find((c) => /fail-on-base/.test(c.id));
      if (before?.command && where) add(`See the fix work: run \`${before.command}\` on the base commit ${short(where.baseSha)} (the new tests fail), then on this branch ${short(where.headSha)} (they pass).`);
    } else if (r.grade === 'R2' && plan.repro?.name) {
      add(`The reproduction journey "${plan.repro.name}" fails on the old code and passes on the new; its recordings are in the Evidence section.`);
    }
  }
  return out;
}

/** The lines of the section: heading, a plain intro, the numbered steps (the agent's, then the machine block). Never empty. */
export function verifySection(agent: string[], machine: string[]): string[] {
  const all = [...agent, ...machine];
  const lines = ['', '### How to check it yourself', ''];
  if (all.length === 0) {
    lines.push('Nothing to run: no check ran for this change, so there is nothing to repeat.');
    return lines;
  }
  all.forEach((t, i) => lines.push(`${i + 1}. ${t}`));
  return lines;
}

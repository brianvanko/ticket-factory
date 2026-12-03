import type { Ticket } from '../intake/tracker.js';
import type { Plan } from '../plan/schema.js';
import type { EvidenceManifest } from '../verify/evidence.js';
import { evidenceFolderSection, labelOf, type EvidenceLinks } from './evidence-section.js';
import { plainText } from './plain.js';
import { capAtWord } from './text.js';

/**
 * The Evidence part of a PR is never empty. A change a person can see needs a picture and a recording of the changed screen; a change
 * they cannot see gets the proof that fits it. Everything is read from the manifest and the files the factory published: nothing here
 * is invented, and "none captured" says why.
 */

export interface FileChangeLike {
  path: string;
  added: number;
  removed: number;
}

const UI_FILE = /\.(tsx|jsx|vue|svelte|html|css|scss|sass|less)$/i;
const UI_DIR = /(^|\/)(components?|pages?|views?|screens?|routes|ui)\//i;
const DOC_FILE = /\.(md|mdx|txt|rst)$/i;

/**
 * Whether the change touches something a person sees: the ticket says so (a `ui` label), the design comparison ran, or a changed file is
 * markup or style, or a script inside a component, page, view or screen folder. The repo's own stack is not read here (a caller that
 * knows a repo has a UI stack can say so with `uiRepo`).
 */
export function isUiChange(ticket: Ticket, evidence: EvidenceManifest, changes: FileChangeLike[] | undefined, uiRepo?: boolean): boolean {
  const labels = ticket.labels ?? [];
  if (uiRepo === true || labels.includes('ui') || labels.includes('playbook:ui-feature') || labels.includes('playbook:component') || evidence.visual) return true;
  return (changes ?? []).some((c) => UI_FILE.test(c.path) || (UI_DIR.test(c.path) && /\.(tsx?|jsx?|mjs|cjs)$/i.test(c.path)));
}

const isDocsOnly = (changes: FileChangeLike[] | undefined): boolean => !!changes && changes.length > 0 && changes.every((c) => DOC_FILE.test(c.path));

/** The names of the journeys whose GIFs are in the PR, for "how to check it yourself". */
export function journeyNames(links: EvidenceLinks | undefined): string[] {
  return [...new Set((links?.files ?? []).filter((f) => f.kind === 'gif').map((f) => labelOf(f.path)))];
}

const journeysRan = (evidence: EvidenceManifest): boolean => evidence.levels.some((l) => l.checks.some((c) => /:journeys$/.test(c.id)));

/** Why no picture or recording was captured, in one plain clause. Only what the manifest and the folder show. */
function whyNone(evidence: EvidenceManifest, links: EvidenceLinks | undefined): string {
  if (!journeysRan(evidence)) {
    const reached = evidence.reasons.find((r) => /evidence reached/i.test(r));
    return `no browser journey ran for this change${reached ? ` (${plainText(reached)})` : ''}`;
  }
  if (!links) return 'the browser journeys ran, but no pictures were published for this PR (evidence in the repository is off for this workspace, or the journeys captured nothing)';
  return 'the browser journeys ran, but none of them captured the changed screen';
}

export interface EvidenceBlock {
  lines: string[];
  /** Set for a change a person can see that has no picture, or no recording, of the changed screen: it is flagged in "Needs your eye". */
  flag: string | null;
}

/** The checks' headline counts, from the manifest. */
function headline(evidence: EvidenceManifest): string {
  const levels = evidence.levels.filter((l) => l.status !== 'not_applicable');
  const passed = levels.filter((l) => l.status === 'passed').length;
  const parts = [`${passed} of ${levels.length} check levels passed`];
  const s = evidence.sealed;
  if (!s.notApplicable && s.status !== 'did_not_run' && s.total > 0) parts.push(`${s.passed} of ${s.total} hidden cases passed`);
  return parts.join('; ');
}

/** The proof that fits a change that has nothing to look at. */
function proofLine(ticket: Ticket, plan: Plan, evidence: EvidenceManifest, changes: FileChangeLike[] | undefined): string {
  if (isDocsOnly(changes)) return 'No visible change: this change only touches documentation.';
  const g = evidence.repro.grade;
  if (plan.kind === 'bug' && g === 'R1') return `Before and after: the new tests fail on the base commit and pass on this branch (${headline(evidence)}). There is nothing to see in a browser.`;
  if (plan.kind === 'bug' && g === 'R2') return `Before and after: the bug was reproduced on the running app before the fix and is gone after it (${headline(evidence)}).`;
  return `${capAtWord(headline(evidence), 160)}. Nothing in this change is visible in a browser.`;
}

/**
 * The lines for the Evidence heading. With pictures the factory published, the usual section (GIFs, screenshots, `▶ video` links).
 * Without them, one plain line: what the evidence is, or that there is none and why. A visible change that lacks a screenshot or a
 * recording gets a flag for "Needs your eye".
 */
export function evidenceBlock(o: { ticket: Ticket; plan: Plan; evidence: EvidenceManifest; changes?: FileChangeLike[]; links?: EvidenceLinks; uiRepo?: boolean }): EvidenceBlock {
  const { ticket, plan, evidence, changes, links } = o;
  const ui = isUiChange(ticket, evidence, changes, o.uiRepo);
  const shots = (links?.files ?? []).filter((f) => f.kind === 'shot').length;
  const motion = (links?.files ?? []).filter((f) => f.kind === 'gif' || f.kind === 'video').length;
  const hasMedia = shots + motion > 0;
  const lines: string[] = hasMedia && links ? evidenceFolderSection(links) : ['', '### Evidence', ''];

  if (!ui) {
    if (!hasMedia) lines.push(proofLine(ticket, plan, evidence, changes));
    return { lines, flag: null };
  }
  // A visible change: one screenshot and one GIF or video of the changed screen.
  if (!hasMedia) {
    lines.push(`Evidence: none captured, and why: ${whyNone(evidence, links)}.`);
    return { lines, flag: 'no screenshot or video of the changed screen' };
  }
  const missing = [shots === 0 && 'screenshot', motion === 0 && 'GIF or video'].filter(Boolean) as string[];
  if (missing.length > 0) {
    lines.push('', `No ${missing.join(' or ')} of the changed screen was captured: ${whyNone(evidence, links)}.`);
    return { lines, flag: 'no screenshot or video of the changed screen' };
  }
  return { lines, flag: null };
}

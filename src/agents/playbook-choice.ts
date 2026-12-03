import type { FactoryEvent } from '../log/eventlog.js';
import type { Ticket } from '../intake/tracker.js';
import type { Playbook } from './playbooks.js';

/**
 * Who chooses the playbook. Until now the engine did: the `playbook:<name>` label, else a few control labels, else the ticket kind.
 * Now the investigator reads an index of the playbooks (and skills) and names the one that fits, or `figure-it-out` when none does.
 * The rules here are deterministic and in code:
 *
 *  - An owner's `playbook:<name>` label always wins. The agent's choice is recorded and ignored.
 *  - The control labels `security-bump`, `security-fix` and `ui` are a floor: they keep the playbook they always set, and the agent
 *    cannot swap in a lighter one.
 *  - Otherwise, in `agent` mode, the agent's choice is used when the playbook exists, is active and lists the roles that will run
 *    (the investigator, and the coder when the plan changes code). An unknown, reference-only or wrong-role choice falls back to the
 *    ticket kind with a plain note. A bad choice never fails a ticket.
 *  - `figure-it-out` is accepted only with a procedure (the plan schema already insists on one that names a check the plane can run).
 *  - In `label-only` mode the agent's choice is recorded and never used.
 *
 * The coder never chooses: it receives what this resolves to, pasted into its brief as before.
 */

export const FIGURE_IT_OUT = 'figure-it-out';
export const DEFAULT_BY_KIND: Record<Ticket['kind'], string | undefined> = { bug: 'bug-fix', chore: 'refactoring', feature: 'feature' };

/** Labels that set the playbook as a floor: the agent may not choose a lighter one. */
export const FLOOR_LABELS: Record<string, string> = { 'security-bump': 'dependency-bump', 'security-fix': 'security-fix', ui: 'ui-feature' };

export interface Procedure {
  steps: string[];
  proves: string[];
  wontTouch: string[];
  risks: string[];
}

export type ChoiceSource = 'label' | 'floor' | 'agent' | 'kind';
export type ChoiceMode = 'label-only' | 'agent';

export interface PlaybookChoiceRecord {
  /** The playbook the coder follows, or null when none applies. */
  used: string | null;
  source: ChoiceSource;
  /** One line: why this one, in the agent's words when it chose, else which rule decided. */
  why: string;
  /** What the agent named, whether or not it was used. */
  agentChoice: string | null;
  /** What the engine's old rule (label, floor, kind) would have used. */
  engineRule: string | null;
  engineSource: 'label' | 'floor' | 'kind' | 'none';
  mode: ChoiceMode;
  /** Skills the investigator suggests, only names that exist, only when skills are on. */
  skills: string[];
  /** Plain notes for the PR: a fallback, an ignored skill, a ticket label that overrode the agent. */
  notes: string[];
  /** True when the agent designed its own procedure (`figure-it-out`). */
  designed: boolean;
  /** The first step or the agent's own summary, for the PR line. */
  procedureSummary?: string;
}

export type ResolvedChoice = PlaybookChoiceRecord & { procedure?: Procedure };

export interface ChoicePlanFields {
  playbook?: string;
  skills?: string[];
  playbookWhy?: string;
  procedure?: Procedure;
  repos?: unknown[];
}

const stripControl = (s: string): string => [...s].map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch)).join('');

/** One line of plain text from model output: control characters, code fences and runs of space removed, cut to `max`. */
export function oneLine(s: unknown, max = 300): string {
  const t = stripControl(String(s ?? ''))
    .replace(/`{3,}/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export const ownerLabel = (ticket: Pick<Ticket, 'labels'>): string | undefined => ticket.labels.map((l) => /^playbook:(.+)$/.exec(l)?.[1]).find(Boolean);

/** The engine's old rule: what would have been used with no agent choice at all. */
export function engineRule(ticket: Pick<Ticket, 'kind' | 'labels'>): { name: string | null; source: 'label' | 'floor' | 'kind' | 'none' } {
  const asked = ownerLabel(ticket);
  if (asked) return { name: asked, source: 'label' };
  for (const [label, name] of Object.entries(FLOOR_LABELS)) if (ticket.labels.includes(label)) return { name, source: 'floor' };
  const kind = DEFAULT_BY_KIND[ticket.kind];
  return kind ? { name: kind, source: 'kind' } : { name: null, source: 'none' };
}

/** Whether the investigator is asked to choose: agent mode and no label or floor already decided. */
export const triageApplies = (mode: ChoiceMode, ticket: Pick<Ticket, 'kind' | 'labels'>): boolean => mode === 'agent' && engineRule(ticket).source !== 'label' && engineRule(ticket).source !== 'floor';

function useWhen(pb: Playbook): string {
  if (pb.useWhen) return oneLine(pb.useWhen, 160);
  const first = pb.body.split('\n').find((l) => l.trim() && !l.startsWith('#')) ?? '';
  return oneLine(first.split(/(?<=\.)\s/)[0] ?? first, 160);
}

/** What the investigator is shown when it is to choose. Built from the playbooks on disk, never typed by hand. */
export function triageSection(playbooks: Playbook[], skills: { name: string; description: string }[] | null, defaultName: string | null): string {
  const runnable = playbooks.filter((p) => p.status === 'active' && p.roles.includes('investigator')).sort((a, b) => a.name.localeCompare(b.name));
  const notYet = playbooks.filter((p) => p.status === 'reference').sort((a, b) => a.name.localeCompare(b.name));
  const lines = [
    '## How to work this ticket',
    '',
    'Pick the procedure that fits this ticket, or design one. The coder is given the playbook you name, pasted into its brief; a playbook label an owner put on the ticket always overrides your choice.',
    '',
    `Playbooks you may choose (the full text of each is at /workspace/playbooks/<name>.md; read the one you choose before you plan${defaultName ? `, the default for this ticket kind, \`${defaultName}\`, is pasted above` : ''}):`,
    ...runnable.map((p) => `- \`${p.name}\`: ${useWhen(p)}${p.roles.includes('coder') ? '' : ' (planning only: no code is written, so choose it only when the plan changes nothing)'}`),
  ];
  if (notYet.length > 0) lines.push('', `Not runnable yet (do not choose): ${notYet.map((p) => `\`${p.name}\``).join(', ')}.`);
  if (skills && skills.length > 0) {
    lines.push('', 'Skills (read-only guidance the coder can open; name at most 4 you expect to matter, only from this list):', ...skills.map((s) => `- \`${s.name}\`: ${oneLine(s.description, 140)}`));
  }
  lines.push(
    '',
    'Add these to plan.json:',
    '',
    '```json',
    '"playbook": "one name from the list above, or figure-it-out",',
    '"playbookWhy": "one sentence: why this one fits",',
    ...(skills && skills.length > 0 ? ['"skills": ["up to 4 names from the skills list"],'] : []),
    '"procedure": { "steps": [], "proves": [], "wontTouch": [], "risks": [] }   // only when playbook is figure-it-out',
    '```',
    '',
    `Choose \`${FIGURE_IT_OUT}\` only when none of the playbooks fits, and say in playbookWhy what is different about this ticket. Then write the procedure: ordered steps, \`proves\` naming at least one test, journey, command or probe the verification plane can run, what you will not touch, and the risks. A plan that chooses figure-it-out without a verifiable check is rejected. The rules in this brief apply unchanged either way.`,
  );
  return lines.join('\n');
}

const CHECK_WORDS = /\b(tests?|specs?|journeys?|probes?|commands?|typecheck|lint|build|pytest|vitest|jest|npm|pnpm|yarn|cargo|make|curl|query|asserts?|assertion)\b|\.(test|spec)\./i;

/** Whether a line from `procedure.proves` names something the verification plane can run. A heuristic on purpose: the reviewer reads the rest. */
export const namesVerifiableCheck = (s: string): boolean => CHECK_WORDS.test(s);

/** The coder's playbook text when the investigator designed the procedure. */
export function procedureSection(p: Procedure): string {
  const list = (items: string[]): string => items.map((i) => `- ${oneLine(i)}`).join('\n') || '- none listed';
  return [
    '## Playbook: figure-it-out (designed by the investigator for this ticket, not a reviewed playbook)',
    '',
    'No playbook fit this ticket, so the investigator wrote this procedure. Follow it; where it conflicts with the ground rules above, the ground rules win. It relaxes no rule: protected paths, the evidence rules and the requirements list apply as always.',
    '',
    'Steps, in order:',
    p.steps.map((s, i) => `${i + 1}. ${oneLine(s)}`).join('\n'),
    '',
    'How it will be proved (checks the verification plane can run):',
    list(p.proves),
    '',
    'Not to be touched:',
    list(p.wontTouch),
    '',
    'Risks the investigator sees:',
    list(p.risks),
  ].join('\n');
}

/** One line for the coder's brief naming the skills the investigator suggests. Empty when there are none. */
export const skillsSuggestionLine = (skills: string[]): string => (skills.length === 0 ? '' : `The investigator suggests these skills for this ticket: ${skills.map((s) => `\`${s}\``).join(', ')}. They are guidance, below the brief and the playbook.`);

/** Decide which playbook the coder follows. Pure: the playbooks and the available skill names are passed in. */
export function resolveChoice(opts: {
  ticket: Pick<Ticket, 'kind' | 'labels'>;
  plan?: ChoicePlanFields | null;
  playbooks: Playbook[];
  mode: ChoiceMode;
  /** The skill names the agent could really be offered, or null when skills are off. */
  skillNames: string[] | null;
}): ResolvedChoice {
  const { ticket, plan, playbooks, mode, skillNames } = opts;
  const rule = engineRule(ticket);
  const agentChoice = plan?.playbook ? oneLine(plan.playbook, 60) : null;
  const why = oneLine(plan?.playbookWhy ?? '', 300);
  const notes: string[] = [];

  // Skills the investigator suggests: only names that exist, and only when skills are on.
  let skills: string[] = [];
  const asked = (plan?.skills ?? []).map((s) => oneLine(s, 60)).filter(Boolean);
  if (asked.length > 0) {
    if (skillNames === null) notes.push('The investigator suggested skills, but skills are off in this workspace, so the suggestion was ignored.');
    else {
      skills = [...new Set(asked.filter((s) => skillNames.includes(s)))].slice(0, 4);
      const unknown = asked.filter((s) => !skillNames.includes(s));
      if (unknown.length > 0) notes.push(`Skills the investigator named that do not exist were ignored: ${unknown.map((s) => `\`${s}\``).join(', ')}.`);
    }
  }

  const base = { agentChoice, engineRule: rule.name, engineSource: rule.source, mode, skills, notes, designed: false };

  // An owner's label, or a control label's floor, decides. The agent's choice is only recorded.
  if (rule.source === 'label' || rule.source === 'floor') {
    if (agentChoice && agentChoice !== rule.name) {
      notes.push(rule.source === 'label' ? `The ticket's playbook label (\`${rule.name}\`) was used; the investigator's choice (\`${agentChoice}\`) was ignored.` : `The ticket's labels set the playbook (\`${rule.name}\`); the investigator's choice (\`${agentChoice}\`) was ignored.`);
    }
    return { ...base, used: rule.name, source: rule.source, why: rule.source === 'label' ? 'an owner labelled the ticket' : 'a control label on the ticket sets it' };
  }

  const byKind: ResolvedChoice = { ...base, used: rule.name, source: 'kind', why: rule.name ? `the ticket kind (${ticket.kind})` : 'no playbook applies' };
  if (mode === 'label-only') return byKind;
  if (!agentChoice) {
    if (plan) notes.push('The investigator did not choose a playbook, so the ticket kind decided.');
    return byKind;
  }

  const willCode = (plan?.repos?.length ?? 0) > 0;
  if (agentChoice === FIGURE_IT_OUT) {
    const pb = playbooks.find((p) => p.name === FIGURE_IT_OUT);
    if (!pb || pb.status !== 'active') {
      notes.push(`The investigator chose \`${FIGURE_IT_OUT}\`, which is not available here; the ticket kind decided instead.`);
      return byKind;
    }
    if (!plan?.procedure) {
      notes.push(`The investigator chose \`${FIGURE_IT_OUT}\` without a procedure; the ticket kind decided instead.`);
      return byKind;
    }
    const summary = oneLine(why || plan.procedure.steps[0] || '', 200);
    return { ...base, used: FIGURE_IT_OUT, source: 'agent', why: why || 'no playbook fit this ticket', designed: true, procedure: plan.procedure, ...(summary ? { procedureSummary: summary } : {}) };
  }

  const pb = playbooks.find((p) => p.name === agentChoice);
  const problem = !pb ? 'does not exist' : pb.status !== 'active' ? 'cannot be run yet' : !pb.roles.includes('investigator') ? 'is not for the investigator' : willCode && !pb.roles.includes('coder') ? 'writes no code, and this plan changes code' : null;
  if (problem) {
    notes.push(`The investigator chose playbook \`${agentChoice}\`, which ${problem}; the ticket kind decided instead${rule.name ? ` (\`${rule.name}\`)` : ''}.`);
    return byKind;
  }
  return { ...base, used: agentChoice, source: 'agent', why: why || 'chosen by the investigator' };
}

const SOURCE_WORDS: Record<ChoiceSource, string> = { agent: 'chosen by the agent', label: 'by your label', floor: 'by a control label', kind: 'by ticket kind' };

/** The line the PR's folded details and `factory trace` show. */
export function choiceLine(c: PlaybookChoiceRecord): string {
  return `Playbook: ${c.used ? `\`${c.used}\`` : 'none'} (${SOURCE_WORDS[c.source]}) — ${c.why}${c.skills.length > 0 ? `. Skills named: ${c.skills.map((s) => `\`${s}\``).join(', ')}` : ''}`;
}

/** What "Needs your eye" says when the agent designed its own procedure; nothing otherwise. */
export function choiceAttention(c: PlaybookChoiceRecord | undefined): string[] {
  if (!c?.designed) return [];
  return [`No playbook fit this ticket; the agent designed its own approach${c.procedureSummary ? `: ${c.procedureSummary}` : ''}. Review it in the plan.`];
}

export const CHOICE_EVENT = 'playbook-choice';

/** The most recent recorded choice for a ticket, from its events. */
export function latestChoice(events: FactoryEvent[]): PlaybookChoiceRecord | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === CHOICE_EVENT) return e.payload as PlaybookChoiceRecord;
  }
  return undefined;
}

/** Lines for `factory trace`: the choice and any notes. */
export function choiceTraceLines(events: FactoryEvent[]): string[] {
  const c = latestChoice(events);
  if (!c) return [];
  return ['', choiceLine(c), `  agent named: ${c.agentChoice ?? 'nothing'}; engine's old rule: ${c.engineRule ?? 'none'} (${c.engineSource}); mode: ${c.mode}`, ...c.notes.map((n) => `  note: ${n}`)];
}

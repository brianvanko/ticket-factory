import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FACTORY_ROOT, type Context } from '../config.js';
import type { Ticket } from '../intake/tracker.js';
import { engineRule, FIGURE_IT_OUT, procedureSection, triageApplies, triageSection, type ResolvedChoice } from './playbook-choice.js';

/**
 * Playbooks are short, reviewed procedures for a kind of work. The engine ships defaults in `playbooks/`; a workspace
 * may add or replace any of them in `<workspace>/playbooks/`. A playbook is chosen by the ticket's `playbook:<name>`
 * label, otherwise by the ticket kind. One marked `status: reference` describes work the factory cannot run yet: the
 * investigator is told to say so instead of improvising.
 */
export interface Playbook {
  name: string;
  status: 'active' | 'reference';
  roles: string[];
  needs?: string;
  /** One line saying what kind of ticket it fits (`use-when:` in the header). Shown to the investigator when it chooses. */
  useWhen?: string;
  body: string;
  source: 'engine' | 'workspace';
}

export function parsePlaybook(text: string, source: Playbook['source']): Playbook | null {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]!] = kv[2]!.trim();
  }
  if (!meta.name) return null;
  const roles = (meta.roles ?? '').replace(/[[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
  return { name: meta.name, status: meta.status === 'reference' ? 'reference' : 'active', roles, needs: meta.needs, ...(meta['use-when'] ? { useWhen: meta['use-when'] } : {}), body: m[2]!.trim(), source };
}

export function listPlaybooks(workspaceDir: string, engineDir = join(FACTORY_ROOT, 'playbooks')): Playbook[] {
  const found = new Map<string, Playbook>();
  for (const [dir, source] of [[engineDir, 'engine'], [join(workspaceDir, 'playbooks'), 'workspace']] as const) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md')).sort()) {
      const pb = parsePlaybook(readFileSync(join(dir, f), 'utf8'), source);
      if (pb) found.set(pb.name, pb);
    }
  }
  return [...found.values()];
}

/**
 * The text added to an agent's brief for this ticket, or '' when no playbook applies. `choice` is what the engine resolved from the
 * investigator's plan (see playbook-choice.ts): when it is given, it names the playbook (or carries a designed procedure) instead of the
 * old label-or-kind rule. The investigator is called without one and gets the default, plus `triageFor` when it is to choose.
 */
export function playbookSection(ctx: Pick<Context, 'paths'>, ticket: Pick<Ticket, 'kind' | 'labels'>, role: string, engineDir?: string, choice?: ResolvedChoice): string {
  const all = listPlaybooks(ctx.paths.workspace, engineDir);
  if (choice?.used === FIGURE_IT_OUT && choice.procedure && role === 'coder') return procedureSection(choice.procedure);
  const name = choice ? (choice.used ?? undefined) : engineRule(ticket).name ?? undefined;
  if (!name) return '';
  const pb = all.find((p) => p.name === name);
  if (!pb) {
    return role === 'investigator'
      ? `## Playbook\n\nThe ticket asks for a playbook named \`${name}\`, which does not exist. Do not improvise one: write the plan with \`repos: []\` and a \`needsInfo\` that says so.`
      : '';
  }
  if (pb.status === 'reference') {
    return role === 'investigator'
      ? `## Playbook: ${pb.name} (cannot be run yet)\n\nThe ticket asks for work the factory cannot do yet: ${pb.needs ?? 'not supported'}. Do not attempt it. Write the plan with \`repos: []\` and a \`needsInfo\` saying that, and what a person could do instead.`
      : '';
  }
  if (!pb.roles.includes(role)) return '';
  return `## Playbook: ${pb.name}\n\nThis is the procedure for this kind of work. Follow it; where it conflicts with the ground rules above, the ground rules win.\n\n${pb.body}`;
}

/**
 * What the investigator is shown when it is to choose how to work the ticket: an index of the playbooks (and skills) built from the
 * files on disk. Empty when the engine's rule already decided (an owner label, a control label) or the setting is `label-only`.
 */
export function triageFor(ctx: Pick<Context, 'paths' | 'config'>, ticket: Pick<Ticket, 'kind' | 'labels'>, skills: { name: string; description: string }[] | null, engineDir?: string): string {
  if (!triageApplies(ctx.config.agent.playbookChoice, ticket)) return '';
  return triageSection(listPlaybooks(ctx.paths.workspace, engineDir), skills, engineRule(ticket).name ?? null);
}

/** Puts every runnable playbook where the investigator can read it (`<ws>/playbooks/<name>.md`) when it is to choose. Returns the names written. */
export function writeTriageFiles(ctx: Pick<Context, 'paths' | 'config'>, ws: string, ticket: Pick<Ticket, 'kind' | 'labels'>, engineDir?: string): string[] {
  if (!triageApplies(ctx.config.agent.playbookChoice, ticket)) return [];
  const dir = join(ws, 'playbooks');
  mkdirSync(dir, { recursive: true });
  const names: string[] = [];
  for (const pb of listPlaybooks(ctx.paths.workspace, engineDir)) {
    if (pb.status !== 'active' || !pb.roles.includes('investigator') || !/^[a-z0-9][a-z0-9-]*$/.test(pb.name)) continue;
    writeFileSync(join(dir, `${pb.name}.md`), `${pb.body}\n`);
    names.push(pb.name);
  }
  return names;
}

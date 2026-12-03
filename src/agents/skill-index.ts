import type { Context } from '../config.js';
import { dirsFor, loadSkills, selectSkills } from './skills.js';

/** The skills one role could really be offered (name and description), or null when skills are off. Used to show the investigator what it may name and to check what it did name. */
export function availableSkills(ctx: Context, role: 'investigator' | 'coder'): { name: string; description: string }[] | null {
  if (!ctx.config.agent.skills.enabled) return null;
  return selectSkills(loadSkills(dirsFor(ctx)), role, ctx.config.agent.skills).chosen.map((s) => ({ name: s.name, description: s.description }));
}

import { join } from 'node:path';
import type { Ticket } from '../intake/tracker.js';
import { buildSkeleton, renderSkeleton } from './skeleton.js';

export const PRIMITIVE_PLAYBOOK = 'primitive-map';
const BRIEF_CHARS = 32_000;

/**
 * The repo skeleton for the brief of an agent working on a primitive-map ticket, or '' for any other ticket. It is built here, by
 * the engine, from the files the agent was given, so the agent starts from facts it cannot make up and has no need to rediscover
 * the layout by reading hundreds of files.
 */
export async function primitiveSection(ws: string, repoNames: string[], ticket: Pick<Ticket, 'labels'>): Promise<string> {
  if (!ticket.labels.includes(`playbook:${PRIMITIVE_PLAYBOOK}`)) return '';
  const parts: string[] = [];
  for (const name of repoNames) {
    try {
      const sk = await buildSkeleton(join(ws, 'repos', name));
      parts.push(`### ${name} (/workspace/repos/${name})\n\n${renderSkeleton(sk, BRIEF_CHARS)}`);
    } catch (err) {
      parts.push(`### ${name}\n\nThe skeleton could not be built (${(err as Error).message.slice(0, 120)}); work from the files.`);
    }
  }
  return `## Repository skeleton\n\nBuilt by the factory from the tracked files. These facts are exact; build on them and do not contradict them. It is approximate for anything it does not list (it reads Python, SQL and Next.js page files).\n\n${parts.join('\n\n')}`;
}

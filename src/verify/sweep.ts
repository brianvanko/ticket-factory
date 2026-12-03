import { run } from '../util/exec.js';

/**
 * Stacks the plane starts are named `factory-stack-<random>` and are torn down when the run ends. A run that is killed
 * (a closed terminal, a crash, `kill -9`) never gets there, and its containers keep running. One such stack was found
 * running three days after the run that started it. This finds stacks that are old enough to be certainly orphaned and removes them.
 */

export const STACK_PREFIX = 'factory-stack-';
const PROJECT_LABEL = 'com.docker.compose.project';

export interface StackContainer {
  id: string;
  project: string;
  /** When the container was created (ISO 8601). */
  created: string;
}

/** Projects whose newest container is older than `ttlMs`. A project with any recent container is in use, so it is kept. */
export function staleProjects(containers: StackContainer[], now: number, ttlMs: number): string[] {
  const newest = new Map<string, number>();
  for (const c of containers) {
    if (!c.project.startsWith(STACK_PREFIX)) continue;
    const at = Date.parse(c.created);
    // A date that cannot be read is treated as "now": never remove what we cannot date.
    const t = Number.isFinite(at) ? at : now;
    newest.set(c.project, Math.max(newest.get(c.project) ?? 0, t));
  }
  return [...newest].filter(([, t]) => now - t >= ttlMs).map(([p]) => p).sort();
}

async function listStackContainers(): Promise<StackContainer[]> {
  const ids = (await run('docker', ['ps', '-aq', '--filter', `label=${PROJECT_LABEL}`])).stdout.split('\n').filter(Boolean);
  if (ids.length === 0) return [];
  const res = await run('docker', ['inspect', '--format', `{{.Id}} {{index .Config.Labels "${PROJECT_LABEL}"}} {{.Created}}`, ...ids]);
  if (res.code !== 0) return [];
  return res.stdout
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((p) => p.length === 3 && p[1]!.startsWith(STACK_PREFIX))
    .map(([id, project, created]) => ({ id: id!, project: project!, created: created! }));
}

/** Removes one project's containers, networks and volumes by its compose label. Returns how many containers went. */
export async function removeProject(project: string): Promise<number> {
  const ids = (await run('docker', ['ps', '-aq', '--filter', `label=${PROJECT_LABEL}=${project}`])).stdout.split('\n').filter(Boolean);
  if (ids.length) await run('docker', ['rm', '-f', '-v', ...ids]);
  const nets = (await run('docker', ['network', 'ls', '-q', '--filter', `label=${PROJECT_LABEL}=${project}`])).stdout.split('\n').filter(Boolean);
  if (nets.length) await run('docker', ['network', 'rm', ...nets]);
  const vols = (await run('docker', ['volume', 'ls', '-q', '--filter', `label=${PROJECT_LABEL}=${project}`])).stdout.split('\n').filter(Boolean);
  if (vols.length) await run('docker', ['volume', 'rm', '-f', ...vols]);
  return ids.length;
}

/** Removes stacks older than `olderThanMs` (0 removes every factory stack). Returns the projects removed. */
export async function sweepStacks(olderThanMs: number, now = Date.now()): Promise<string[]> {
  const projects = staleProjects(await listStackContainers(), now, olderThanMs);
  for (const p of projects) await removeProject(p);
  return projects;
}

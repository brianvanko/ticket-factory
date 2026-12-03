import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { git } from '../util/git.js';

/**
 * The primitive map: a short, machine-readable list of what a repo is made of. A primitive is a capability with its own entry
 * points and data (report generation, notifications, the API's auth); each names the code that owns it, the pages that describe it
 * and the ADRs that shaped it. Invariants are rules that must keep holding whatever changes. The map lives in the repo it
 * describes, at docs/primitives/primitives.yaml, and is written by the primitive-map playbook and reviewed by a person.
 *
 * Its main use is to tell a reviewer which parts of the system a change touches (see recap.ts).
 */

export const MAP_PATH = 'docs/primitives/primitives.yaml';

const Id = z.string().regex(/^[a-z][a-z0-9-]{0,48}$/, 'an id is lowercase words joined by hyphens');
const Paths = z.array(z.string().min(1).max(300)).max(200);

export const PrimitiveMapSchema = z.object({
  version: z.literal(1),
  groups: z.array(z.object({ id: Id, name: z.string().min(1).max(80) })).max(30),
  primitives: z
    .array(
      z.object({
        id: Id,
        name: z.string().min(1).max(80),
        group: Id,
        summary: z.string().min(1).max(500),
        /** Files or folders that own this primitive. A folder ends in `/`. The longest match wins when two overlap. */
        code: Paths.min(1),
        docs: Paths.default([]),
        adrs: Paths.default([]),
      }),
    )
    .max(80),
  invariants: z
    .array(z.object({ id: Id, name: z.string().min(1).max(80), summary: z.string().min(1).max(500), code: Paths.default([]) }))
    .max(80)
    .default([]),
});

export type PrimitiveMap = z.infer<typeof PrimitiveMapSchema>;
export type Primitive = PrimitiveMap['primitives'][number];

export interface LoadedMap {
  map: PrimitiveMap | null;
  /** Why the file could not be used, or what is wrong with it. Empty when it is sound. */
  problems: string[];
}

export function parseMap(text: string): LoadedMap {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    return { map: null, problems: [`${MAP_PATH} is not valid YAML: ${(err as Error).message.split('\n')[0]}`] };
  }
  const res = PrimitiveMapSchema.safeParse(raw);
  if (!res.success) return { map: null, problems: res.error.issues.slice(0, 5).map((i) => `${MAP_PATH}: ${i.path.join('.') || 'file'}: ${i.message}`) };
  return { map: res.data, problems: [] };
}

/** The map at a checkout, or `{ map: null, problems: [] }` when the repo has none. */
export function loadMap(dir: string): LoadedMap {
  const file = join(dir, MAP_PATH);
  if (!existsSync(file)) return { map: null, problems: [] };
  return parseMap(readFileSync(file, 'utf8'));
}

/** Does `file` belong to `entry`? An entry is a file, or a folder (a trailing `/` is optional). */
export const owns = (entry: string, file: string): boolean => file === entry || file.startsWith(entry.endsWith('/') ? entry : `${entry}/`);

/** How specifically `entry` matches `file`: the length of the entry, or 0 for no match. */
const specificity = (entry: string, file: string): number => (owns(entry, file) ? entry.replace(/\/$/, '').length : 0);

/** The primitives that own `file`: those whose best matching entry is the longest. Several only when they tie. */
export function ownersOf(map: PrimitiveMap, file: string): Primitive[] {
  let best = 0;
  let found: Primitive[] = [];
  for (const p of map.primitives) {
    const s = Math.max(0, ...p.code.map((c) => specificity(c, file)));
    if (s === 0) continue;
    if (s > best) {
      best = s;
      found = [p];
    } else if (s === best) found.push(p);
  }
  return found;
}

/**
 * What is wrong with the map itself: duplicate ids, an unknown group, a code path, page or ADR that is not in the repo.
 * A map that names files that do not exist would send a reviewer to the wrong place, so these become flags.
 */
export async function checkMap(dir: string, map: PrimitiveMap): Promise<string[]> {
  const tracked = new Set((await git(dir, ['ls-files', '-z'])).split('\0').filter(Boolean));
  const folders = new Set<string>();
  for (const f of tracked) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  const exists = (p: string): boolean => tracked.has(p) || folders.has(p.replace(/\/$/, ''));
  const problems: string[] = [];
  const groups = new Set(map.groups.map((g) => g.id));
  const seen = new Set<string>();
  for (const p of map.primitives) {
    if (seen.has(p.id)) problems.push(`primitive id "${p.id}" appears more than once`);
    seen.add(p.id);
    if (!groups.has(p.group)) problems.push(`primitive "${p.id}" is in group "${p.group}", which is not listed under groups`);
    for (const c of p.code) if (!exists(c)) problems.push(`primitive "${p.id}": code path ${c} is not in the repo`);
    for (const d of p.docs) if (!exists(d)) problems.push(`primitive "${p.id}": page ${d} is not in the repo`);
    for (const a of p.adrs) if (!exists(a)) problems.push(`primitive "${p.id}": ADR ${a} is not in the repo`);
  }
  for (const inv of map.invariants) {
    if (seen.has(inv.id)) problems.push(`invariant id "${inv.id}" repeats another id`);
    seen.add(inv.id);
    for (const c of inv.code) if (!exists(c)) problems.push(`invariant "${inv.id}": code path ${c} is not in the repo`);
  }
  return problems;
}

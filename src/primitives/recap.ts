import { changedFiles, git } from '../util/git.js';
import { checkMap, loadMap, owns, ownersOf, MAP_PATH, type PrimitiveMap } from './map.js';
import { buildSkeleton, routeKey, type Skeleton } from './skeleton.js';

/**
 * The recap of a change against the primitive map: which primitives it touches, how far it reaches into each, and the picture a
 * reviewer wants first. Everything here is computed from the two commits and the map. No model writes any of it, so it cannot
 * name a primitive the change did not touch or draw a dependency the code does not have.
 *
 * Impact, per touched primitive:
 *   composes  the change edits files it already has and adds or removes no route, table, script or page (wiring);
 *   extends   it adds or removes a route, table, script or page, or adds a new file to the primitive;
 * and for the change as a whole:
 *   adds      the map gained a primitive (the change introduces a new capability).
 * Risk follows: none or composes is low, extends is medium, adds is high.
 */

export type Impact = 'composes' | 'extends';
export type Classification = 'none' | 'composes' | 'extends' | 'adds';
export type Risk = 'low' | 'medium' | 'high';

export interface TouchedPrimitive {
  id: string;
  name: string;
  group: string;
  impact: Impact;
  files: number;
  adrs: string[];
  /** Why it counts as extends, for a reviewer: the route, table, script, page or new file. At most three. */
  reasons: string[];
}

export interface Recap {
  repo: string;
  baseSha: string;
  headSha: string;
  classification: Classification;
  risk: Risk;
  touched: TouchedPrimitive[];
  /** Ids of primitives this change adds to the map. */
  added: string[];
  invariants: { id: string; name: string; summary: string }[];
  /** Changed files no primitive owns (outside the documentation folders), at most 10. */
  unmapped: string[];
  /** A Mermaid flowchart of the touched primitives and what they depend on, or '' when none was drawn. */
  mermaid: string;
  /** Problems with the map itself. The plane turns each into a flag. */
  mapProblems: string[];
  /** Set when the repo had no map at the base and this change adds it: nothing is classified against a map that did not exist. */
  introduced?: { primitives: number; groups: number };
  /** Set when the repo has no primitive map: the areas below come from the folder layout, not from a reviewed map. */
  derived?: boolean;
}

const RISK: Record<Classification, Risk> = { none: 'low', composes: 'low', extends: 'medium', adds: 'high' };
const DOC_ONLY = (f: string): boolean => f.startsWith('docs/primitives/') || f.startsWith('docs/adr/');
const isTestFile = (f: string): boolean => /(^|\/)(tests?|__tests__)\//.test(f) || /(^|\/)(test_[^/]*|[^/]*_test)\.py$|\.(test|spec)\.[jt]sx?$/.test(f);

/** What a skeleton exposes, as comparable strings with the file each came from. */
function surface(sk: Skeleton): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of sk.routes) out.set(`route ${routeKey(r.method, r.path)}`, r.file);
  for (const t of sk.tables) out.set(`table ${t.name}`, t.file);
  for (const t of sk.tables) for (const c of t.columns) out.set(`column ${t.name}.${c}`, t.file);
  for (const s of sk.scripts) out.set(`script ${s.file}`, s.file);
  for (const p of sk.pages) out.set(`page ${p}`, p);
  return out;
}

/** Items present in one surface and not the other, with their files, for both directions. */
export function surfaceDelta(base: Skeleton, head: Skeleton): { what: string; file: string }[] {
  const b = surface(base);
  const h = surface(head);
  const out: { what: string; file: string }[] = [];
  for (const [k, file] of h) if (!b.has(k)) out.push({ what: `adds ${k}`, file });
  for (const [k, file] of b) if (!h.has(k)) out.push({ what: `removes ${k}`, file });
  return out;
}

const safeId = (id: string): string => `p_${id.replace(/[^a-zA-Z0-9]/g, '_')}`;
const safeLabel = (s: string): string => s.replace(/["`<>;:|#&\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || 'primitive';

/** Edges between primitives from the import graph: A depends on B when a file A owns imports a file B owns. */
export function primitiveEdges(map: PrimitiveMap, sk: Skeleton): Map<string, number> {
  const edges = new Map<string, number>();
  for (const m of sk.modules) {
    const from = ownersOf(map, m.file).map((p) => p.id);
    if (from.length === 0) continue;
    for (const imp of m.imports) {
      for (const to of ownersOf(map, imp).map((p) => p.id)) {
        for (const f of from) if (f !== to) edges.set(`${f}>${to}`, (edges.get(`${f}>${to}`) ?? 0) + 1);
      }
    }
  }
  return edges;
}

/** A flowchart of the touched primitives (highlighted) and the primitives they depend on or that depend on them. */
export function recapDiagram(map: PrimitiveMap, touched: Set<string>, edges: Map<string, number>, maxNodes = 14): string {
  if (touched.size === 0) return '';
  const rel = [...edges].map(([k, n]) => ({ from: k.split('>')[0]!, to: k.split('>')[1]!, n })).filter((e) => touched.has(e.from) || touched.has(e.to));
  const nodes = new Set<string>(touched);
  // Neighbours, busiest links first, until the diagram is as large as is readable.
  for (const e of [...rel].sort((a, b) => b.n - a.n)) {
    if (nodes.size >= maxNodes) break;
    nodes.add(e.from);
    nodes.add(e.to);
  }
  const byId = new Map(map.primitives.map((p) => [p.id, p]));
  const lines = ['flowchart LR'];
  for (const id of nodes) {
    const p = byId.get(id);
    if (p) lines.push(`  ${safeId(id)}["${safeLabel(p.name)}"]`);
  }
  for (const e of rel) if (nodes.has(e.from) && nodes.has(e.to) && byId.has(e.from) && byId.has(e.to)) lines.push(`  ${safeId(e.from)} --> ${safeId(e.to)}`);
  lines.push('  classDef touched fill:#fde68a,stroke:#b45309,color:#1f2937');
  const hot = [...touched].filter((id) => byId.has(id)).map(safeId);
  if (hot.length) lines.push(`  class ${hot.join(',')} touched`);
  return lines.join('\n');
}

/** A structural check on the diagram we generate, so a malformed one is left out rather than shown as raw markup. */
export function validateMermaid(text: string): string | null {
  const lines = text.split('\n');
  if (lines[0] !== 'flowchart LR') return 'must start with "flowchart LR"';
  for (const l of lines.slice(1)) {
    if (/^ {2}p_\w+\["[^"]*"\]$/.test(l)) {
      if (/[;<>`]/.test(l)) return `a label has a character Mermaid may not accept: ${l.trim()}`;
      continue;
    }
    if (/^ {2}p_\w+ --> p_\w+$/.test(l)) continue;
    if (/^ {2}classDef touched [^;]+$/.test(l)) continue;
    if (/^ {2}class p_\w+(,p_\w+)* touched$/.test(l)) continue;
    return `unexpected line: ${l.slice(0, 80)}`;
  }
  return null;
}

const slug = (s: string): string => {
  const t = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 44);
  return /^[a-z]/.test(t) ? t : `x-${t || 'root'}`;
};

/**
 * Areas of a repo taken from its folder layout, for a repo that has no primitive map. A top-level folder is one area, except
 * that a folder holding many files is split by its subfolders (up to three levels), so that `scripts/` with hundreds of files
 * does not read as one thing. Root files form one area. It is a stand-in: folders are not capabilities, and a map that names
 * them is better, but a recap that says "this touches scripts/maintenance and api/routers" beats none.
 */
export function deriveAreas(paths: string[], opts: { bigFolder?: number; maxDepth?: number } = {}): PrimitiveMap {
  const big = opts.bigFolder ?? 40;
  const maxDepth = opts.maxDepth ?? 3;
  const files = paths.filter((p) => !isTestFile(p) && !DOC_ONLY(p));
  const under = new Map<string, number>();
  for (const f of files) {
    const dirs = f.split('/').slice(0, -1);
    for (let i = 1; i <= dirs.length; i++) {
      const prefix = dirs.slice(0, i).join('/');
      under.set(prefix, (under.get(prefix) ?? 0) + 1);
    }
  }
  const areaOf = (f: string): string => {
    const dirs = f.split('/').slice(0, -1);
    if (dirs.length === 0) return '(repo root)';
    let depth = 1;
    while (depth < maxDepth && depth < dirs.length && (under.get(dirs.slice(0, depth).join('/')) ?? 0) > big) depth++;
    return dirs.slice(0, depth).join('/');
  };
  const byArea = new Map<string, string[]>();
  for (const f of files) byArea.set(areaOf(f), [...(byArea.get(areaOf(f)) ?? []), f]);

  const groups = new Map<string, string>();
  const primitives: PrimitiveMap['primitives'] = [];
  const usedIds = new Set<string>();
  for (const [area, list] of [...byArea].sort((a, b) => a[0].localeCompare(b[0]))) {
    const top = area === '(repo root)' ? 'root' : area.split('/')[0]!;
    const group = slug(top);
    groups.set(group, top);
    let id = slug(area === '(repo root)' ? 'repo-root' : area);
    for (let n = 2; usedIds.has(id); n++) id = `${id.slice(0, 40)}-${n}`;
    usedIds.add(id);
    primitives.push({
      id,
      name: area,
      group,
      summary: `${list.length} file${list.length === 1 ? '' : 's'} ${area === '(repo root)' ? 'at the repo root' : `under ${area}/`}`,
      code: area === '(repo root)' ? list.slice(0, 200) : [`${area}/`],
      docs: [],
      adrs: [],
    });
  }
  return { version: 1, groups: [...groups].map(([id, name]) => ({ id, name })), primitives, invariants: [] };
}

export async function buildRecap(baseDir: string, candDir: string, repo: string, baseSha: string, headSha: string): Promise<Recap | null> {
  const head = loadMap(candDir);
  const base = loadMap(baseDir);
  let map = head.map ?? base.map;
  // A broken map is reported as such. A repo with no map gets areas derived from its folders, and says so.
  const noMap = !map;
  if (!map) {
    if (head.problems.length > 0 || base.problems.length > 0) {
      return { repo, baseSha, headSha, classification: 'none', risk: 'low', touched: [], added: [], invariants: [], unmapped: [], mermaid: '', mapProblems: [...head.problems, ...base.problems] };
    }
    map = deriveAreas((await git(candDir, ['ls-files', '-z'])).split('\0').filter(Boolean));
  }
  // Problems with the map as this change leaves it, even when the base had a good one to fall back on for the classification.
  const mapProblems = [...head.problems, ...(head.map ? await checkMap(candDir, head.map) : [])];
  const baseIds = new Set((base.map?.primitives ?? []).map((p) => p.id));
  // The change that creates the map is not "adding every primitive": it introduces the map, and later changes are measured against it.
  const introduced = head.map && !base.map && base.problems.length === 0 ? { primitives: head.map.primitives.length, groups: head.map.groups.length } : undefined;
  const added = head.map && !introduced ? head.map.primitives.map((p) => p.id).filter((id) => !baseIds.has(id)) : [];

  const files = await changedFiles(candDir, baseSha, headSha);
  const [baseSk, headSk] = await Promise.all([buildSkeleton(baseDir), buildSkeleton(candDir)]);
  const delta = surfaceDelta(baseSk, headSk);

  const perPrimitive = new Map<string, { files: Set<string>; reasons: string[]; extends: boolean }>();
  const unmapped: string[] = [];
  for (const f of files) {
    if (DOC_ONLY(f.path)) continue;
    const owners = ownersOf(map, f.path);
    if (owners.length === 0) {
      // A test no primitive claims is not worth a reviewer's attention here: they are counted by the test run, not the map.
      if (!isTestFile(f.path)) unmapped.push(f.path);
      continue;
    }
    for (const p of owners) {
      const e = perPrimitive.get(p.id) ?? { files: new Set<string>(), reasons: [], extends: false };
      e.files.add(f.path);
      // A new non-test file inside the primitive extends it.
      if (f.status === 'A' && !isTestFile(f.path)) {
        e.extends = true;
        if (e.reasons.length < 3) e.reasons.push(`new file ${f.path}`);
      }
      perPrimitive.set(p.id, e);
    }
  }
  // A route, table, script or page gained or lost extends the primitive that owns the file it is in.
  for (const d of delta) {
    for (const p of ownersOf(map, d.file)) {
      const e = perPrimitive.get(p.id) ?? { files: new Set<string>(), reasons: [], extends: false };
      e.extends = true;
      if (e.reasons.length < 3) e.reasons.push(`${d.what} (${d.file})`);
      perPrimitive.set(p.id, e);
    }
  }

  const byId = new Map(map.primitives.map((p) => [p.id, p]));
  const touched: TouchedPrimitive[] = [...perPrimitive]
    .map(([id, e]) => {
      const p = byId.get(id)!;
      return { id, name: p.name, group: p.group, impact: (e.extends ? 'extends' : 'composes') as Impact, files: e.files.size, adrs: p.adrs, reasons: e.reasons };
    })
    .sort((a, b) => Number(b.impact === 'extends') - Number(a.impact === 'extends') || b.files - a.files || a.id.localeCompare(b.id));

  const classification: Classification = introduced ? 'none' : added.length > 0 ? 'adds' : touched.some((t) => t.impact === 'extends') ? 'extends' : touched.length > 0 ? 'composes' : 'none';
  const touchedIds = new Set(introduced && head.map ? head.map.primitives.map((p) => p.id) : [...touched.map((t) => t.id), ...added]);
  const invariants = map.invariants.filter((inv) => files.some((f) => inv.code.some((c) => owns(c, f.path)))).map((i) => ({ id: i.id, name: i.name, summary: i.summary }));
  let mermaid = recapDiagram(map, touchedIds, primitiveEdges(map, headSk));
  if (mermaid && validateMermaid(mermaid)) mermaid = '';

  return { repo, baseSha, headSha, classification, risk: RISK[classification], touched, added, invariants, unmapped: unmapped.slice(0, 10), mermaid, mapProblems, ...(introduced ? { introduced } : {}), ...(noMap ? { derived: true } : {}) };
}

const HEADLINE: Record<Classification, string> = {
  none: 'touches no mapped primitive',
  composes: 'composes existing primitives',
  extends: 'extends existing primitives',
  adds: 'adds a primitive',
};

export const RECAP_START = '<!-- system-recap:start -->';
export const RECAP_END = '<!-- system-recap:end -->';

/** The block for a PR description. Blank lines after the summary and around the fence: without them GitHub shows the diagram as text. */
export function renderRecap(r: Recap): string {
  const headline = r.introduced ? 'adds the primitive map' : HEADLINE[r.classification];
  const lines: string[] = [RECAP_START, '', '<details>', `<summary>Where this sits in the system: <b>${headline}</b> (${r.risk} risk)</summary>`, ''];
  lines.push(`**Base:** \`${r.baseSha.slice(0, 7)}\` · **Head:** \`${r.headSha.slice(0, 7)}\` · computed from the diff and ${r.derived ? 'the folder layout' : `the primitive map (\`${MAP_PATH}\`)`}, not written by the agent`, '');
  if (r.added.length > 0) lines.push(`**Adds to the map:** ${r.added.map((id) => `\`${id}\``).join(', ')}. A new primitive is a new capability: read it as a design decision.`, '');
  if (r.derived) lines.push('_No reviewed primitive map yet: the areas below come from the folder layout (a `primitive-map` ticket, label `playbook:primitive-map`, writes one)._', '');
  if (r.introduced) {
    lines.push(`This change introduces the primitive map for this repo: ${r.introduced.primitives} primitives in ${r.introduced.groups} groups, documentation only. Later changes are classified against it.`, '');
  } else if (r.touched.length === 0) {
    lines.push('No primitive in the map owns a changed file.', '');
  } else {
    lines.push('### Primitives touched', '', '| Primitive | Group | Impact | Files |', '| --- | --- | --- | --- |');
    for (const t of r.touched) lines.push(`| \`${t.id}\` | ${t.group} | ${t.impact} | ${t.files} |`);
    lines.push('');
    const why = r.touched.filter((t) => t.impact === 'extends' && t.reasons.length > 0);
    if (why.length > 0) {
      lines.push('Why these extend rather than compose:', '');
      for (const t of why) lines.push(`- \`${t.id}\`: ${t.reasons.join('; ')}`);
      lines.push('');
    }
    const adrs = [...new Set(r.touched.flatMap((t) => t.adrs))];
    if (adrs.length > 0) lines.push(`**Decisions that shape these primitives:** ${adrs.map((a) => `\`${a}\``).join(', ')}. Read them before approving a change to the behaviour they record.`, '');
  }
  if (r.invariants.length > 0) {
    lines.push('### Invariants this change is near', '');
    for (const i of r.invariants) lines.push(`- **${i.name}**: ${i.summary}`);
    lines.push('');
  }
  if (r.unmapped.length > 0) lines.push(`**Changed files no primitive owns:** ${r.unmapped.map((f) => `\`${f}\``).join(', ')}`, '');
  // A diagram of one box says nothing: draw it only when the change touches two or more primitives (or introduces the map).
  if (r.mermaid && (r.introduced || r.touched.length >= 2)) {
    lines.push(r.introduced ? '### How the primitives depend on each other' : '### What it touches and depends on', '');
    lines.push(r.introduced ? 'Arrows: the first imports from the second.' : 'Highlighted: primitives this change touches. Arrows: the first imports from the second.', '', '```mermaid', r.mermaid, '```', '');
  }
  if (r.mapProblems.length > 0) lines.push('### The primitive map has problems', '', ...r.mapProblems.slice(0, 8).map((p) => `- ${p}`), '');
  lines.push('</details>', '', RECAP_END);
  return lines.join('\n');
}

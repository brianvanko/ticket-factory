import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import type { Flag } from '../verify/evidence.js';
import { changedFiles, git } from '../util/git.js';
import { matchesAny } from '../util/glob.js';
import { DOC_GLOBS } from './doc-globs.js';
import { buildSkeleton, routeKey, type Skeleton } from './skeleton.js';

/**
 * A model that describes a codebase can state things that are not there: a file it never opened, a line that does not exist, a
 * route it inferred from a name. The gate cannot test prose, but it can test its references. This reads a document and checks each
 * reference against the repo at the commit under test: paths, `path:line` pointers, HTTP routes, function names and relative links.
 * A reference that does not check out becomes a flag, so a person looks at it before the document is trusted.
 *
 * It checks that things exist, not that the document explains them well. A page can pass every check and still be wrong about why.
 */

export { DOC_GLOBS } from './doc-globs.js';

export interface DocFactProblem {
  file: string;
  line: number;
  ref: string;
  kind: 'path' | 'line' | 'route' | 'symbol' | 'link';
  detail: string;
}

export interface DocFactResult {
  checked: number;
  problems: DocFactProblem[];
}

const EXT = 'py|ts|tsx|js|jsx|mjs|sql|md|yaml|yml|json|sh|toml|html|css|go|rs|txt|cfg|ini';
const PATHLIKE = new RegExp(`^(?:[\\w@.\\-]+/)+(?:[\\w@.\\-()\\[\\]]+(?:\\.(?:${EXT}))?)?$|^[\\w\\-]+\\.(?:${EXT})$`);
const LINEREF = /^(.*?):(\d+)(?:-(\d+))?$/;
const ROUTE = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s`]*)$/;
const PROSE_ROUTE = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w\-/{}.:]*)/g;
const SYMBOL = /^[A-Za-z_][\w.]*\(\)$/;
const MAX_REFS = 600;
const MAX_SYMBOL_GREPS = 200;

interface Ref {
  line: number;
  text: string;
  kind: 'code' | 'link' | 'prose-route';
}

/** The references in a markdown document, with the line each is on. Fenced code is skipped: commands and diagrams are not claims. */
export function extractRefs(markdown: string): Ref[] {
  const out: Ref[] = [];
  let fenced = false;
  markdown.split('\n').forEach((raw, i) => {
    const line = i + 1;
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    for (const m of raw.matchAll(/`([^`\n]+)`/g)) out.push({ line, text: m[1]!.trim(), kind: 'code' });
    for (const m of raw.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) out.push({ line, text: m[1]!, kind: 'link' });
    const withoutCode = raw.replace(/`[^`\n]+`/g, ' ');
    for (const m of withoutCode.matchAll(PROSE_ROUTE)) out.push({ line, text: `${m[1]} ${m[2]!.replace(/[.,;:]+$/, '')}`, kind: 'prose-route' });
  });
  return out.slice(0, MAX_REFS);
}

/**
 * Whether `path:line` is an end of a range written as two references, `a.py:10`-`a.py:20`. The end of a block is often a blank
 * line, so a blank endpoint is not evidence that the number is wrong.
 */
export function isRangeEnd(docLine: string, path: string, line: number): boolean {
  for (const m of docLine.matchAll(/`([^`:\s]+):(\d+)`\s*[-–]\s*`([^`:\s]+):(\d+)`/g)) {
    if (m[1] === path && m[3] === path && (Number(m[2]) === line || Number(m[4]) === line)) return true;
  }
  return false;
}

export async function checkDocFacts(repoDir: string, docs: string[], sk?: Skeleton): Promise<DocFactResult> {
  const skeleton = sk ?? (await buildSkeleton(repoDir));
  const tracked = new Set((await git(repoDir, ['ls-files', '-z'])).split('\0').filter(Boolean));
  const dirs = new Set<string>();
  for (const f of tracked) {
    const parts = f.split('/');
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
  }
  const routes = new Set(skeleton.routes.map((r) => routeKey(r.method, r.path)));
  const fileLines = new Map<string, string[]>();
  const textOf = (f: string): string[] => {
    if (!fileLines.has(f)) {
      try {
        fileLines.set(f, readFileSync(join(repoDir, f), 'utf8').split('\n'));
      } catch {
        fileLines.set(f, []);
      }
    }
    return fileLines.get(f)!;
  };
  const linesOf = (f: string): number => textOf(f).length;
  const symbolCache = new Map<string, boolean>();
  let greps = 0;
  const symbolExists = async (name: string): Promise<boolean | null> => {
    if (symbolCache.has(name)) return symbolCache.get(name)!;
    if (greps >= MAX_SYMBOL_GREPS) return null;
    greps++;
    const res = await git(repoDir, ['grep', '-q', '-w', '-F', '--', name]).then(() => true, () => false);
    symbolCache.set(name, res);
    return res;
  };

  const problems: DocFactProblem[] = [];
  let checked = 0;
  for (const doc of docs) {
    const abs = join(repoDir, doc);
    if (!existsSync(abs)) continue;
    const seen = new Set<string>();
    const docText = readFileSync(abs, 'utf8');
    const docLines = docText.split('\n');
    for (const ref of extractRefs(docText)) {
      const key = `${ref.kind}:${ref.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const problem = (kind: DocFactProblem['kind'], detail: string) => problems.push({ file: doc, line: ref.line, ref: ref.text, kind, detail });

      if (ref.kind === 'link') {
        if (/^([a-z]+:|#|mailto:)/i.test(ref.text)) continue;
        const target = normalize(join(dirname(doc), ref.text.split('#')[0]!)).replace(/\\/g, '/');
        if (ref.text.split('#')[0] === '') continue;
        checked++;
        if (!tracked.has(target) && !dirs.has(target)) problem('link', `the link points to ${target}, which is not in the repo`);
        continue;
      }
      if (ref.kind === 'prose-route' || ROUTE.test(ref.text)) {
        const m = ROUTE.exec(ref.text);
        if (!m) continue;
        checked++;
        if (!routes.has(routeKey(m[1]!, m[2]!))) problem('route', `no ${m[1]} ${m[2]} route was found in the code`);
        continue;
      }
      let path = ref.text;
      let line: number | undefined;
      let lineEnd: number | undefined;
      const lm = LINEREF.exec(path);
      if (lm) {
        path = lm[1]!;
        line = Number(lm[2]);
        lineEnd = lm[3] ? Number(lm[3]) : undefined;
      }
      if (path.includes('*') || path.includes(' ') || /^https?:/.test(path)) continue;
      if (PATHLIKE.test(path) && (path.includes('/') || /\.\w+$/.test(path))) {
        checked++;
        const isDir = dirs.has(path.replace(/\/$/, ''));
        if (!tracked.has(path) && !isDir) {
          problem('path', `${path} is not a file or folder in the repo`);
        } else if (line !== undefined && tracked.has(path)) {
          const n = linesOf(path);
          if (line < 1 || line > n) problem('line', `${path} has ${n} lines, so line ${line} does not exist`);
          else if (lineEnd !== undefined && (lineEnd < line || lineEnd > n)) problem('line', `${path} has ${n} lines, so lines ${line}-${lineEnd} do not exist`);
          // A pointer to a blank line, or to a range that is all blank, points at nothing: the number is off.
          else if (!isRangeEnd(docLines[ref.line - 1] ?? '', path, line) && textOf(path).slice(line - 1, (lineEnd ?? line)).every((l) => l.trim() === '')) problem('line', `${path}:${line}${lineEnd ? `-${lineEnd}` : ''} is blank, so the pointer is off`);
        }
        continue;
      }
      if (SYMBOL.test(ref.text)) {
        const name = ref.text.replace(/\(\)$/, '').split('.').pop()!;
        const ok = await symbolExists(name);
        if (ok === null) continue;
        checked++;
        if (!ok) problem('symbol', `${name} does not appear anywhere in the repo`);
      }
    }
  }
  return { checked, problems };
}

/** Flags for the plane: documents the change adds or edits under the documentation folders, checked at the candidate commit. */
export async function scanDocFacts(checkout: string, repo: string, baseSha: string, headSha: string, globs: string[] = DOC_GLOBS): Promise<Flag[]> {
  const files = (await changedFiles(checkout, baseSha, headSha)).filter((f) => f.status !== 'D' && f.path.endsWith('.md') && matchesAny(f.path, globs)).map((f) => f.path);
  if (files.length === 0) return [];
  const res = await checkDocFacts(checkout, files);
  return res.problems.slice(0, 30).map((p) => ({ kind: 'doc-fact-unverified', repo, file: p.file, detail: `${p.file}:${p.line} \`${p.ref}\`: ${p.detail}` }));
}

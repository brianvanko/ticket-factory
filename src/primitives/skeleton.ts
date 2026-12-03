import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from '../util/git.js';

/**
 * The skeleton of a repo, built from its files alone: no model, no running code. It lists what exists (routes, tables, scripts,
 * modules and how they import each other, which tests touch what) so that an agent describing "primitives" starts from facts it
 * cannot invent, and so that a document's claims can be checked against the same facts afterwards.
 *
 * It is static and approximate: regular expressions over source text, aimed at Python, SQL and Next.js page files. A repo in
 * another language still gets its directories, tests and tables; it does not get routes or imports.
 */

export interface Route {
  method: string;
  /** Full path including the router's prefix, with path parameters as written (`{id}`). */
  path: string;
  file: string;
  line: number;
  handler: string;
}

export interface Table {
  name: string;
  file: string;
  line: number;
  columns: string[];
}

export interface Script {
  file: string;
  /** First line of the module docstring, when there is one. */
  summary: string;
}

export interface Module {
  file: string;
  lines: number;
  /** Other files of this repo it imports (resolved to paths). */
  imports: string[];
}

export interface TestFile {
  file: string;
  tests: number;
  /** Repo files its imports point at. */
  covers: string[];
}

export interface Skeleton {
  commit: string;
  files: number;
  languages: Record<string, number>;
  dirs: { path: string; files: number }[];
  routes: Route[];
  tables: Table[];
  scripts: Script[];
  pages: string[];
  modules: Module[];
  tests: TestFile[];
}

const LANG: Record<string, string> = { py: 'python', ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', go: 'go', rs: 'rust', sql: 'sql', sh: 'shell', md: 'markdown' };
const MAX_FILE_BYTES = 400_000;

function read(dir: string, file: string): string {
  try {
    const text = readFileSync(join(dir, file), 'utf8');
    return text.length > MAX_FILE_BYTES ? text.slice(0, MAX_FILE_BYTES) : text;
  } catch {
    return '';
  }
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length;

/** `from a.b import c` and `import a.b`, as dotted module names, ignoring relative-dot depth beyond the first. */
export function pythonImports(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/^[ \t]*from\s+(\.*[\w.]*)\s+import\s+([^\n#]+)/gm)) {
    const base = m[1]!;
    out.add(base);
    // `from repositories import companies` names a submodule
    for (const name of m[2]!.replace(/[()]/g, '').split(',').map((s) => s.trim().split(/\s+as\s+/)[0]!).filter((s) => /^\w+$/.test(s))) {
      if (base && !base.startsWith('.')) out.add(`${base}.${name}`);
    }
  }
  for (const m of text.matchAll(/^[ \t]*import\s+([\w., \t]+)/gm)) {
    for (const part of m[1]!.split(',')) out.add(part.trim().split(/\s+as\s+/)[0]!);
  }
  return [...out].filter(Boolean);
}

/** Resolves a dotted module name to a tracked file path, or null when it is not part of this repo. */
export function resolveModule(dotted: string, files: Set<string>, fromFile: string): string | null {
  let name = dotted;
  if (name.startsWith('.')) {
    const up = name.match(/^\.+/)![0].length - 1;
    const parts = fromFile.split('/').slice(0, -1);
    const base = parts.slice(0, Math.max(0, parts.length - up)).join('/');
    name = name.replace(/^\.+/, '');
    const rel = [base, name.replace(/\./g, '/')].filter(Boolean).join('/');
    return [`${rel}.py`, `${rel}/__init__.py`].find((c) => files.has(c)) ?? null;
  }
  const rel = name.replace(/\./g, '/');
  return [`${rel}.py`, `${rel}/__init__.py`].find((c) => files.has(c)) ?? null;
}

/** FastAPI-style routes: `@router.get("/x")` with the `APIRouter(prefix=...)` of that file, and `@app.get`. */
export function pythonRoutes(file: string, text: string): Route[] {
  const prefix = /APIRouter\s*\([^)]*?prefix\s*=\s*["']([^"']*)["']/.exec(text)?.[1] ?? '';
  const out: Route[] = [];
  for (const m of text.matchAll(/^@(\w+)\.(get|post|put|patch|delete)\(\s*(?:path\s*=\s*)?["']([^"']*)["']/gm)) {
    const after = text.slice(m.index! + m[0].length);
    const handler = /(?:async\s+)?def\s+(\w+)/.exec(after)?.[1] ?? '';
    const owner = m[1]!;
    out.push({ method: m[2]!.toUpperCase(), path: `${owner === 'app' ? '' : prefix}${m[3]}` || '/', file, line: lineOf(text, m.index!), handler });
  }
  return out;
}

const CONSTRAINT = /^(primary|foreign|unique|check|constraint|index|key|like|exclude)\b/i;

/** `CREATE TABLE [IF NOT EXISTS] name (...)` in SQL files and in Python strings. */
export function tablesIn(file: string, text: string): Table[] {
  const out: Table[] = [];
  for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([\w.]+)["`]?\s*\(/gi)) {
    const start = m.index! + m[0].length;
    let depth = 1;
    let i = start;
    while (i < text.length && depth > 0) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
      i++;
    }
    const body = text.slice(start, i - 1);
    const columns: string[] = [];
    let level = 0;
    let current = '';
    for (const ch of body) {
      if (ch === '(') level++;
      if (ch === ')') level--;
      if (ch === ',' && level === 0) {
        columns.push(current);
        current = '';
      } else current += ch;
    }
    columns.push(current);
    out.push({
      name: m[1]!,
      file,
      line: lineOf(text, m.index!),
      columns: columns.map((c) => c.trim().split(/\s+/)[0]!.replace(/["`]/g, '')).filter((c) => c && !CONSTRAINT.test(c) && /^\w+$/.test(c)),
    });
  }
  return out;
}

const isTest = (f: string): boolean => /(^|\/)(test_[^/]*\.py|[^/]*_test\.py|[^/]*\.(test|spec)\.[jt]sx?)$/.test(f) || /(^|\/)tests?\//.test(f);

export async function buildSkeleton(repoDir: string): Promise<Skeleton> {
  const commit = (await git(repoDir, ['rev-parse', 'HEAD']).catch(() => '')).trim();
  const listed = (await git(repoDir, ['ls-files', '-z'])).split('\0').filter(Boolean);
  const files = new Set(listed);
  const languages: Record<string, number> = {};
  const dirCounts = new Map<string, number>();
  for (const f of listed) {
    const ext = f.includes('.') ? f.split('.').pop()!.toLowerCase() : '';
    const lang = LANG[ext];
    if (lang) languages[lang] = (languages[lang] ?? 0) + 1;
    const top = f.includes('/') ? f.split('/')[0]! : '.';
    dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1);
  }

  const routes: Route[] = [];
  const tables: Table[] = [];
  const scripts: Script[] = [];
  const modules: Module[] = [];
  const tests: TestFile[] = [];
  const pages: string[] = [];

  for (const f of listed) {
    if (/(^|\/)app\/(?:.*\/)?page\.[jt]sx?$/.test(f)) pages.push(f);
    if (f.endsWith('.sql')) tables.push(...tablesIn(f, read(repoDir, f)));
    if (!f.endsWith('.py')) continue;
    const text = read(repoDir, f);
    const imports = [...new Set(pythonImports(text).map((d) => resolveModule(d, files, f)).filter((p): p is string => p !== null && p !== f))].sort();
    if (isTest(f)) {
      tests.push({ file: f, tests: (text.match(/^\s*(?:async\s+)?def\s+test_/gm) ?? []).length, covers: imports.filter((p) => !isTest(p)) });
      continue;
    }
    routes.push(...pythonRoutes(f, text));
    if (/CREATE\s+TABLE/i.test(text)) tables.push(...tablesIn(f, text));
    if (/if\s+__name__\s*==\s*["']__main__["']/.test(text)) {
      const doc = /^\s*(?:#![^\n]*\n)?\s*(?:"""|''')([\s\S]*?)(?:"""|''')/.exec(text)?.[1] ?? '';
      scripts.push({ file: f, summary: doc.trim().split('\n')[0]?.trim().slice(0, 160) ?? '' });
    }
    modules.push({ file: f, lines: text.split('\n').length, imports });
  }

  return {
    commit,
    files: listed.length,
    languages,
    dirs: [...dirCounts].map(([path, n]) => ({ path, files: n })).sort((a, b) => b.files - a.files),
    routes,
    tables,
    scripts,
    pages,
    modules,
    tests,
  };
}

/** The set of full route strings (`GET /widgets/{id}`) with path parameter names removed, for comparing a document's claim. */
export const routeKey = (method: string, path: string): string => `${method.toUpperCase()} ${path.replace(/\{[^}]*\}/g, '{}').replace(/\/+$/, '') || '/'}`;

/** A compact, readable view for a model's brief: the facts it should build on, cut to `maxChars`. */
export function renderSkeleton(sk: Skeleton, maxChars = 24_000): string {
  const out: string[] = [];
  out.push(`Skeleton of the repo at ${sk.commit.slice(0, 12) || 'the working tree'}: ${sk.files} tracked files (${Object.entries(sk.languages).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(', ')}).`);
  out.push('', 'Top-level folders (tracked files): ' + sk.dirs.slice(0, 20).map((d) => `${d.path} ${d.files}`).join(', '));

  const byFile = new Map<string, Route[]>();
  for (const r of sk.routes) byFile.set(r.file, [...(byFile.get(r.file) ?? []), r]);
  if (byFile.size) {
    out.push('', `Routes (${sk.routes.length} in ${byFile.size} files):`);
    for (const [file, rs] of byFile) out.push(`- ${file}: ${rs.map((r) => `${r.method} ${r.path || '/'}`).join('; ')}`);
  }
  if (sk.tables.length) {
    // The same table is often defined in several places (a migration, a schema file, a script). Show it once and say so.
    const byName = new Map<string, Table[]>();
    for (const t of sk.tables) byName.set(t.name, [...(byName.get(t.name) ?? []), t]);
    out.push('', `Tables (${byName.size} distinct, ${sk.tables.length} definitions):`);
    for (const [name, defs] of byName) {
      const first = defs[0]!;
      const more = defs.length > 1 ? ` [defined ${defs.length} times: ${defs.slice(1, 4).map((d) => `${d.file}:${d.line}`).join(', ')}${defs.length > 4 ? ', …' : ''}]` : '';
      out.push(`- ${name} (${first.file}:${first.line}): ${first.columns.slice(0, 12).join(', ')}${first.columns.length > 12 ? ', …' : ''}${more}`);
    }
  }
  if (sk.scripts.length) {
    // Hundreds of scripts: group by folder, with a few names each.
    const byDir = new Map<string, Script[]>();
    for (const sc of sk.scripts) {
      const d = sc.file.includes('/') ? sc.file.split('/').slice(0, -1).join('/') : '.';
      byDir.set(d, [...(byDir.get(d) ?? []), sc]);
    }
    out.push('', `Runnable scripts (${sk.scripts.length} in ${byDir.size} folders):`);
    for (const [d, list] of [...byDir].sort((a, b) => b[1].length - a[1].length)) {
      out.push(`- ${d}/ (${list.length}): ${list.slice(0, 5).map((x) => x.file.split('/').pop() + (x.summary ? ` (${x.summary.slice(0, 60)})` : '')).join('; ')}${list.length > 5 ? '; …' : ''}`);
    }
  }
  if (sk.pages.length) out.push('', `Dashboard pages (${sk.pages.length}): ${sk.pages.join(', ')}`);

  // Most imported modules are the shared primitives other code depends on.
  const imported = new Map<string, number>();
  for (const m of sk.modules) for (const i of m.imports) imported.set(i, (imported.get(i) ?? 0) + 1);
  const hubs = [...imported].sort((a, b) => b[1] - a[1]).slice(0, 25);
  if (hubs.length) out.push('', 'Most imported files (what much of the code depends on): ' + hubs.map(([f, n]) => `${f} (${n})`).join(', '));

  const covered = new Map<string, number>();
  for (const t of sk.tests) for (const c of t.covers) covered.set(c, (covered.get(c) ?? 0) + t.tests);
  const bigUntested = sk.modules.filter((m) => m.lines >= 150 && !covered.has(m.file)).sort((a, b) => b.lines - a.lines).slice(0, 15);
  if (bigUntested.length) out.push('', 'Larger modules no test imports directly: ' + bigUntested.map((m) => `${m.file} (${m.lines} lines)`).join(', '));

  const text = out.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (cut at ${maxChars} characters)` : text;
}

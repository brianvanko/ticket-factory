import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { z } from 'zod';

/**
 * How a UI repo's component library is found and held to its rules. The index is read from the repo's own files by
 * pattern, not by running its code. It is given to agents so they reuse and compose before they create, and it is the
 * base for the patch rules: a new component needs a story and a test, and may not repeat the name of one that exists.
 */
export const UiConfigSchema = z
  .object({
    /** Folders (relative to the repo root) whose .tsx files are components. */
    componentDirs: z.array(z.string()).default(['components', 'src/components']),
    /** A new component must come with a Storybook story. */
    requireStories: z.boolean().default(true),
    /** A new component must come with a unit test. */
    requireTests: z.boolean().default(true),
    /** Compares the built stories with the ticket's reference images. Leave it out to skip the design comparison. */
    visual: z
      .object({
        /** Builds a static Storybook, run after the repo's install command, for example `pnpm exec storybook build -o storybook-static`. */
        build: z.string(),
        /** Folder the build writes, relative to the repo root. It must hold iframe.html. */
        outDir: z.string().default('storybook-static'),
        /** Share of differing pixels below which a render counts as matching. */
        passBelow: z.number().min(0).max(1).default(0.02),
        /** Share above which the render is a failure. Between the two it is flagged for a person. */
        failAbove: z.number().min(0).max(1).default(0.1),
      })
      .strict()
      .optional(),
  })
  .strict();
export type UiConfig = z.infer<typeof UiConfigSchema>;

export interface LibraryEntry {
  name: string;
  /** Path relative to the repo root. */
  file: string;
  props: string[];
  hasStory: boolean;
  hasTest: boolean;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', 'coverage', 'storybook-static']);
const NOT_COMPONENT = /\.(stories|story|test|spec)\.[jt]sx?$/;

function walk(dir: string, out: string[], depth = 0): void {
  if (depth > 8 || !existsSync(dir)) return;
  for (const f of readdirSync(dir).sort()) {
    if (SKIP_DIRS.has(f)) continue;
    const p = join(dir, f);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out, depth + 1);
    else if (st.isFile()) out.push(p);
  }
}

function pascal(stem: string): string {
  return stem.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
}

/** Property names of the first `*Props` interface or type in a file. Pattern based; good enough to tell agents what exists. */
function propsOf(src: string): string[] {
  const m = /(?:interface\s+\w*Props[^{]*|type\s+\w*Props\s*=\s*[^{]*)\{([\s\S]*?)\n\}/.exec(src);
  if (!m) return [];
  return [...m[1]!.matchAll(/^\s*([A-Za-z_][\w]*)\??\s*:/gm)].map((x) => x[1]!).slice(0, 30);
}

export function indexLibrary(repoDir: string, cfg: UiConfig = UiConfigSchema.parse({})): LibraryEntry[] {
  const files: string[] = [];
  for (const d of cfg.componentDirs) walk(join(repoDir, d), files);
  const all = new Set(files.map((f) => relative(repoDir, f)));
  const entries: LibraryEntry[] = [];
  const seen = new Set<string>();
  for (const abs of files) {
    const file = relative(repoDir, abs);
    if (!/\.tsx$/.test(file) || NOT_COMPONENT.test(file)) continue;
    const src = readFileSync(abs, 'utf8');
    const stem = basename(file).replace(/\.tsx$/, '');
    const dir = file.slice(0, file.length - basename(file).length);
    const names = new Set<string>();
    for (const m of src.matchAll(/export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class)\s+([A-Z][A-Za-z0-9]*)/g)) names.add(m[1]!);
    for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) for (const n of m[1]!.split(',')) { const id = n.trim().split(/\s+as\s+/).pop()!.trim(); if (/^[A-Z][A-Za-z0-9]*$/.test(id)) names.add(id); }
    if (names.size === 0 && /export\s+default\s/.test(src)) names.add(pascal(stem));
    const hasStory = ['tsx', 'ts', 'jsx', 'mdx'].some((e) => all.has(`${dir}${stem}.stories.${e}`));
    const hasTest = ['tsx', 'ts'].some((e) => all.has(`${dir}${stem}.test.${e}`) || all.has(`${dir}${stem}.spec.${e}`) || all.has(`${dir}__tests__/${stem}.test.${e}`));
    const props = propsOf(src);
    for (const name of names) {
      const key = `${name}@${file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ name, file, props, hasStory, hasTest });
    }
  }
  return entries.sort((a, b) => a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
}

/** A compact index for an agent's brief. */
export function renderLibrary(entries: LibraryEntry[], limit = 150): string {
  if (entries.length === 0) return 'The repo has no components yet in its component folders.';
  const lines = entries.slice(0, limit).map((e) => `- ${e.name} (${e.file})${e.props.length ? ` props: ${e.props.join(', ')}` : ''}${e.hasStory ? '' : ' [no story]'}`);
  return `${lines.join('\n')}${entries.length > limit ? `\n… and ${entries.length - limit} more` : ''}`;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Judges the change in a library by comparing the index before and after. A new component repeating the name of one that
 * exists is a duplicate; a new component with no story or no test is incomplete. Returns reasons a coder can act on.
 */
export function judgeLibrary(before: LibraryEntry[], after: LibraryEntry[], cfg: UiConfig): string[] {
  const errors: string[] = [];
  const had = new Map(before.map((e) => [norm(e.name), e]));
  const hadAt = new Set(before.map((e) => `${e.name}@${e.file}`));
  for (const e of after) {
    if (hadAt.has(`${e.name}@${e.file}`)) continue;
    const dup = had.get(norm(e.name));
    if (dup) {
      errors.push(`${e.name} (${e.file}) repeats ${dup.name} which already exists at ${dup.file}; reuse it, or compose it, instead of writing another`);
      continue;
    }
    if (cfg.requireStories && !e.hasStory) errors.push(`new component ${e.name} (${e.file}) has no Storybook story: add ${e.file.replace(/\.tsx$/, '.stories.tsx')}`);
    if (cfg.requireTests && !e.hasTest) errors.push(`new component ${e.name} (${e.file}) has no unit test: add ${e.file.replace(/\.tsx$/, '.test.tsx')}`);
  }
  return errors;
}

export const LIBRARY_RULES = [
  'Before you write a component, look in the library list above. If one already does the job, use it. If several together do it, compose them.',
  'Create a new component only for something the library does not have. A new component needs a Storybook story and a unit test next to it.',
  'Use the repo\'s shadcn primitives and Tailwind theme tokens. Do not hard-code colours, spacing or fonts that the theme already names.',
  'Build the feature from these pieces; do not copy an existing component under another name.',
].map((r) => `- ${r}`).join('\n');

export function librarySection(repoName: string, repoDir: string, cfg: UiConfig): string {
  const entries = indexLibrary(repoDir, cfg);
  return `## Component library: ${repoName}\n\n${renderLibrary(entries)}\n\nRules for UI work:\n${LIBRARY_RULES}`;
}

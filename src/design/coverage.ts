import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { z } from 'zod';

/**
 * Which test or story shows each acceptance criterion. The coder claims it in out/evidence.json; the plane checks the
 * claim against the candidate: the file exists, a test file really contains a test with that name, a story file really
 * exports that story. Whether the test is any good is not decided here (L1 must pass, and the reviewer reads it); this
 * only stops a criterion from being silently left out.
 */
export const CriterionClaimSchema = z.object({
  /** 1-based number, as listed in the brief. */
  n: z.number().int().min(1).max(40),
  tests: z.array(z.object({ file: z.string().max(300), name: z.string().max(300) })).max(10).default([]),
  stories: z.array(z.object({ file: z.string().max(300), name: z.string().max(100) })).max(10).default([]),
  /** A criterion that cannot be shown by a test or a story, with the reason. Never counts as proof; always a warning. */
  waived: z.string().max(400).optional(),
});
export type CriterionClaim = z.infer<typeof CriterionClaimSchema>;

export interface CoverageRow {
  n: number;
  text: string;
  how: 'test' | 'story' | 'waived' | 'none';
  ok: boolean;
  detail: string;
}
export interface CoverageResult {
  status: 'passed' | 'flagged' | 'failed';
  rows: CoverageRow[];
}

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const STORY_FILE = /\.stories\.[cm]?[jt]sx?$/;

function readInside(dirs: string[], file: string): { ok: true; text: string } | { ok: false; why: string } {
  if (isAbsolute(file) || normalize(file).split(sep).includes('..')) return { ok: false, why: `${file} is outside the repo` };
  for (const d of dirs) {
    const p = join(d, file);
    if (existsSync(p) && statSync(p).isFile()) return { ok: true, text: readFileSync(p, 'utf8') };
  }
  return { ok: false, why: `${file} does not exist in the candidate` };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Two same-length views of some source: comments blanked out, and, in `masked`, string contents blanked too (quotes kept). A
 * call to `it(` or `test(` is looked for in `masked`, so one that only appears inside a string or a comment is not a call;
 * the name is then read from `plain`.
 */
export function scan(src: string): { plain: string; masked: string } {
  let plain = '';
  let masked = '';
  for (let i = 0; i < src.length; ) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') {
        plain += ' ';
        masked += ' ';
        i++;
      }
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (; i < stop; i++) {
        const blank = src[i] === '\n' ? '\n' : ' ';
        plain += blank;
        masked += blank;
      }
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === '\\' ? 2 : 1;
      const end = Math.min(j, src.length - 1);
      plain += src.slice(i, end + 1);
      masked += c + ' '.repeat(Math.max(0, end - i - 1)) + (end > i ? c : '');
      i = end + 1;
    } else {
      plain += c;
      masked += c;
      i++;
    }
  }
  return { plain, masked };
}

/**
 * Is there a plain `it("name", ...)` or `test("name", ...)` in the file, outside comments? A skipped, todo or focused test
 * (`it.skip`, `it.todo`, `it.only`, `xit`) is not a test that shows anything, so it does not count. Whether the test is
 * actually run, and passes, is what L1 says.
 */
export function hasTest(text: string, name: string): boolean {
  const { plain, masked } = scan(text);
  for (const m of masked.matchAll(/(?<![\w.$])(?:it|test)\(\s*(['"`])/g)) {
    const quote = m[1]!;
    const at = m.index! + m[0].length;
    if (plain.slice(at, at + name.length) === name && plain[at + name.length] === quote) return true;
  }
  return false;
}
export function hasStory(text: string, name: string): boolean {
  const { masked } = scan(text);
  return new RegExp(`export\\s+(?:const|function)\\s+${escapeRe(name)}\\b`).test(masked) || new RegExp(`export\\s*\\{[^}]*\\b${escapeRe(name)}\\b`).test(masked);
}

/** `repoDirs` are the candidate checkouts of the changed repos. */
export function checkCoverage(criteria: string[], claims: CriterionClaim[], repoDirs: string[]): CoverageResult {
  const rows: CoverageRow[] = criteria.map((text, i) => {
    const n = i + 1;
    const mine = claims.filter((c) => c.n === n);
    const problems: string[] = [];
    let how: CoverageRow['how'] = 'none';
    let detail = '';
    for (const c of mine) {
      for (const t of c.tests) {
        if (!TEST_FILE.test(t.file)) { problems.push(`${t.file} is not a test file`); continue; }
        const r = readInside(repoDirs, t.file);
        if (!r.ok) problems.push(r.why);
        else if (!hasTest(r.text, t.name)) problems.push(`${t.file} has no test named "${t.name}"`);
        else if (how === 'none') { how = 'test'; detail = `${t.file}: "${t.name}"`; }
      }
      for (const s of c.stories) {
        if (!STORY_FILE.test(s.file)) { problems.push(`${s.file} is not a story file`); continue; }
        const r = readInside(repoDirs, s.file);
        if (!r.ok) problems.push(r.why);
        else if (!hasStory(r.text, s.name)) problems.push(`${s.file} exports no story ${s.name}`);
        else if (how === 'none') { how = 'story'; detail = `${s.file}: ${s.name}`; }
      }
    }
    if (how !== 'none') return { n, text, how, ok: true, detail };
    const waived = mine.find((c) => c.waived)?.waived;
    if (waived) return { n, text, how: 'waived', ok: false, detail: `waived: ${waived}` };
    return { n, text, how: 'none', ok: false, detail: problems.length > 0 ? problems.join('; ') : 'no test or story is named for it' };
  });
  const missing = rows.some((r) => r.how === 'none');
  const waived = rows.some((r) => r.how === 'waived');
  return { status: missing ? 'failed' : waived ? 'flagged' : 'passed', rows };
}

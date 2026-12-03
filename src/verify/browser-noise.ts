import { z } from 'zod';

/**
 * Errors a browser reports during a journey that are expected for the app, so a person is not told about them on every run.
 * Declared by the owner in the repo's verification profile (`knownBrowserNoise`). Anything not matched by a rule is still flagged.
 *
 * A rule needs at least one of `status`, `url` or `text`, and every field it gives must match. `why` is shown to the reader.
 */
export const NoiseRuleSchema = z
  .object({
    /** An HTTP status, for example 401 for the call that asks who is signed in when nobody is. */
    status: z.number().int().min(100).max(599).optional(),
    /** A part of the URL path, for example `/api/me`. */
    url: z.string().min(1).optional(),
    /** A part of the text of the message, compared without regard to case. */
    text: z.string().min(1).optional(),
    why: z.string().min(1),
  })
  .strict()
  .refine((r) => r.status !== undefined || r.url !== undefined || r.text !== undefined, { message: 'a rule needs a status, a url or a text' });
export type NoiseRule = z.infer<typeof NoiseRuleSchema>;

export interface ObservedSplit {
  /** What nothing in the profile says is expected: this is what flags. */
  unexpected: string[];
  /** Matched by a rule. Counted and shown as "expected, ignored", never hidden. */
  expected: string[];
}

const HTTP = /^HTTP (\d{3}) (\S+)/;
const CONSOLE_STATUS = /^console error: Failed to load resource: the server responded with a status of (\d{3})\b/i;

function matches(rule: NoiseRule, entry: string): boolean {
  const http = HTTP.exec(entry);
  const status = http ? Number(http[1]) : (CONSOLE_STATUS.exec(entry)?.[1] ? Number(CONSOLE_STATUS.exec(entry)![1]) : undefined);
  if (rule.status !== undefined && status !== rule.status) return false;
  if (rule.url !== undefined && !(http && http[2]!.includes(rule.url))) return false;
  if (rule.text !== undefined && !entry.toLowerCase().includes(rule.text.toLowerCase())) return false;
  return true;
}

/**
 * Splits what a browser reported into expected and unexpected. The browser's own "Failed to load resource ... status of 401" line
 * carries no URL, so it is treated as expected only when every `HTTP 401 <url>` entry for that status in the same list was matched
 * by a rule: a 401 nobody listed keeps its console line flagged too.
 */
export function splitObserved(observed: string[], rules: NoiseRule[]): ObservedSplit {
  if (rules.length === 0) return { unexpected: [...observed], expected: [] };
  const expected: string[] = [];
  const unexpected: string[] = [];
  const httpUnmatched = new Set<number>();
  const httpMatched = new Set<number>();
  for (const e of observed) {
    const h = HTTP.exec(e);
    if (!h) continue;
    (rules.some((r) => matches(r, e)) ? httpMatched : httpUnmatched).add(Number(h[1]));
  }
  for (const e of observed) {
    if (HTTP.test(e)) {
      (rules.some((r) => matches(r, e)) ? expected : unexpected).push(e);
      continue;
    }
    const c = CONSOLE_STATUS.exec(e);
    if (c) {
      const s = Number(c[1]);
      const covered = httpMatched.has(s) && !httpUnmatched.has(s);
      (covered || rules.some((r) => r.url === undefined && matches(r, e)) ? expected : unexpected).push(e);
      continue;
    }
    (rules.some((r) => matches(r, e)) ? expected : unexpected).push(e);
  }
  return { expected, unexpected };
}

/** What changed in the browser between the base and the candidate, for a journey that ran on both. */
export function compareObserved(base: string[], candidate: string[]): { newInThisChange: string[]; alreadyOnBase: string[] } {
  const seen = new Set(base);
  return { newInThisChange: candidate.filter((c) => !seen.has(c)), alreadyOnBase: candidate.filter((c) => seen.has(c)) };
}

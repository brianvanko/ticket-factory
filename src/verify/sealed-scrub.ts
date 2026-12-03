import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { JourneyResult } from './docker.js';

const MIN_LENGTH = 6;

function strings(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    if (value.length >= MIN_LENGTH) out.add(value);
  } else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out);
}

function jsonText(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readFileSync(join(dir, f), 'utf8')) : [];
}

/**
 * The literal strings in the hidden case files (sealed and acceptance) that the public files do not also contain. A service
 * under test may keep a value a hidden case sent and show it later; these are what must never reach a public capture or
 * feedback. Strings the public cases share (paths, common words) stay readable.
 */
export function hiddenLiterals(hiddenDirs: string[], publicDirs: string[]): string[] {
  const publicText = publicDirs.flatMap(jsonText).join('\n');
  const found = new Set<string>();
  for (const text of hiddenDirs.flatMap(jsonText)) {
    try {
      strings(JSON.parse(text), found);
    } catch {
      // an unreadable case file is reported where the cases run
    }
  }
  return [...found].filter((s) => !publicText.includes(s)).sort((a, b) => b.length - a.length);
}

export const REDACTED = '[hidden-case value removed]';

export function redactHidden(text: string, literals: string[]): string {
  let out = text;
  for (const l of literals) if (out.includes(l)) out = out.split(l).join(REDACTED);
  return out;
}

/** Public results with every hidden-case literal removed from their text. */
export function redactResults(results: JourneyResult[] | null, literals: string[]): JourneyResult[] | null {
  if (!results || literals.length === 0) return results;
  return results.map((r) => ({
    ...r,
    failures: r.failures.map((f) => redactHidden(f, literals)),
    ...(r.observed ? { observed: r.observed.map((f) => redactHidden(f, literals)) } : {}),
    ...(r.external ? { external: r.external.map((f) => redactHidden(f, literals)) } : {}),
  }));
}

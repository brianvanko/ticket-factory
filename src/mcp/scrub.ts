import { findSecrets } from '../sandbox/secret-screen.js';
import { containsEmail, REDACTED_EMAIL } from '../util/pii.js';
import type { ScrubName } from './registry.js';

/**
 * What an MCP result goes through before any agent sees a word of it. The owner's rule is no email addresses anywhere, and the
 * data MCP servers hold (sessions, logs, traces, tickets) is full of personal data, so this runs on the host, on EVERY string of a
 * result (and on object keys), and it fails closed: when a scrubber throws, or something that should be gone is still there afterwards,
 * the whole result is withheld.
 */

export type ScrubCounts = Partial<Record<ScrubName | 'token', number>>;

interface Step {
  name: ScrubName;
  run(s: string): { text: string; n: number };
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const IPV4 = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const IPV6 = /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b|\b(?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4})?\b/g;
const PHONE = /(?<![\w.])\+?\d[\d\s().-]{7,}\d(?![\w.])/g;
const URL_WITH_QUERY = /\bhttps?:\/\/[^\s"'<>?#]+[?#][^\s"'<>]*/gi;

const replaceAll = (s: string, re: RegExp, to: string | ((m: string) => string)): { text: string; n: number } => {
  let n = 0;
  const text = s.replace(re, (m) => {
    n++;
    return typeof to === 'function' ? to(m) : to;
  });
  return { text, n };
};

const STEPS: Step[] = [
  { name: 'emails', run: (s) => replaceAll(s, EMAIL_RE, REDACTED_EMAIL) },
  {
    name: 'secrets',
    // A string that looks like it holds a credential is replaced whole: cutting out only the matched part would need the rule's
    // own boundaries, and a half-removed secret is worse than a removed line.
    run: (s) => (findSecrets(s).length > 0 ? { text: '[credential removed]', n: 1 } : { text: s, n: 0 }),
  },
  { name: 'ips', run: (s) => ipRun(s) },
  { name: 'phones', run: (s) => replaceAll(s, PHONE, '[number removed]') },
  { name: 'urlQuery', run: (s) => replaceAll(s, URL_WITH_QUERY, (m) => `${m.split(/[?#]/)[0]}?[query removed]`) },
];

function ipRun(s: string): { text: string; n: number } {
  const a = replaceAll(s, IPV4, '[ip removed]');
  const b = replaceAll(a.text, IPV6, '[ip removed]');
  return { text: b.text, n: a.n + b.n };
}

const stepFor = (name: ScrubName): Step => STEPS.find((x) => x.name === name)!;

export interface Scrubber {
  /** Scrubs one string. Throws never: a failure is reported by `ok: false`. */
  text(s: string): { text: string; ok: boolean };
  /** Scrubs every string in a JSON-like value, keys included. */
  deep(value: unknown): { value: unknown; ok: boolean };
  counts: ScrubCounts;
}

/**
 * A scrubber for one server. `names` is the entry's scrub list (emails are always in it). `tokens` are the secret values the
 * engine holds for this server: they are replaced wherever they appear, and finding one afterwards is a failure.
 */
export function makeScrubber(names: ScrubName[], tokens: string[] = []): Scrubber {
  const counts: ScrubCounts = {};
  // Emails and credentials are removed whatever the entry lists: the owner's rule is no email addresses anywhere, and a credential
  // that survives would make the closing check withhold the whole result.
  const order: ScrubName[] = [...new Set<ScrubName>(['emails', 'secrets', ...names])];
  const live = tokens.filter((t) => t.length >= 6);
  const bump = (k: ScrubName | 'token', n: number): void => {
    if (n > 0) counts[k] = (counts[k] ?? 0) + n;
  };

  const text = (input: string): { text: string; ok: boolean } => {
    try {
      let s = input;
      for (const t of live) {
        if (s.includes(t)) {
          const parts = s.split(t);
          bump('token', parts.length - 1);
          s = parts.join('[token]');
        }
      }
      // Line by line, so a credential on one line removes that line and not the whole result.
      s = s
        .split('\n')
        .map((line) => {
          let l = line;
          for (const name of order) {
            const r = stepFor(name).run(l);
            bump(name, r.n);
            l = r.text;
          }
          return l;
        })
        .join('\n');
      // After: nothing that should be gone may be left. Emails and tokens always; credentials always, whatever the list says.
      EMAIL_RE.lastIndex = 0;
      if (containsEmail(s) || live.some((t) => s.includes(t)) || findSecrets(s).length > 0) return { text: '', ok: false };
      return { text: s, ok: true };
    } catch {
      return { text: '', ok: false };
    }
  };

  const deep = (value: unknown): { value: unknown; ok: boolean } => {
    let ok = true;
    const walk = (v: unknown, depth: number): unknown => {
      if (depth > 12) {
        ok = false;
        return null;
      }
      if (typeof v === 'string') {
        const r = text(v);
        if (!r.ok) ok = false;
        return r.text;
      }
      if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
      if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
          const key = text(k);
          if (!key.ok) ok = false;
          out[key.text || '[key removed]'] = walk(x, depth + 1);
        }
        return out;
      }
      return v;
    };
    const result = walk(value, 0);
    return { value: result, ok };
  };

  return { text, deep, counts };
}

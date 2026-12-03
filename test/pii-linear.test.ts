import { describe, expect, it } from 'vitest';
import { containsEmail, redactEmails } from '../src/util/pii.js';

/** The regex the engine used before the linear scan. Kept here only as a reference for realistic inputs. */
const OLD = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const at = '@';
const addr = (local: string, domain: string) => `${local}${at}${domain}`; // no address literal in this file

const CORPUS = [
  `Contact ${addr('jane.doe', 'example.com')}, or (${addr('jane.doe', 'example.com')}); cc "${addr('a+b', 'sub.mail.example.org')}".`,
  '@router.get("/x") and @pytest.fixture and x @ y',
  `${addr('x', 'localhost')} and ${addr('a', 'b.c')} are not addresses`,
  `${addr('a', 'b.com.xyz')} then ${addr('a', 'b.co-op')} then ${addr('a', 'b.com')}.`,
  'plain text with no at sign at all, and 12.34.56 numbers',
  `${addr('a', 'b')}${addr('c', 'd.com')}`,
  `mail: ${addr('A.B_C%D+E-F', 'EXAMPLE.ORG')}!`,
  `-${addr('lead', 'example.net')} .${addr('dot', 'example.net')} _${addr('under', 'example.net')}`,
  `${addr('a', '.example.com')} ${addr('a', 'b..com')} ${addr('a', 'b.com.')} ${addr('a', 'b.c0m')}`,
  `git${at}github.com:org/repo.git and https://user${at}host.example.com/path`,
  `${addr('a', 'b.com')}x ${addr('a', 'b.comx')}x ${addr('a', 'b.com1')}`,
  `${at}${at}${at} a${at}${at}b.com ${addr('a', 'b')}${at}c.org`,
  `${addr('x', 'y.zz')}${addr('p', 'q.rr')}`,
];

describe('email redaction is linear and keeps its accept/reject decisions', () => {
  it('agrees with the old regex on realistic inputs', () => {
    for (const text of CORPUS) {
      expect(redactEmails(text), text).toBe(text.replace(OLD, '[email removed]'));
      expect(containsEmail(text), text).toBe(new RegExp(OLD.source).test(text));
    }
  });

  it('removes the whole address when the local part has an apostrophe or other legal characters', () => {
    expect(redactEmails(`${addr("o'brien", 'example.com')} wrote`)).toBe('[email removed] wrote');
    expect(redactEmails(`${addr('a!b#c$d&e*f/g=h?i^j{k|l}m~n', 'example.com')}`)).toBe('[email removed]');
    expect(containsEmail(`${addr("o'brien", 'example.com')}`)).toBe(true);
  });

  it('removes a very long local part completely (no cap that would leave a fragment)', () => {
    const out = redactEmails(`${addr('a'.repeat(200), 'example.com')} end`);
    expect(out).toBe('[email removed] end');
  });
});

describe('email redaction cannot be stalled by crafted text', () => {
  // The limit is in milliseconds. The old regex needed 20 to 28 seconds for the first three. The 1 MB inputs and the at-sign flood
  // (500,000 at signs) get looser bounds, because the full test run shares the machine with Docker; they still tell linear from quadratic.
  const inputs: [string, string, number][] = [
    ['100 KB of "a."', 'a.'.repeat(50_000), 100],
    ['an at sign then "b." x 30000 then "!"', `x${at}` + 'b.'.repeat(30_000) + '!', 100],
    ['an at sign then "b-" x 30000 then "!"', `x${at}` + 'b-'.repeat(30_000) + '!', 100],
    ['1 MB of "a"', 'a'.repeat(1_000_000), 500],
    ['1 MB of dots after an at sign', `x${at}` + '.'.repeat(1_000_000), 500],
    ['1 MB of "a" and at signs', `a${at}`.repeat(500_000), 1000],
  ];
  for (const [name, text, limit] of inputs) {
    it(`finishes in under ${limit} ms: ${name}`, () => {
      const t0 = performance.now();
      redactEmails(text);
      containsEmail(text);
      expect(performance.now() - t0).toBeLessThan(limit);
    });
  }
});

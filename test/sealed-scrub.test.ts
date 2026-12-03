import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hiddenLiterals, redactHidden, redactResults, REDACTED } from '../src/verify/sealed-scrub.js';

const dirWith = (files: Record<string, unknown>): string => {
  const d = mkdtempSync(join(tmpdir(), 'factory-scrub-'));
  mkdirSync(d, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), JSON.stringify(body));
  return d;
};

describe('hidden case literals', () => {
  const hidden = dirWith({ '001.json': { name: 'h', steps: [{ target: 'api', path: '/orders/1?probe=SEALED-MARK-7f3a91', body: { note: 'secret-note-123' }, expect: { status: 200 } }] } });
  const pub = dirWith({ '001.json': { name: 'p', steps: [{ target: 'api', path: '/orders/1', expect: { status: 200 } }] } });

  it('collects strings only the hidden cases contain', () => {
    const lits = hiddenLiterals([hidden], [pub]);
    expect(lits).toContain('/orders/1?probe=SEALED-MARK-7f3a91');
    expect(lits).toContain('secret-note-123');
    // shared with a public case, or too short to be a secret
    expect(lits).not.toContain('/orders/1');
    expect(lits).not.toContain('api');
  });

  it('removes them from failure text and observed text of public results', () => {
    const lits = hiddenLiterals([hidden], [pub]);
    expect(redactHidden('customer is "secret-note-123", expected "Ada"', lits)).toBe(`customer is "${REDACTED}", expected "Ada"`);
    const out = redactResults([{ file: '1.json', name: 'n', passed: false, failures: ['x secret-note-123 y'], observed: ['console error: secret-note-123'] }], lits)!;
    expect(JSON.stringify(out)).not.toContain('secret-note-123');
    expect(out[0]!.failures[0]).toContain(REDACTED);
  });

  it('leaves results alone when there is nothing hidden', () => {
    const r = [{ file: '1.json', name: 'n', passed: true, failures: [] as string[] }];
    expect(redactResults(r, [])).toBe(r);
    expect(redactResults(null, ['abcdefg'])).toBeNull();
  });
});

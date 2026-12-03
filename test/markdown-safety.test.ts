import { describe, expect, it } from 'vitest';
import { requirementsSection } from '../src/prset/requirements-section.js';
import { safeInline } from '../src/util/markdown.js';

/** The cells of a table row, split the way GitHub splits them: on a pipe that is not escaped. */
const cellsOf = (row: string): string[] => row.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());

const section = (text: string, source = text): string => {
  const rows = [{ id: 'R-1', text, source, status: 'not-shown' }];
  return requirementsSection({ requirements: { listed: true, rows } } as never, { valid: false } as never).join('\n');
};

describe('ticket text in a requirements table', () => {
  it('keeps a pipe after a backslash inside its cell', () => {
    const body = section('a\\|b and c');
    const row = body.split('\n').find((l) => l.startsWith('| R-1'))!;
    // id, asked, status, proof: four cells, whatever the text holds
    expect(cellsOf(row)).toHaveLength(4);
    expect(row).toContain('a\\\\\\|b');
  });

  it('keeps a plain pipe inside its cell as before', () => {
    const row = section('left | right').split('\n').find((l) => l.startsWith('| R-1'))!;
    expect(cellsOf(row)).toHaveLength(4);
    expect(row).toContain('left \\| right');
  });

  it('does not turn a @mention or a bare link in ticket text into a live mention or link', () => {
    const row = section('ask @someone and see https://evil.example/x or www.evil.example').split('\n').find((l) => l.startsWith('| R-1'))!;
    expect(row).not.toMatch(/@someone/);
    expect(row).not.toMatch(/https:\/\//);
    expect(row).not.toMatch(/www\./);
    expect(row).toContain('someone'); // the words are still readable
  });
});

describe('safeInline', () => {
  it('breaks a mention, a bare link and a link written in markdown, and keeps the words', () => {
    const out = safeInline('hello @team, open [docs](https://x.example/a) or www.x.example');
    expect(out).not.toMatch(/@team/);
    expect(out).not.toMatch(/\]\(/);
    expect(out).not.toMatch(/https:\/\//);
    const invisible = new RegExp(`${String.fromCharCode(0x200b)}|\\\\`, 'g');
    expect(out.replace(invisible, '')).toBe('hello @team, open [docs](https://x.example/a) or www.x.example');
  });

  it('leaves a code decorator and an address-free sentence alone', () => {
    expect(safeInline('call foo() then bar')).toBe('call foo() then bar');
    expect(safeInline('a @ b')).toBe('a @ b');
  });

  it('removes email addresses and keeps the redaction marker readable', () => {
    const mail = ['a', 'example.test'].join('@');
    expect(safeInline(`write to ${mail}`)).toBe('write to [email removed]');
  });
});

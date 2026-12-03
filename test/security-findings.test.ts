import { describe, expect, it } from 'vitest';
import { hasFindings, MAX_FINDINGS, parseFindings, ticketsFromFindings } from '../src/security/findings.js';

const line = (over: Partial<Record<'repo' | 'where' | 'sev' | 'kind' | 'why' | 'proof', string>> = {}): string => {
  const f = { repo: 'api', where: 'src/order.ts:12', sev: 'high', kind: 'injection', why: 'The id reaches the query text.', proof: 'Send an id with a quote.', ...over };
  return `FINDING: ${f.repo} | ${f.where} | ${f.sev} | ${f.kind} | ${f.why} | ${f.proof}`;
};
const join = (...parts: string[]): string => parts.join('');

describe('security audit findings', () => {
  it('recognises an audit by its marker line', () => {
    expect(hasFindings('SECURITY-AUDIT-FINDINGS\n' + line())).toBe(true);
    expect(hasFindings('What type is the column?')).toBe(false);
    expect(hasFindings('see SECURITY-AUDIT-FINDINGS in the middle')).toBe(false);
  });

  it('parses well-formed lines and names what it could not read', () => {
    const { findings, problems } = parseFindings(
      ['SECURITY-AUDIT-FINDINGS', line(), line({ where: 'src/page.ts:7', kind: 'authorization', sev: 'LOW' }), 'FINDING: api | not enough', line({ sev: 'urgent' }), line({ kind: 'magic' }), line({ where: '/etc/passwd:1' }), line({ where: 'a/../b.ts:1' }), line({ repo: 'bad repo!' })].join('\n'),
    );
    expect(findings.map((f) => `${f.path}:${f.line}:${f.severity}:${f.kind}`)).toEqual(['src/order.ts:12:high:injection', 'src/page.ts:7:low:authorization']);
    expect(problems).toHaveLength(6);
  });

  it('keeps at most ten findings', () => {
    const many = Array.from({ length: MAX_FINDINGS + 3 }, (_, i) => line({ where: `src/f${i}.ts:${i + 1}` }));
    const { findings, problems } = parseFindings(many.join('\n'));
    expect(findings).toHaveLength(MAX_FINDINGS);
    expect(problems.join()).toContain('the rest were not filed');
  });

  it('never carries a credential-shaped string into a ticket, and never quotes a secret it was told about', () => {
    const key = join('gh', 'p_', 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC2eF4hJ6');
    const leaky = parseFindings(line({ why: `The key ${key} is used for the call.`, proof: 'Read it.' })).findings[0]!;
    expect(leaky.why).toContain('withheld');
    expect(JSON.stringify(leaky)).not.toContain(key);
    const secret = parseFindings(line({ kind: 'hardcoded-secret', why: `An AWS key, ${join('AK', 'IA', 'ABCDEFGHIJKLMNOP')}`, proof: 'Rotate it.' })).findings[0]!;
    expect(secret.why).toContain('deliberately not quoted');
    expect(JSON.stringify(secret)).not.toContain('ABCDEFGHIJKLMNOP');
    expect(secret.proof).toContain('rotates it');
  });

  it('makes one draft ticket per finding, labelled for the security-fix playbook, quoting the audit as a claim', () => {
    const { findings } = parseFindings(line());
    const [t] = ticketsFromFindings(findings);
    expect(t!.repo).toBe('api');
    expect(t!.key).toBe('sec-finding:api:src/order.ts:12:injection');
    expect(t!.ticket.labels).toEqual(['factory', 'security-fix', 'playbook:security-fix', 'severity:high']);
    expect(t!.ticket.kind).toBe('bug');
    expect(t!.ticket.description).toContain('claim, quoted');
    expect(t!.ticket.title).toBe('Security (high): injection in src/order.ts:12');
  });
});

import { findSecrets } from '../sandbox/secret-screen.js';
import type { Ticket } from '../intake/tracker.js';
import { plain } from '../service/triggers.js';

/**
 * What a read-only security audit hands back. The `security-audit` playbook tells the investigator to put its findings in
 * `needsInfo` as lines in a fixed shape, after a marker line. The service turns each valid line into a draft ticket for the
 * owner to approve. The text is an agent's claim about code it read, so it is parsed strictly and quoted, never obeyed.
 *
 *   SECURITY-AUDIT-FINDINGS
 *   FINDING: <repo> | <path>:<line> | <severity> | <kind> | <why, one paragraph> | <how a test could show it with synthetic data>
 */
export const AUDIT_MARKER = 'SECURITY-AUDIT-FINDINGS';
export const FINDING_KINDS = ['injection', 'authorization', 'deserialization', 'ssrf', 'path-traversal', 'hardcoded-secret', 'weak-crypto', 'information-leak', 'other'] as const;
export const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
/** More than this in one audit is a sign the agent is padding; the rest are left for a second audit. */
export const MAX_FINDINGS = 10;

export type FindingKind = (typeof FINDING_KINDS)[number];
export type Severity = (typeof SEVERITIES)[number];

export interface Finding {
  repo: string;
  path: string;
  line: number;
  severity: Severity;
  kind: FindingKind;
  why: string;
  proof: string;
}

const SAFE_PATH = /^[A-Za-z0-9_.@+/-]+$/;
const WITHHELD = '(withheld: the text contained something shaped like a credential)';

export const hasFindings = (text: string): boolean => new RegExp(`^${AUDIT_MARKER}\\b`, 'm').test(text);

export function parseFindings(text: string): { findings: Finding[]; problems: string[] } {
  const findings: Finding[] = [];
  const problems: string[] = [];
  for (const raw of text.split('\n')) {
    const m = /^\s*FINDING:\s*(.*)$/.exec(raw);
    if (!m) continue;
    const fields = m[1]!.split(' | ').map((f) => f.trim());
    if (fields.length !== 6) {
      problems.push(`a finding line has ${fields.length} fields, not 6`);
      continue;
    }
    const [repo, where, severity, kind, why, proof] = fields as [string, string, string, string, string, string];
    const at = /^(.+):(\d{1,6})$/.exec(where);
    if (!at || !SAFE_PATH.test(at[1]!) || at[1]!.startsWith('/') || at[1]!.split('/').includes('..')) {
      problems.push('a finding names a location that is not a repo-relative path and line');
      continue;
    }
    if (!(SEVERITIES as readonly string[]).includes(severity.toLowerCase())) {
      problems.push(`a finding has the severity "${plain(severity, 20)}"`);
      continue;
    }
    if (!(FINDING_KINDS as readonly string[]).includes(kind.toLowerCase())) {
      problems.push(`a finding has the kind "${plain(kind, 30)}"`);
      continue;
    }
    if (!/^[A-Za-z0-9_.-]{1,60}$/.test(repo)) {
      problems.push('a finding names a repo that is not a plain name');
      continue;
    }
    if (findings.length >= MAX_FINDINGS) {
      problems.push(`more than ${MAX_FINDINGS} findings; the rest were not filed`);
      break;
    }
    const k = kind.toLowerCase() as FindingKind;
    // A secret is reported by where it is, never by what it is. The agent's own words about it are not used at all.
    const secretWhy = 'A hard-coded secret is in the code. Its value is deliberately not quoted here.';
    const secretProof = 'The owner rotates it (the factory never does). The code change is to read it from the environment.';
    const clean = (s: string): string => (findSecrets(s).length > 0 ? WITHHELD : plain(s, 500));
    findings.push({
      repo,
      path: at[1]!,
      line: Number(at[2]),
      severity: severity.toLowerCase() as Severity,
      kind: k,
      why: k === 'hardcoded-secret' ? secretWhy : clean(why),
      proof: k === 'hardcoded-secret' ? secretProof : clean(proof),
    });
  }
  return { findings, problems };
}

/** One draft ticket per finding, for the owner to approve. They run under the `security-fix` playbook. */
export function ticketsFromFindings(findings: Finding[]): { ticket: Omit<Ticket, 'id'>; key: string; repo: string }[] {
  return findings.map((f) => ({
    repo: f.repo,
    key: `sec-finding:${f.repo}:${f.path}:${f.line}:${f.kind}`,
    ticket: {
      title: `Security (${f.severity}): ${f.kind.replace(/-/g, ' ')} in ${f.path}:${f.line}`,
      description: [
        `A read-only security audit of ${f.repo} reported a possible weakness at ${f.path}:${f.line}.`,
        '',
        'The text below is the audit agent’s claim, quoted. It may be wrong. Check it against the code before changing anything.',
        `> kind: ${f.kind}, severity: ${f.severity}`,
        `> why: ${f.why}`,
        `> how to show it with synthetic data: ${f.proof}`,
        '',
        'Show the weakness with a test that uses only synthetic data and fails on the current code, then fix the cause and change nothing else. If it cannot be shown by a test, say so and stop.',
      ].join('\n'),
      kind: 'bug',
      labels: ['factory', 'security-fix', 'playbook:security-fix', `severity:${f.severity}`],
    },
  }));
}

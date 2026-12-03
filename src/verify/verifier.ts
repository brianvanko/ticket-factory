import type { ProofClaim } from '../plan/requirements.js';
import type { CriterionClaim } from '../design/coverage.js';
import type { Plan } from '../plan/schema.js';
import type { EvidenceManifest } from './evidence.js';

export interface VerifyInput {
  ticket: string;
  round: number;
  plan: Plan;
  /** Exact commits to verify. The plane clones these itself. */
  repos: { name: string; baseSha: string; headSha: string }[];
  /** Base commit of every repo in the service map. Unchanged services run at these. */
  pinned: Record<string, string>;
  /** The tracker's kind for the ticket. A feature must bring acceptance cases written by a person. */
  ticketKind?: 'bug' | 'feature' | 'chore';
  /** A dependency-bump ticket: the plane scans base and candidate for known vulnerabilities and holds the change to the result. */
  bump?: { advisories: string[] };
  /** For a UI change: which story the coder says matches each reference image. Claims, checked by rendering. */
  design?: { image: string; story: string }[];
  /** What could not be read of the design the ticket linked (a Figma file). Each becomes a `design-reference-unreadable` flag. */
  designNotes?: string[];
  /** The ticket's numbered acceptance criteria, and the coder's claims about which test or story shows each. */
  criteria?: { texts: string[]; claims: CriterionClaim[] };
  /** The coder's claims about what shows each requirement of the plan. Claims only; the plane decides what holds. */
  proofs?: ProofClaim[];
  /** Where logs and the manifest are written. */
  outDir: string;
}

/**
 * The verification plane as the orchestrator sees it. It is handed commits,
 * never an agent's report, and returns only what it ran itself.
 */
export interface Verifier {
  verify(input: VerifyInput): Promise<EvidenceManifest>;
}

import { run } from '../util/exec.js';

/**
 * Infrastructure faults: the machine or the registry misbehaved, so nothing was learned about the change.
 *
 * A failed gate must mean the change failed a check. When Docker's credential helper hangs, a registry rate-limits a pull or the
 * disk is full, the same image build fails for a change that is perfectly good, and recording that as a failed level throws away
 * the work (it happened: a critical security fix, a feature and a campaign step were lost to one hung helper). This file says
 * which failures are of that kind. It is deliberately conservative: when it is unsure, a failure stays a failure, because hiding
 * a real defect is worse than asking a person to look at a Docker hiccup.
 */

export interface InfraVerdict {
  infra: boolean;
  /** A short plain reason, for the evidence and the pull request. Set when `infra` is true. */
  reason?: string;
  /** True for a fault that will hit everything Docker does in this run (the daemon, the credential helper), not one image. */
  global?: boolean;
}

interface Signature {
  re: RegExp;
  reason: string;
  global?: boolean;
  /** A weak signature is overruled by a sign that the repo's own code or Dockerfile is what failed. */
  weak?: boolean;
  /** Also required, for a signature that only means infrastructure in a certain setting. */
  and?: RegExp;
}

const SIGNATURES: Signature[] = [
  { re: /error getting credentials/i, reason: "Docker could not read registry credentials (its credential helper hung or was killed)", global: true },
  { re: /docker-credential-[a-z]+/i, reason: "Docker's credential helper failed", global: true },
  { re: /cannot connect to the docker daemon|is the docker daemon running|docker daemon is not running|the docker daemon is not running|daemon is not running|error during connect.*(pipe|socket|docker)|docker\.sock.*(no such file|connection refused)/i, reason: 'the Docker daemon is not reachable', global: true },
  { re: /toomanyrequests|too many requests|(pull|unauthenticated) rate limit|rate limit(ed)? (exceeded|reached)|reached your (pull|unauthenticated) rate limit/i, reason: 'the image registry is rate limiting pulls' },
  { re: /no space left on device/i, reason: 'the disk Docker uses is full', global: true },
  { re: /tls handshake timeout/i, reason: 'a TLS handshake with the registry timed out' },
  { re: /context deadline exceeded/i, reason: 'a registry request timed out', and: /(pull|registry|manifest|resolve|failed to do request|client\.timeout|get "?https?:)/i, weak: true },
  { re: /failed to resolve source metadata/i, reason: 'the registry could not be reached to look up a base image', and: /(dial tcp|i\/o timeout|no such host|connection (refused|reset)|tls|eof|timeout|deadline|unavailable|temporary failure|credentials|network)/i, weak: true },
  { re: /i\/o timeout/i, reason: 'a network request timed out', weak: true },
  { re: /connection reset by peer|econnreset|etimedout|eai_again|temporary failure in name resolution|getaddrinfo/i, reason: 'a network error interrupted a download', weak: true },
  { re: /\beof\b/i, reason: 'a pull from the registry ended early (EOF)', and: /(pull|manifest|registry|head "?https?|get "?https?|image)/i, weak: true },
  // The Docker CLI reports a helper or build process that was killed this way; it is how the credential hang showed up.
  { re: /signal: killed/i, reason: 'a Docker process was killed (signal: killed)', global: true },
];

/** Signs that the repo's own code, tests or Dockerfile failed. They overrule the weak signatures only. */
const CODE_FAILURE =
  /error TS\d+|npm err! code e(?!connreset|timedout|ai_again|notfound)|npm error code e(?!connreset|timedout|ai_again|notfound)|eresolve|syntaxerror|module not found|modulenotfounderror|importerror|no matching distribution|could not find a version|command not found|cannot find module|pip(3)? .*(error|failed)|compilation failed|assertionerror|\d+ failed|failed to compile/i;

export interface InfraContext {
  exitCode?: number;
  timedOut?: boolean;
  /** Whether the Docker daemon answered a trivial question just now. Only used to decide about a timeout. */
  daemonResponds?: boolean;
}

/**
 * Whether a failed image build, pull or stack boot was an infrastructure fault. `text` is whatever the command printed.
 * A timeout of the plane's own wait is an infrastructure fault only when the daemon also failed to answer.
 */
export function classifyInfra(text: string, ctx: InfraContext = {}): InfraVerdict {
  const t = text ?? '';
  for (const s of SIGNATURES) {
    if (!s.re.test(t)) continue;
    if (s.and && !s.and.test(t)) continue;
    if (s.weak && CODE_FAILURE.test(t)) continue;
    return { infra: true, reason: s.reason, ...(s.global ? { global: true } : {}) };
  }
  if (ctx.timedOut && ctx.daemonResponds === false) return { infra: true, reason: 'Docker stopped answering while the check was running', global: true };
  return { infra: false };
}

/** True when the Docker daemon answers a trivial question within ten seconds. Never throws, never hangs. */
export async function dockerResponds(): Promise<boolean> {
  const r = await run('docker', ['info', '--format', '{{.ID}}'], { timeoutMs: 10_000 });
  return r.code === 0 && !r.timedOut;
}

/** The sentence a pull request carries when a level could not be checked because of an infrastructure fault. */
export function infraAdvice(ticket: string, reasons: string[]): string {
  const why = [...new Set(reasons)].join('; ');
  return `could not be checked because of a Docker problem, not because of the change (${why}); run \`factory verify ${ticket}\` again once Docker is working`;
}

/** Marks a check as not run because of an infrastructure fault. A level whose only failures are such checks is "not run", never "failed". */
export const INFRA_NOTE_PREFIX = 'infrastructure: ';

export interface RetryOptions {
  /** More tries after the first, spent only on infrastructure faults. */
  retries: number;
  /** Pause before try n (1-based) is `backoffMs * n`. */
  backoffMs: number;
  onRetry?: (verdict: InfraVerdict, retry: number) => void;
  /** Injected so a test does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Runs `attempt`, and runs it again (after a growing pause) while `judge` says the failure was an infrastructure fault, up to
 * `retries` more times. A success, or a failure that is not an infrastructure fault, ends it at once: a real defect is never retried.
 * Returns the last result, the verdict on it, and how many times it ran.
 */
export async function withInfraRetries<T>(
  attempt: () => Promise<T>,
  judge: (result: T) => Promise<InfraVerdict> | InfraVerdict,
  opts: RetryOptions,
): Promise<{ result: T; verdict: InfraVerdict; tries: number }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let result = await attempt();
  let verdict = await judge(result);
  let tries = 1;
  while (verdict.infra && tries <= opts.retries) {
    opts.onRetry?.(verdict, tries);
    await sleep(opts.backoffMs * tries);
    result = await attempt();
    verdict = await judge(result);
    tries++;
  }
  return { result, verdict, tries };
}

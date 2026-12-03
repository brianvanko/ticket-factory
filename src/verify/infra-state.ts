/**
 * What one verification run has learned about the infrastructure it runs on: the reasons it saw Docker, the registry or the browser
 * misbehave (a hung credential helper, a rate limit, a full disk), and whether a Docker-wide fault survived its retries. One
 * object per run, shared by every path that can meet such a fault (image builds, stack boots, journey runs), so a fault seen by one
 * is known to the others and later work is not tried against a daemon that has already failed.
 *
 * What a caller must know: `record(reason)` notes a fault; `record(reason, true)` also marks the whole run as down, after which
 * `down` is set for the rest of the run and callers skip work that needs Docker. A fault is infrastructure, never a result of the
 * change: the level that met it is "not run", never failed (see infra.ts for how a fault is told from a real failure).
 */
export class InfraState {
  private readonly reasons = new Set<string>();
  private downReason: string | undefined;

  /** Set once a Docker-wide fault survived its retries. */
  get down(): string | undefined {
    return this.downReason;
  }

  /** Every distinct reason seen so far, in the order first seen. */
  get seen(): string[] {
    return [...this.reasons];
  }

  get size(): number {
    return this.reasons.size;
  }

  record(reason: string, global = false): void {
    this.reasons.add(reason);
    if (global) this.downReason = reason;
  }
}

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stepIdPrefix } from './engine.js';
import { CampaignSchema, type CampaignState } from './model.js';

let tmpCounter = 0;

/** Thrown by `save` when the file changed after the state was read. Load the campaign again and redo the change. */
export class CampaignConflictError extends Error {
  constructor(
    readonly campaignId: string,
    readonly readRev: number,
    readonly currentRev: number,
  ) {
    super(`campaign ${campaignId} changed while it was being worked on (read revision ${readRev}, now ${currentRev}); run the command again`);
    this.name = 'CampaignConflictError';
  }
}

/** One JSON file per campaign under `<state>/campaigns/`, written atomically so a crash never leaves half a file. */
export class CampaignStore {
  constructor(private readonly dir: string) {}

  private file(id: string): string {
    return join(this.dir, `${id}.json`);
  }

  /**
   * Writes the campaign atomically. The file carries a revision that every save raises. A state read earlier than the file's
   * current revision is refused with a CampaignConflictError: the caller loads the campaign again and redoes its small change.
   * Without this, the service (which holds a campaign across long checks) could overwrite an owner's `campaign abort`.
   * The check and the rename are two steps, so a write that lands between them can still win; that window is milliseconds,
   * where the lost updates it replaces lasted as long as a check run, which can be minutes.
   */
  save(s: CampaignState): void {
    mkdirSync(this.dir, { recursive: true });
    const file = this.file(s.campaign.id);
    const mine = s.rev ?? 0;
    // A campaign that does not exist yet must not share step ticket ids with one that does: MIG-11 and MIG1-1 both give
    // MIG11S1-1, so the two would share one ticket and one event-log history. Existing campaigns keep their ids as they are.
    if (!existsSync(file)) {
      const mineKey = stepIdPrefix(s.campaign.id);
      const clash = this.list().find((o) => o.campaign.id !== s.campaign.id && stepIdPrefix(o.campaign.id) === mineKey);
      if (clash) throw new Error(`campaign ${s.campaign.id} would share step ticket ids with ${clash.campaign.id} (both start ${mineKey}S); choose a different campaign id`);
    }
    const onDisk = this.revOnDisk(file);
    if (onDisk !== mine) throw new CampaignConflictError(s.campaign.id, mine, onDisk);
    const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
    s.rev = mine + 1;
    try {
      writeFileSync(tmp, JSON.stringify(s, null, 2));
      renameSync(tmp, file);
    } catch (err) {
      s.rev = mine;
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  private revOnDisk(file: string): number {
    if (!existsSync(file)) return 0;
    try {
      const rev = (JSON.parse(readFileSync(file, 'utf8')) as { rev?: unknown }).rev;
      return typeof rev === 'number' ? rev : 0;
    } catch {
      return 0; // an unreadable file is replaced by a fresh state, as before
    }
  }

  get(id: string): CampaignState | undefined {
    const f = this.file(id);
    if (!existsSync(f)) return undefined;
    const s = JSON.parse(readFileSync(f, 'utf8')) as CampaignState;
    s.campaign = CampaignSchema.parse(s.campaign);
    return s;
  }

  /** The campaigns that can be read. A file that cannot be read is left out here and named by `problems()`. */
  list(): CampaignState[] {
    return this.scan().campaigns;
  }

  /** The campaign files that could not be read, each with a one-line reason. Empty when every file is fine. */
  problems(): CampaignProblem[] {
    return this.scan().problems;
  }

  private scan(): { campaigns: CampaignState[]; problems: CampaignProblem[] } {
    const campaigns: CampaignState[] = [];
    const problems: CampaignProblem[] = [];
    if (!existsSync(this.dir)) return { campaigns, problems };
    for (const file of readdirSync(this.dir).filter((f) => f.endsWith('.json')).sort()) {
      try {
        const s = this.get(file.slice(0, -5));
        if (s) campaigns.push(s);
      } catch (err) {
        const reason = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
        problems.push({ file, reason: reason.length > 200 ? `${reason.slice(0, 199)}…` : reason });
      }
    }
    return { campaigns, problems };
  }
}

export interface CampaignProblem {
  file: string;
  reason: string;
}

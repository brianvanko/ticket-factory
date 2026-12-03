import type { EventLog } from '../log/eventlog.js';
import type { CodeHost } from './codehost.js';
import type { EvidenceLinks } from './evidence-section.js';

/** What the evidence step records in the log for one repo: the evidence commit (null when nothing was published) and the files in it. */
export interface EvidenceRecord {
  repo: string;
  sha: string | null;
  files: { path: string; kind: EvidenceLinks['files'][number]['kind'] }[];
  notes: string[];
}

/** The links a PR shows, from a logged record. Permanent links name the evidence commit; a host without links uses the path. */
export function linksFromRecord(rec: EvidenceRecord, folder: string, host: Pick<CodeHost, 'fileUrl'>): EvidenceLinks | undefined {
  if (!rec.sha || rec.files.length === 0) return undefined;
  return { sha: rec.sha, folder, notes: rec.notes, files: rec.files.map((f) => ({ path: f.path, kind: f.kind, url: host.fileUrl?.(rec.repo, rec.sha!, f.path) ?? f.path })) };
}

/** The evidence the factory put in a repo's branch for a ticket, read back from the event log. Undefined when there is none. */
export function evidenceLinksFromLog(log: EventLog, host: Pick<CodeHost, 'fileUrl'>, repo: string, ticket: string, dir: string): EvidenceLinks | undefined {
  const rec = log.get<EvidenceRecord>(`evidence:${repo}:${ticket}`)?.payload;
  return rec ? linksFromRecord(rec, `${dir}/${ticket}`, host) : undefined;
}

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Content-addressed store for patches, so the event log holds hashes, not bulk text. */
export function putBlob(stateDir: string, content: string): string {
  const hash = createHash('sha256').update(content).digest('hex');
  const dir = join(stateDir, 'blobs');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, hash), content);
  return hash;
}

/** Reads a blob and checks it is still what its name says. A blob that was changed on disk is an error, never data. */
export function getBlob(stateDir: string, hash: string): string {
  const content = readFileSync(join(stateDir, 'blobs', hash), 'utf8');
  if (createHash('sha256').update(content).digest('hex') !== hash) throw new Error(`blob ${hash.slice(0, 12)} does not match its hash: the file was changed after it was written`);
  return content;
}

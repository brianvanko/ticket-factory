import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { envOr } from '../util/env.js';

/**
 * The kill switch. A file named HALT in a workspace's state folder halts that workspace; one in the factory home
 * (`$FACTORY_HOME`, default `~/.factory`) halts every workspace on the machine. While one exists, no new job starts,
 * and a running ticket stops at its next checkpoint.
 */
export const factoryHome = (): string => envOr('FACTORY_HOME') ?? join(homedir(), '.factory');

export function haltReason(stateDir: string): string | null {
  for (const [file, scope] of [[join(stateDir, 'HALT'), 'this workspace'], [join(factoryHome(), 'HALT'), 'every workspace']] as const) {
    if (existsSync(file)) {
      const why = readFileSync(file, 'utf8').trim();
      return `halted (${scope})${why ? `: ${why}` : ''}`;
    }
  }
  return null;
}

export function halt(dir: string, reason: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'HALT');
  writeFileSync(file, reason);
  return file;
}

export function unhalt(dir: string): boolean {
  const file = join(dir, 'HALT');
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

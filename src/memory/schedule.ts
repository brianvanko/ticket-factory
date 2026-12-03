import { join, resolve } from 'node:path';
import type { Context } from '../config.js';

/** Where this workspace's backups go: `service.backup.dir`, or `backups/` in the state folder. */
export function backupDir(ctx: Context): string {
  const dir = ctx.config.service.backup.dir;
  return dir ? resolve(ctx.paths.workspace, dir) : join(ctx.paths.state, 'backups');
}

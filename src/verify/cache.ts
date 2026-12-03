import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const sha256 = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');

/** Hash of every file under the given directories or files, by content and by path relative to each root. */
export function hashPaths(paths: string[]): string {
  const h = createHash('sha256');
  const walk = (p: string, rel: string): void => {
    if (!existsSync(p)) {
      h.update(`missing:${rel}\n`);
      return;
    }
    if (statSync(p).isDirectory()) {
      for (const name of readdirSync(p).sort()) walk(join(p, name), `${rel}/${name}`);
    } else {
      h.update(`${rel}\n`).update(readFileSync(p));
    }
  };
  // Relative names, so the same content under a different state directory hashes the same.
  paths.forEach((p, i) => walk(p, String(i)));
  return h.digest('hex');
}

/**
 * Remembers the result of a check for an exact set of inputs: git tree hashes,
 * the command, and the factory-owned files it depends on. Identical content
 * gives an identical key regardless of commit SHA, so the same tree is not
 * re-verified. Only results the caller marks as keepable are stored, which
 * keeps flaky failures out.
 */
/**
 * The in-memory adapter for the cache seam: the same `through` as `CheckCache`, kept in a map for the life of the process. It also
 * records every key it was asked about, so a test can pin a cache key byte for byte.
 */
export class MemoryCache {
  readonly asked: unknown[][] = [];
  private readonly values = new Map<string, unknown>();

  async through<T>(parts: unknown[], fn: () => Promise<T>, keep: (value: T) => boolean): Promise<{ value: T; cached: boolean }> {
    this.asked.push(parts);
    const key = sha256(JSON.stringify(parts));
    if (this.values.has(key)) return { value: JSON.parse(JSON.stringify(this.values.get(key))) as T, cached: true };
    const value = await fn();
    if (keep(value)) this.values.set(key, value);
    return { value, cached: false };
  }
}

export class CheckCache {
  constructor(
    private readonly dir: string,
    private readonly enabled = true,
  ) {}

  async through<T>(parts: unknown[], fn: () => Promise<T>, keep: (value: T) => boolean): Promise<{ value: T; cached: boolean }> {
    const file = join(this.dir, `${sha256(JSON.stringify(parts))}.json`);
    if (this.enabled && existsSync(file)) {
      return { value: JSON.parse(readFileSync(file, 'utf8')) as T, cached: true };
    }
    const value = await fn();
    if (this.enabled && keep(value)) {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(file, JSON.stringify(value));
    }
    return { value, cached: false };
  }
}

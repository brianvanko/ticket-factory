import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { NoiseRule } from '../verify/browser-noise.js';
import { ProfileSchema } from './schema.js';

/**
 * The browser errors the workspace's profiles say are expected, from every repo that has a profile. A journey runs against a
 * stack that several repos share, so the rules belong to the workspace, not to the one repo that changed. A profile that cannot be
 * read contributes nothing here (the plane reports it as `profile-invalid` elsewhere).
 */
export function workspaceNoiseRules(workspaceDir: string, repos: string[]): NoiseRule[] {
  const out: NoiseRule[] = [];
  for (const repo of repos) {
    const file = join(workspaceDir, 'verification', 'profiles', repo, 'profile.yaml');
    if (!existsSync(file)) continue;
    try {
      const parsed = ProfileSchema.safeParse(parse(readFileSync(file, 'utf8')));
      if (parsed.success) out.push(...parsed.data.knownBrowserNoise);
    } catch {
      /* an unreadable profile adds no rules */
    }
  }
  return out;
}

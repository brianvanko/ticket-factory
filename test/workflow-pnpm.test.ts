import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = join(__dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { packageManager?: string };

describe('workflows and the pinned pnpm version', () => {
  it('does not name a pnpm version in a workflow when package.json pins one (the action refuses two)', () => {
    if (!pkg.packageManager) return;
    const dir = join(root, '.github', 'workflows');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.yml'))) {
      const wf = parse(readFileSync(join(dir, file), 'utf8')) as { jobs?: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }> };
      for (const job of Object.values(wf.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (step.uses?.startsWith('pnpm/action-setup')) {
            expect(step.with?.version, `${file}: pnpm/action-setup must take its version from package.json`).toBeUndefined();
          }
        }
      }
    }
  });
});

import { describe, expect, it } from 'vitest';
import { limitsSection } from '../src/agents/session.js';
import { PROTECTED_FLOOR } from '../src/config.js';

/** Only the patch settings matter to this section. */
const ctxWith = (patch: Record<string, unknown>) => ({ config: { patch: { maxBytes: 200000, maxFiles: 40, allowDependencyChanges: false, allowScriptEdits: true, allowManifestFields: [], protectedPaths: PROTECTED_FLOOR, ...patch } } }) as never;

describe('the limits paragraph in the investigator and coder briefs', () => {
  it('states the size limits and tells the agent to plan within them and not to ask the owner to change them', () => {
    const s = limitsSection(ctxWith({ maxBytes: 900000, maxFiles: 25 }));
    expect(s).toContain('## Limits for this workspace');
    expect(s).toContain('at most 900000 bytes and touch at most 25 files');
    expect(s).toContain('Plan within them; do not ask the owner to change them; if the work cannot fit, split it into steps that do.');
  });

  it('says dependency files may not change by default, and that plain script edits are the one exception', () => {
    const s = limitsSection(ctxWith({}));
    expect(s).toContain('may not be changed, so do not add or upgrade a dependency');
    expect(s).toContain('package.json may change its plain scripts only');
    expect(limitsSection(ctxWith({ allowScriptEdits: false }))).toContain('package.json may not change.');
  });

  it('lists the extra manifest fields a migration workspace allows, and still forbids install hooks', () => {
    const s = limitsSection(ctxWith({ allowDependencyChanges: true, allowManifestFields: ['scripts', 'engines', 'type'] }));
    expect(s).toContain('Dependency files (package manifests, lock files, requirements and the like) may be changed.');
    expect(s).toContain('may also change these fields: scripts, engines, type');
    expect(s).toContain('never allowed');
    expect(limitsSection(ctxWith({ allowDependencyChanges: true }))).toContain('only the dependency fields of package.json may change');
  });

  it('summarises the protected paths by kind, and lists the workspace\'s own extra globs', () => {
    const s = limitsSection(ctxWith({ protectedPaths: [...PROTECTED_FLOOR, 'pytest.ini', 'secrets/**', 'infra/**'] }));
    expect(s).toContain('CI files; Docker and compose files; environment files; deploy configuration; database migrations; lint configuration; test configuration; install-time and build files; these paths: secrets/**, infra/**');
  });

  it('adds the security-bump rule only for a bump ticket', () => {
    expect(limitsSection(ctxWith({}), { labels: ['factory', 'security-bump'] })).toContain('This is a security bump: only dependency files may change.');
    expect(limitsSection(ctxWith({}), { labels: ['factory'] })).not.toContain('security bump');
  });

  it('holds no secret, address or project name', () => {
    const s = limitsSection(ctxWith({ allowDependencyChanges: true, allowManifestFields: ['scripts'] }));
    expect(s).not.toMatch(/@|token|password|https?:\/\//i);
  });
});

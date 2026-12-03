import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config.js';
import { OSV_IMAGE, osvArgs, parseOsv, useOsvImage } from '../src/security/osv.js';

afterEach(() => useOsvImage());

describe('the OSV-Scanner image', () => {
  it('is a released tag, never "latest"', () => {
    expect(OSV_IMAGE).toMatch(/^ghcr\.io\/google\/osv-scanner:v\d+\.\d+\.\d+$/);
  });

  it('is the one the scan runs, and a workspace can name another in its settings', () => {
    expect(osvArgs('/work/x')).toContain(OSV_IMAGE);
    useOsvImage('registry.example.test/osv-scanner:v9.9.9');
    expect(osvArgs('/work/x')).toContain('registry.example.test/osv-scanner:v9.9.9');
    expect(osvArgs('/work/x')).not.toContain(OSV_IMAGE);
    useOsvImage('  ');
    expect(osvArgs('/work/x')).toContain(OSV_IMAGE);
  });

  it('has a setting whose default is the same pinned tag', () => {
    expect(ConfigSchema.shape.security.parse({}).osv.image).toBe(OSV_IMAGE);
  });
});

describe('advisory ids used in labels', () => {
  const report = (id: string) =>
    JSON.stringify({ results: [{ source: { path: '/src/package-lock.json' }, packages: [{ package: { name: 'left-pad', version: '1.0.0' }, vulnerabilities: [{ id, summary: 's' }], groups: [{ ids: [id], max_severity: '8.1' }] }] }] });

  it('keeps only letters, digits and . _ : - so an id cannot split a Jira label', () => {
    const out = parseOsv(report('GHSA-abcd evil label/with#odd`chars'));
    expect(out.advisories).toHaveLength(1);
    expect(out.advisories![0]!.id).toBe('GHSA-abcd-evil-label-with-odd-chars');
    expect(out.advisories![0]!.aliases).toEqual(['GHSA-abcd-evil-label-with-odd-chars']);
  });

  it('leaves an ordinary id unchanged', () => {
    expect(parseOsv(report('GHSA-xxxx-yyyy-zzzz')).advisories![0]!.id).toBe('GHSA-xxxx-yyyy-zzzz');
    expect(parseOsv(report('CVE-2026-1234')).advisories![0]!.id).toBe('CVE-2026-1234');
  });
});

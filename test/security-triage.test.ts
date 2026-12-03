import { describe, expect, it } from 'vitest';
import type { Advisory } from '../src/security/scan.js';
import { isToolchainFinding, withPatchedVersions, type FetchLike } from '../src/security/triage.js';
import { ticketsFromAdvisories } from '../src/service/triggers.js';

const adv = (over: Partial<Advisory>): Advisory => ({ id: 'GHSA-aaaa-bbbb-cccc', package: 'left-pad', severity: 'high', title: 't', ...over });

describe('bump tickets from a scan', () => {
  it('drops findings about the toolchain, not the repo', () => {
    expect(isToolchainFinding(adv({ package: 'pip', id: 'PYSEC-2026-1' }))).toBe(true);
    expect(isToolchainFinding(adv({ package: 'setuptools', target: '. (python)' }))).toBe(true);
    expect(isToolchainFinding(adv({ package: 'requests', target: '. (python)' }))).toBe(false);
    expect(isToolchainFinding(adv({ package: 'pip', target: 'dashboard (node)' }))).toBe(false);
  });

  it('files one ticket per package and per part, naming the part', () => {
    const t = ticketsFromAdvisories('shop', [
      adv({ package: 'hono', target: 'dashboard (node)', id: 'GHSA-1111-2222-3333' }),
      adv({ package: 'hono', target: 'mcp (node)', id: 'GHSA-1111-2222-3333' }),
      adv({ package: 'hono', target: 'mcp (node)', id: 'GHSA-4444-5555-6666' }),
    ]);
    expect(t).toHaveLength(2);
    expect(t.map((x) => x.ticket.title).sort()).toEqual([
      'Bump hono in shop (dashboard (node)): 1 known vulnerability',
      'Bump hono in shop (mcp (node)): 2 known vulnerabilities',
    ]);
    expect(t[0]!.ticket.description).toContain('change only that folder');
  });

  it('keeps the old title for a repo with one part', () => {
    const t = ticketsFromAdvisories('shop', [adv({})]);
    expect(t[0]!.ticket.title).toBe('Bump left-pad in shop: 1 known vulnerability');
  });
});

describe('patched versions from the public advisory database', () => {
  const ok = (body: unknown): ReturnType<FetchLike> => Promise.resolve({ ok: true, json: async () => body });

  it('adds the first patched version for the package, and only looks up GitHub ids without one', async () => {
    const urls: string[] = [];
    const f: FetchLike = (url) => {
      urls.push(url);
      return ok({ vulnerabilities: [{ package: { name: 'other' }, first_patched_version: '9.9.9' }, { package: { name: 'Left-Pad' }, first_patched_version: '1.3.1' }] });
    };
    const out = await withPatchedVersions([adv({}), adv({ id: 'GHSA-dddd-eeee-ffff', fixedIn: '2.0.0' }), adv({ id: 'PYSEC-2026-1' })], f);
    expect(out[0]!.fixedIn).toBe('1.3.1');
    expect(out[1]!.fixedIn).toBe('2.0.0');
    expect(out[2]!.fixedIn).toBeUndefined();
    expect(urls).toEqual(['https://api.github.com/advisories/GHSA-aaaa-bbbb-cccc']);
  });

  it('leaves an advisory as it was when the lookup fails or returns something odd', async () => {
    const fail: FetchLike = () => Promise.reject(new Error('offline'));
    expect((await withPatchedVersions([adv({})], fail))[0]!.fixedIn).toBeUndefined();
    const bad: FetchLike = () => ok({ vulnerabilities: [{ package: { name: 'left-pad' }, first_patched_version: '1.0.0; rm -rf /' }] });
    expect((await withPatchedVersions([adv({})], bad))[0]!.fixedIn).toBeUndefined();
    const notOk: FetchLike = () => Promise.resolve({ ok: false, json: async () => ({}) });
    expect((await withPatchedVersions([adv({})], notOk))[0]!.fixedIn).toBeUndefined();
  });

  it('sends only the advisory id, with the token as a header and not in the URL', async () => {
    let seen: { url: string; auth?: string } | undefined;
    const f: FetchLike = (url, init) => {
      seen = { url, auth: init?.headers?.authorization };
      return ok({});
    };
    await withPatchedVersions([adv({})], f, 'tok_not_in_url');
    expect(seen!.url).not.toContain('tok_not_in_url');
    expect(seen!.auth).toBe('Bearer tok_not_in_url');
  });
});

import type { Advisory } from './scan.js';

/** Packages that live in a Python toolchain image, not in a repo's requirements. pip-audit reports them for the environment it ran in. */
const PYTHON_TOOLCHAIN = new Set(['pip', 'setuptools', 'wheel', 'distribute']);

/** A finding about the environment the scan ran in, not about code the repo ships. It never becomes a bump ticket. */
export function isToolchainFinding(a: Advisory): boolean {
  const python = a.target === undefined || /\bpython\b/i.test(a.target);
  return python && PYTHON_TOOLCHAIN.has(a.package.toLowerCase());
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

interface GhAdvisory {
  vulnerabilities?: { package?: { name?: string }; first_patched_version?: string | null }[];
}

/**
 * Fills in the patched version for GitHub advisories (GHSA-...) that the scanner did not name one for, from GitHub's public
 * advisory database, so a bump ticket says what to raise the package to and the agent (which has no network) need not ask.
 * Only the id is sent. A failed lookup leaves the advisory as it was. At most `limit` lookups, each with a short timeout.
 */
export async function withPatchedVersions(advisories: Advisory[], fetchFn: FetchLike, token?: string, limit = 60): Promise<Advisory[]> {
  const todo = advisories.filter((a) => !a.fixedIn && /^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/.test(a.id)).slice(0, limit);
  const found = new Map<string, string>();
  const headers: Record<string, string> = { accept: 'application/vnd.github+json', 'user-agent': 'factory' };
  if (token) headers.authorization = `Bearer ${token}`;
  for (let i = 0; i < todo.length; i += 6) {
    await Promise.all(
      todo.slice(i, i + 6).map(async (a) => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 8000);
        try {
          const r = await fetchFn(`https://api.github.com/advisories/${a.id}`, { headers, signal: ctl.signal });
          if (!r.ok) return;
          const j = (await r.json()) as GhAdvisory;
          const v = j.vulnerabilities?.find((x) => x.package?.name?.toLowerCase() === a.package.toLowerCase() && x.first_patched_version);
          if (v?.first_patched_version && /^[0-9A-Za-z.+_-]{1,40}$/.test(v.first_patched_version)) found.set(a.id, v.first_patched_version);
        } catch {
          /* leave it as it was */
        } finally {
          clearTimeout(timer);
        }
      }),
    );
  }
  return advisories.map((a) => (found.has(a.id) ? { ...a, fixedIn: found.get(a.id) } : a));
}

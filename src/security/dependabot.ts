import { dirname } from 'node:path';
import { HttpError } from '../util/http.js';
import type { FoundAdvisory } from './osv.js';

/**
 * GitHub's Dependabot alerts as a third, read-only source for `factory scan --github-alerts`. They are free on private repositories.
 * Reading them needs the token to have "Dependabot alerts: read" and the repository to have alerts turned on; when either is missing
 * GitHub answers 403 or 404 and the scan says how to fix that and carries on.
 */
export interface AlertsApi {
  paginate<T>(path: string): Promise<T[]>;
}

interface Alert {
  state?: string;
  dependency?: { package?: { name?: string }; manifest_path?: string };
  security_advisory?: { ghsa_id?: string; cve_id?: string | null; summary?: string; severity?: string };
  security_vulnerability?: { first_patched_version?: { identifier?: string } | null };
}

const clean = (s: unknown, max: number): string => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/`/g, "'").slice(0, max);

/** GitHub says `medium` where `npm audit` says `moderate`; one word for both keeps the lists comparable. */
const severityWord = (s: unknown): string => {
  const v = String(s ?? '').toLowerCase();
  return v === 'medium' ? 'moderate' : v || 'unknown';
};

export function mapAlerts(alerts: Alert[]): FoundAdvisory[] {
  const out: FoundAdvisory[] = [];
  for (const a of alerts) {
    if (a.state && a.state !== 'open') continue;
    const name = a.dependency?.package?.name;
    const ghsa = a.security_advisory?.ghsa_id;
    if (!name || !ghsa) continue;
    const fixed = a.security_vulnerability?.first_patched_version?.identifier;
    const manifest = String(a.dependency?.manifest_path ?? '');
    const folder = dirname(manifest) === '' ? '.' : dirname(manifest);
    out.push({
      id: clean(ghsa, 60),
      package: clean(name, 80),
      severity: clean(severityWord(a.security_advisory?.severity), 20),
      title: clean(a.security_advisory?.summary, 160),
      ...(fixed && /^[0-9A-Za-z.+_-]{1,40}$/.test(fixed) ? { fixedIn: fixed } : {}),
      aliases: [clean(ghsa, 60), ...(a.security_advisory?.cve_id ? [clean(a.security_advisory.cve_id, 60)] : [])],
      folder,
    });
  }
  return out;
}

export const ALERTS_OFF = 'github alerts: not available. Turn on Dependabot alerts for the repository (Settings, Code security, Dependabot alerts) and give the token "Dependabot alerts: read".';

/** Reads the open alerts of `owner/name`. A 403 or 404 is an answer ("not enabled"), not a failure of the scan. */
export async function fetchDependabotAlerts(api: AlertsApi, slug: string): Promise<{ advisories?: FoundAdvisory[]; note?: string }> {
  try {
    const alerts = await api.paginate<Alert>(`/repos/${slug}/dependabot/alerts?state=open`);
    return { advisories: mapAlerts(alerts) };
  } catch (err) {
    if (err instanceof HttpError && (err.status === 403 || err.status === 404)) return { note: ALERTS_OFF };
    return { note: `github alerts: not run (${clean(err instanceof Error ? err.message : err, 160)})` };
  }
}

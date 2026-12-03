import type { Ticket } from '../intake/tracker.js';
import { createIssue } from '../intake/jira-create.js';
import { UnknownOutcomeError, type JsonApi } from '../util/http.js';

/**
 * A campaign step as a Jira issue. The service creates one when it starts a step under the Jira tracker, and the issue's key becomes
 * the step's ticket id.
 *
 * Idempotent in two layers. The caller records the key in the campaign file before queueing the step, so a restart reuses it. And
 * every issue carries a label that names its campaign, step and attempt (`stepMarker`), so if the process dies after Jira made the
 * issue but before the key was saved, the next try finds the issue by that label instead of making a second one. Jira's search index
 * can lag by a few seconds; a retry happens on the service's next round, which is later than that.
 *
 * The honoured-label rule in jira.ts is unchanged. The issue is made with the owner's own token, so an owner is the author of every
 * label on it, control labels included; the factory adds none of those itself (no `playbook:`, `ui`, `security-bump`).
 */
export type JiraRequest = Pick<JsonApi, 'request'>;

/** The label that names one attempt at one step. Jira labels cannot hold spaces; campaign ids are letters, digits and dashes. */
export const stepMarker = (campaignId: string, step: number, attempt: number): string => `fstep-${campaignId}-s${step}-a${attempt}`;

/** The labels for a step's issue: never `factory` unless the workspace lists it in `campaign.stepLabels`. */
export function stepLabels(campaignId: string, marker: string, configured: string[]): string[] {
  return [...new Set([...configured, `campaign:${campaignId}`, marker])];
}

/** The issue already made for this marker, if any (the lowest key when there are several). */
export async function findStepIssue(api: JiraRequest, project: string, marker: string): Promise<string | undefined> {
  if (!/^[A-Z][A-Z0-9_]+$/.test(project)) throw new Error(`"${project}" is not a Jira project key`);
  const jql = `project = "${project}" AND labels = "${marker.replace(/"/g, '')}" ORDER BY created ASC`;
  const res = await api.request<{ issues?: { key: string }[] }>('GET', `/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=5`);
  const keys = (res?.issues ?? []).map((i) => i.key);
  keys.sort((a, b) => Number(a.split('-').pop()) - Number(b.split('-').pop()));
  return keys[0];
}

/** Makes the step's issue, or finds the one a crashed earlier try made. */
export async function createStepIssue(
  api: JiraRequest,
  project: string,
  ticket: Ticket,
  campaignId: string,
  step: number,
  attempt: number,
  configuredLabels: string[],
): Promise<{ key: string; reused: boolean }> {
  const marker = stepMarker(campaignId, step, attempt);
  const existing = await findStepIssue(api, project, marker);
  if (existing) return { key: existing, reused: true };
  try {
    const key = await createIssue(api, project, { title: ticket.title, description: ticket.description, kind: ticket.kind, labels: stepLabels(campaignId, marker, configuredLabels) });
    return { key, reused: false };
  } catch (err) {
    if (!(err instanceof UnknownOutcomeError)) throw err;
    // The request went out and the answer was lost. Jira may have made the issue: look for it by its marker before anything else.
    const found = await findStepIssue(api, project, marker);
    if (found) return { key: found, reused: true };
    throw new Error(`Jira may have made the issue for ${marker} but it cannot be found yet. Look in project ${project} for the label ${marker}; the step is not retried until the next round finds it or you remove the label.`);
  }
}

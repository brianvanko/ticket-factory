/** The files the factory put in the PR branch's evidence folder, and where each can be opened from. Plain data, so it can be logged. */
export interface EvidenceLinks {
  /** The evidence commit: the verified commit plus the evidence folder, nothing else. */
  sha: string;
  /** The ticket's folder, for example `factory-evidence/T-1`. */
  folder: string;
  files: { path: string; kind: 'index' | 'shot' | 'gif' | 'video'; url: string }[];
  /** Things a reviewer should know about what is and is not in the folder (a cap that dropped something, no GIF converter). */
  notes: string[];
}

const MAX_GIFS = 6;
const MAX_SHOTS = 4;

export const labelOf = (path: string): string => {
  const file = (path.split('/').pop() ?? path).replace(/\.(gif|jpg|webm|mp4)$/, '');
  // The reproduction run on the old and the new code is the before and after of a bug fix: say so.
  if (/^R\d-base-repro/.test(file)) return 'Reproduction on the old code';
  if (/^R\d-candidate-repro/.test(file)) return 'Reproduction on the new code';
  return file
    .replace(/^\d+-/, '')
    .replace(/-/g, ' ')
    .slice(0, 80);
};

const esc = (s: string): string => s.replace(/[<>&"|[\]]/g, ' ');

/**
 * The 'Evidence' part of the PR: the GIFs of the browser journeys and a few screenshots shown inline, a '▶ video' link under each GIF
 * (GitHub plays a committed video in its file viewer, not inside a PR description, so the GIF is the inline view), and a link to the index. The links are permanent (they name the evidence commit), so they keep working after the branch is deleted.
 */
export function evidenceFolderSection(e: EvidenceLinks): string[] {
  const gifs = e.files.filter((f) => f.kind === 'gif');
  const shots = e.files.filter((f) => f.kind === 'shot');
  const videos = e.files.filter((f) => f.kind === 'video');
  const index = e.files.find((f) => f.kind === 'index');
  const lines = [
    '',
    '### Evidence: what the browser did',
    '',
    `Recorded while the checks ran, on synthetic data. The files are in \`${e.folder}/\` on this branch, in one commit the factory added after verification (nothing else changed in it). They are removed later by \`factory evidence prune\`.`,
  ];
  // A video belongs to the GIF of the same run (same file name): its link sits right under the picture.
  const stemOf = (path: string): string => (path.split('/').pop() ?? path).replace(/\.[^.]+$/, '');
  const videoFor = (path: string) => videos.find((v) => stemOf(v.path) === stemOf(path));
  const linked = new Set<string>();
  for (const g of gifs.slice(0, MAX_GIFS)) {
    const v = videoFor(g.path);
    if (v) linked.add(v.path);
    lines.push('', `**${esc(labelOf(g.path))}**`, '', `<img src="${g.url}" alt="${esc(labelOf(g.path))}" width="480">`);
    if (v) lines.push('', `[▶ video](${v.url})`);
  }
  if (gifs.length > MAX_GIFS) lines.push('', `${gifs.length - MAX_GIFS} more GIF(s) are in the folder.`);
  if (shots.length > 0) {
    lines.push('', '**Screenshots**', '', shots.slice(0, MAX_SHOTS).map((s) => `<img src="${s.url}" alt="${esc(labelOf(s.path))}" width="240">`).join(' '));
    if (shots.length > MAX_SHOTS) lines.push('', `${shots.length - MAX_SHOTS} more screenshot(s) are in the folder.`);
  }
  const rest = videos.filter((v) => !linked.has(v.path));
  if (rest.length > 0) lines.push('', `▶ ${rest.map((v) => `[${esc(labelOf(v.path))}](${v.url})`).join(', ')}`);
  if (index) lines.push('', `[All journeys and results](${index.url})`);
  for (const n of e.notes) lines.push('', `_${esc(n)}_`);
  return lines;
}

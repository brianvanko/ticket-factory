import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { scrub } from '../memory/scrub.js';
import { redactEmails } from '../util/pii.js';
import { run } from '../util/exec.js';
import { ensureFactoryImage, imageExists } from '../verify/docker.js';
import type { EvidenceManifest } from '../verify/evidence.js';
import type { Context } from '../config.js';
import { planeEnv } from '../verify/env.js';
import type { EvidenceFile } from './evidence-push.js';

/** What one browser journey left behind: its pictures and its recording. */
export interface JourneyMedia {
  /** The journey's own name, for example `006-checkout-places-an-order` (a reproduction stage keeps its stage in the name). */
  name: string;
  /** The file stem its pictures and recording start with. */
  stem: string;
  /** The stage folder it came from, for example `L4-candidate-journeys`. */
  stage: string;
  shots: string[];
  failedShot?: string;
  video?: string;
}

const STAGE = /(journeys|repro)$/;
const STEM = /(-\d\d-.*|-failed-full-page)?\.(jpg|webm|zip)$/;

/** Reads `<outDir>/logs/screenshots/<stage>/` for every stage that holds journeys, preferring the full stack over a partial one. */
export function collectJourneys(outDir: string): JourneyMedia[] {
  const root = join(outDir, 'logs', 'screenshots');
  if (!existsSync(root)) return [];
  const byName = new Map<string, JourneyMedia>();
  const stages = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && STAGE.test(e.name)).map((e) => e.name).sort();
  // L4 is the full stack: it wins over L3 for a journey with the same name. A repro stage keeps its stage in the name.
  const rank = (s: string) => (/^L4/.test(s) ? 0 : /^L3/.test(s) ? 1 : 2);
  for (const stage of stages.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))) {
    const dir = join(root, stage);
    const groups = new Map<string, JourneyMedia>();
    for (const f of readdirSync(dir).sort()) {
      if (!/\.(jpg|webm)$/.test(f)) continue;
      const stem = f.replace(STEM, '').replace(/\.trace$/, '');
      const g = groups.get(stem) ?? { name: /repro$/.test(stage) ? `${stage}-${stem}` : stem, stem, stage, shots: [] };
      const full = join(dir, f);
      if (f.endsWith('.webm')) g.video = full;
      else if (/-failed-full-page\.jpg$/.test(f)) g.failedShot = full;
      else g.shots.push(full);
      groups.set(stem, g);
    }
    for (const g of groups.values()) if (!byName.has(g.name)) byName.set(g.name, g);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Which screenshots to keep, at most `max`: every failure picture first, then each journey's last step, then its first. */
export function chooseShots(journeys: JourneyMedia[], max: number): string[] {
  const picked: string[] = [];
  const add = (f: string | undefined) => {
    if (f && picked.length < max && !picked.includes(f)) picked.push(f);
  };
  for (const j of journeys) add(j.failedShot);
  for (const j of journeys) add(j.shots[j.shots.length - 1]);
  for (const j of journeys) add(j.shots[0]);
  return picked;
}

export type EvidenceKind = 'index' | 'shot' | 'gif' | 'video';
export interface SizedFile extends EvidenceFile {
  kind: EvidenceKind;
}

/**
 * Brings a set of files under `capBytes` by dropping, in this order: videos (largest first), GIFs (largest, that is longest, first),
 * then screenshots from the end. The index is never dropped. Returns what is kept and what was dropped.
 */
export function fitToCap(files: SizedFile[], capBytes: number): { kept: SizedFile[]; dropped: SizedFile[] } {
  const kept = [...files];
  const dropped: SizedFile[] = [];
  const total = () => kept.reduce((n, f) => n + f.data.length, 0);
  const drop = (pick: (f: SizedFile) => boolean, order: (a: SizedFile, b: SizedFile) => number) => {
    while (total() > capBytes) {
      const candidates = kept.filter(pick).sort(order);
      const victim = candidates[0];
      if (!victim) return;
      kept.splice(kept.indexOf(victim), 1);
      dropped.push(victim);
    }
  };
  drop((f) => f.kind === 'video', (a, b) => b.data.length - a.data.length);
  drop((f) => f.kind === 'gif', (a, b) => b.data.length - a.data.length);
  // Screenshots from the end: the last one in path order goes first.
  drop((f) => f.kind === 'shot', (a, b) => (a.path < b.path ? 1 : -1));
  return { kept, dropped };
}

export interface EvidenceBuild {
  files: SizedFile[];
  notes: string[];
  /** Journeys that had pictures or a recording. Zero means nothing is published for this ticket. */
  journeys: number;
}

export interface Converter {
  /** Turns each .webm in `inDir` into a .gif and an H.264 .mp4 and shrinks the .jpg files, writing to `outDir`. Resolves to a note when it could not. */
  convert(inDir: string, outDir: string, limits: { gifKb: number; jpgKb: number; mp4Kb: number }): Promise<{ ok: boolean; note?: string }>;
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'file';

const journeyStatus = (j: JourneyMedia, manifest: EvidenceManifest): string => {
  if (j.failedShot) return 'failed (picture of the failure kept)';
  if (/repro$/.test(j.stage)) return /base/.test(j.stage) ? 'reproduction on the old code' : 'reproduction on the new code';
  const id = /^L4/.test(j.stage) ? 'L4:stack:journeys' : (() => {
    const m = /^L3-(.+)-journeys$/.exec(j.stage);
    return m ? `L3:${m[1]}:journeys` : '';
  })();
  const check = manifest.levels.flatMap((l) => l.checks).find((c) => c.id === id);
  return check ? (check.passed ? 'passed' : 'part of a run that did not pass') : 'ran';
};

/** The index a reviewer reads first. Plain text, scrubbed of email addresses and secrets. */
export function renderIndex(o: { ticket: string; manifest: EvidenceManifest; journeys: JourneyMedia[]; files: SizedFile[]; notes: string[] }): string {
  const has = (p: string) => o.files.some((f) => f.path === p);
  const rows = o.journeys.map((j) => {
    const stem = safeName(j.name);
    const pics = o.files.filter((f) => f.kind === 'shot' && f.path.startsWith(`screenshots/${stem}-`)).length;
    const gif = has(`gifs/${stem}.gif`) ? `[gif](gifs/${stem}.gif)` : 'none';
    const videoFile = ['mp4', 'webm'].map((x) => `videos/${stem}.${x}`).find(has);
    const video = videoFile ? `[video](${videoFile})` : 'none';
    return `| ${j.name} | ${journeyStatus(j, o.manifest)} | ${j.shots.length + (j.failedShot ? 1 : 0)} taken, ${pics} kept | ${gif} | ${video} |`;
  });
  const text = [
    `# Evidence for ${o.ticket}`,
    '',
    `What the browser did while the verification plane checked this change. Gate: **${o.manifest.gate}**, reached ${o.manifest.reached} (target ${o.manifest.target}), reproduction ${o.manifest.repro.grade}.`,
    'The data is synthetic. The proof is the plane\'s result recorded in the pull request; these files are what a reviewer can look at.',
    '',
    '| Journey | Result | Pictures | GIF | Video |',
    '| --- | --- | --- | --- | --- |',
    ...(rows.length ? rows : ['| (none) | | | | |']),
    ...(o.notes.length ? ['', '## Notes', ...o.notes.map((n) => `- ${n}`)] : []),
    '',
    'This folder is added by the factory, not by an agent, and is removed later by `factory evidence prune`.',
    '',
  ].join('\n');
  return scrub(redactEmails(text));
}

/**
 * Builds the files of one ticket's evidence folder from a verification run's output folder. Pictures are shrunk and recordings
 * become GIFs by `converter` (ffmpeg in a container with no network); where it cannot run, the original pictures that already
 * fit are used, GIFs are left out, and the index says so. Nothing is returned for a ticket with no journeys.
 */
export async function buildEvidence(o: {
  ticket: string;
  outDir: string;
  manifest: EvidenceManifest;
  maxKb: number;
  maxScreenshots: number;
  converter: Converter;
}): Promise<EvidenceBuild> {
  const journeys = collectJourneys(o.outDir).filter((j) => j.shots.length > 0 || j.failedShot || j.video);
  if (journeys.length === 0) return { files: [], notes: [], journeys: 0 };
  const notes: string[] = [];
  const picks = chooseShots(journeys, o.maxScreenshots);
  const work = mkdtempSync(join(tmpdir(), 'factory-evidence-in-'));
  const outWork = mkdtempSync(join(tmpdir(), 'factory-evidence-out-'));
  try {
    // Flat names, one folder in and one out. `<stem>` ties a picture or recording to its journey.
    const nameFor = new Map<string, string>();
    for (const j of journeys) {
      const stem = safeName(j.name);
      if (j.video) {
        copyFileSync(j.video, join(work, `${stem}.webm`));
        nameFor.set(j.video, `${stem}.webm`);
      }
      for (const s of picks.filter((p) => j.shots.includes(p) || p === j.failedShot)) {
        const rest = basename(s, '.jpg').slice(j.stem.length).replace(/^-+/, '') || 'picture';
        const n = `${stem}-${safeName(rest)}.jpg`;
        copyFileSync(s, join(work, n));
        nameFor.set(s, n);
      }
    }
    for (const f of readdirSync(work)) chmodSync(join(work, f), 0o644);
    chmodSync(work, 0o755);
    chmodSync(outWork, 0o777);
    const conv = await o.converter.convert(work, outWork, { gifKb: 2000, jpgKb: 150, mp4Kb: 3000 });
    if (!conv.ok) notes.push(conv.note ?? 'The converter did not run, so there are no GIFs and the pictures are left as they were.');
    const read = (p: string): Buffer | null => (existsSync(p) && statSync(p).isFile() ? readFileSync(p) : null);
    const files: SizedFile[] = [];
    for (const f of readdirSync(outWork).sort()) {
      const data = read(join(outWork, f));
      if (!data) continue;
      if (f.endsWith('.gif')) files.push({ kind: 'gif', path: `gifs/${f}`, data });
      else if (f.endsWith('.mp4')) files.push({ kind: 'video', path: `videos/${f}`, data });
      else if (f.endsWith('.jpg') && data.length <= 150 * 1024) files.push({ kind: 'shot', path: `screenshots/${f}`, data });
    }
    // Pictures the converter did not produce are used as they are, only when they already fit.
    for (const [src, name] of nameFor) {
      if (!name.endsWith('.jpg') || files.some((f) => f.path === `screenshots/${name}`)) continue;
      const data = read(src);
      if (data && data.length <= 150 * 1024) files.push({ kind: 'shot', path: `screenshots/${name}`, data });
    }
    if (!files.some((f) => f.kind === 'gif') && journeys.some((j) => j.video)) notes.push('No GIFs: the recordings could not be converted. The original recordings are included when they fit.');
    // A recording the converter could not turn into an .mp4 is kept as it was (.webm), when it fits; GitHub may not play it.
    for (const j of journeys) {
      if (!j.video || files.some((f) => f.kind === 'video' && f.path === `videos/${safeName(j.name)}.mp4`)) continue;
      const data = read(j.video);
      if (data) files.push({ kind: 'video', path: `videos/${safeName(j.name)}.webm`, data });
    }
    const cap = o.maxKb * 1024;
    // Leave room for the index, which is small and never dropped.
    const fit = fitToCap(files, Math.max(0, cap - 8 * 1024));
    if (fit.dropped.length) {
      const by = (k: EvidenceKind) => fit.dropped.filter((f) => f.kind === k).length;
      const others = [by('gif') && `${by('gif')} GIF(s)`, by('shot') && `${by('shot')} screenshot(s)`].filter(Boolean);
      if (others.length > 0) notes.push(`Over the ${o.maxKb} KB limit, so left out: ${others.join(', ')}.`);
      // Videos go first. Say so in one plain line; when the GIF of the same run is kept it shows what the video would have.
      if (by('video') > 0) notes.push(`${by('video') === 1 ? 'video' : 'videos'} dropped: over the size limit${fit.kept.some((f) => f.kind === 'gif') ? '; the GIF shows the same run' : ''}.`);
    }
    const index = renderIndex({ ticket: o.ticket, manifest: o.manifest, journeys, files: fit.kept, notes });
    const all: SizedFile[] = [{ kind: 'index', path: 'index.md', data: Buffer.from(index) }, ...fit.kept];
    return { files: all, notes, journeys: journeys.length };
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(outWork, { recursive: true, force: true });
  }
}

/** ffmpeg in the `factory-evidence` image: no network, a read-only view of the pictures, a small writable output folder. */
export function dockerConverter(ctx: Pick<Context, 'config' | 'paths'>): Converter {
  return {
    async convert(inDir, outDir, limits) {
      const image = ctx.config.evidence.image;
      try {
        if (!(await imageExists(image))) await ensureFactoryImage(image, ctx.paths.root, 'evidence');
      } catch (err) {
        return { ok: false, note: `The evidence image ${image} could not be built (${(err as Error).message.slice(0, 120)}), so there are no GIFs.` };
      }
      const r = await run('docker', ['run', '--rm', '--network', 'none', '--cpus', '1', '--memory', '512m', '--pids-limit', '128', '-v', `${inDir}:/in:ro`, '-v', `${outDir}:/out`, image, '/in', '/out', String(limits.gifKb), String(limits.jpgKb), String(limits.mp4Kb)], { env: planeEnv({}), timeoutMs: 5 * 60_000 });
      return r.code === 0 ? { ok: true } : { ok: false, note: 'The converter failed, so there are no GIFs and the pictures are left as they were.' };
    },
  };
}


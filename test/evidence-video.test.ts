import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildEvidence, type Converter } from '../src/prset/evidence-folder.js';
import { evidenceFolderSection } from '../src/prset/evidence-section.js';
import { GitHubCodeHost } from '../src/prset/github.js';
import { FakeVerifier, PLAN, makeWorld } from './helpers.js';

async function manifestFor() {
  const w = makeWorld();
  return w.deps({}, new FakeVerifier()).verifier.verify({ ticket: 'T-1', round: 0, plan: PLAN, repos: [{ name: 'api', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }] } as never);
}

function runFolder(stages: Record<string, string[]>): string {
  const out = mkdtempSync(join(tmpdir(), 'ev-video-'));
  for (const [stage, files] of Object.entries(stages)) {
    const dir = join(out, 'logs', 'screenshots', stage);
    mkdirSync(dir, { recursive: true });
    for (const f of files) writeFileSync(join(dir, f), Buffer.alloc(200, 7));
  }
  return out;
}

/** A converter that makes a GIF and an H.264 .mp4 of the given size for each recording, as the evidence image does. */
const withMp4 = (mp4Bytes: number): Converter => ({
  async convert(inDir, outDir) {
    for (const f of readdirSync(inDir)) {
      if (f.endsWith('.webm')) {
        writeFileSync(join(outDir, f.replace('.webm', '.gif')), Buffer.alloc(300, 9));
        writeFileSync(join(outDir, f.replace('.webm', '.mp4')), Buffer.alloc(mp4Bytes, 5));
      } else if (f.endsWith('.jpg')) copyFileSync(join(inDir, f), join(outDir, f));
    }
    return { ok: true };
  },
});

const STAGES = { 'L4-candidate-journeys': ['001-home-01-open.jpg', '001-home.webm'] };

describe('videos in the evidence folder', () => {
  it('commits an .mp4 for each recording, not the raw .webm, and the index links it', async () => {
    const b = await buildEvidence({ ticket: 'T-1', outDir: runFolder(STAGES), manifest: await manifestFor(), maxKb: 4000, maxScreenshots: 8, converter: withMp4(5000) });
    const videos = b.files.filter((f) => f.kind === 'video').map((f) => f.path);
    expect(videos).toEqual(['videos/001-home.mp4']);
    expect(b.files.some((f) => f.path.endsWith('.webm'))).toBe(false);
    expect(b.files.find((f) => f.kind === 'index')!.data.toString()).toContain('[video](videos/001-home.mp4)');
  });

  it('falls back to the original recording when it could not be converted, and says nothing about a dropped video', async () => {
    const noMp4: Converter = {
      async convert(inDir, outDir) {
        for (const f of readdirSync(inDir)) if (f.endsWith('.webm')) writeFileSync(join(outDir, f.replace('.webm', '.gif')), Buffer.alloc(300, 9));
        return { ok: true };
      },
    };
    const b = await buildEvidence({ ticket: 'T-1', outDir: runFolder(STAGES), manifest: await manifestFor(), maxKb: 4000, maxScreenshots: 8, converter: noMp4 });
    expect(b.files.filter((f) => f.kind === 'video').map((f) => f.path)).toEqual(['videos/001-home.webm']);
    expect(b.notes.join()).not.toContain('dropped');
  });

  it('drops a video first when the folder is over its limit, and says so in one plain line that points to the GIF', async () => {
    // 20 KB cap, 8 KB kept back for the index: a 30 KB video does not fit, the GIF and pictures do.
    const b = await buildEvidence({ ticket: 'T-1', outDir: runFolder(STAGES), manifest: await manifestFor(), maxKb: 20, maxScreenshots: 8, converter: withMp4(30_000) });
    expect(b.files.some((f) => f.kind === 'video')).toBe(false);
    expect(b.files.some((f) => f.kind === 'gif')).toBe(true);
    expect(b.notes).toContain('video dropped: over the size limit; the GIF shows the same run.');
    expect(b.notes.join()).not.toContain('Over the 20 KB limit');
  });

  it('shows a labelled ▶ video link under the GIF it belongs to, and the dropped-video line', () => {
    const f = (path: string, kind: 'gif' | 'video' | 'index', url: string) => ({ path, kind, url });
    const text = evidenceFolderSection({
      sha: 'e'.repeat(40),
      folder: 'factory-evidence/T-1',
      notes: ['video dropped: over the size limit; the GIF shows the same run.'],
      files: [f('d/gifs/001-home.gif', 'gif', 'https://h/g.gif?raw=true'), f('d/videos/001-home.mp4', 'video', 'https://h/blob/v.mp4'), f('d/videos/002-pay.mp4', 'video', 'https://h/blob/p.mp4')],
    }).join('\n');
    expect(text).toContain('[▶ video](https://h/blob/v.mp4)');
    expect(text.indexOf('<img src="https://h/g.gif?raw=true"')).toBeLessThan(text.indexOf('[▶ video](https://h/blob/v.mp4)'));
    // a video with no GIF is still linked, with its own name
    expect(text).toContain('[pay](https://h/blob/p.mp4)');
    expect(text).toContain('_video dropped: over the size limit; the GIF shows the same run._');
    // GitHub cannot play a video inside a PR description, so the page never says it plays there
    expect(text).not.toMatch(/plays? (inline|here|in this)/i);
  });
});

describe('the link to a committed file', () => {
  it('opens a video in the repository viewer, and keeps ?raw=true for pictures', () => {
    const gh = new GitHubCodeHost({ token: 't', repos: { api: 'acme/orders-api' }, fetch: (async () => new Response('{}')) as never, apiUrl: 'https://gh.test', gitUrl: 'https://host.test' });
    const sha = 'e'.repeat(40);
    expect(gh.fileUrl('api', sha, 'factory-evidence/T-1/videos/001-home.mp4')).toBe(`https://host.test/acme/orders-api/blob/${sha}/factory-evidence/T-1/videos/001-home.mp4`);
    expect(gh.fileUrl('api', sha, 'factory-evidence/T-1/gifs/001-home.gif')).toMatch(/\?raw=true$/);
  });
});

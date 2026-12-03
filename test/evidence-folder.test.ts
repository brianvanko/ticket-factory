import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildEvidence, chooseShots, collectJourneys, fitToCap, renderIndex, type Converter, type SizedFile } from '../src/prset/evidence-folder.js';
import type { EvidenceManifest } from '../src/verify/evidence.js';
import { FakeVerifier, PLAN, makeWorld } from './helpers.js';

const file = (kind: SizedFile['kind'], path: string, bytes: number): SizedFile => ({ kind, path, data: Buffer.alloc(bytes, 1) });

async function manifestFor(): Promise<EvidenceManifest> {
  const w = makeWorld();
  const deps = w.deps({}, new FakeVerifier());
  return deps.verifier.verify({ ticket: 'T-1', round: 0, plan: PLAN, repos: [{ name: 'api', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }] } as never);
}

/** What the plane leaves for one run: <out>/logs/screenshots/<stage>/<journey>[-NN-step].jpg|.webm|.trace.zip */
function runFolder(stages: Record<string, string[]>): string {
  const out = mkdtempSync(join(tmpdir(), 'ev-run-'));
  for (const [stage, files] of Object.entries(stages)) {
    const dir = join(out, 'logs', 'screenshots', stage);
    mkdirSync(dir, { recursive: true });
    for (const f of files) writeFileSync(join(dir, f), Buffer.alloc(200, 7));
  }
  return out;
}

const passThrough: Converter = {
  async convert(inDir, outDir) {
    for (const f of readdirSync(inDir)) {
      if (f.endsWith('.webm')) writeFileSync(join(outDir, f.replace('.webm', '.gif')), Buffer.alloc(300, 9));
      else if (f.endsWith('.jpg')) copyFileSync(join(inDir, f), join(outDir, f));
    }
    return { ok: true };
  },
};

describe('what the browser journeys left behind', () => {
  it('groups pictures, recordings and traces by journey, prefers the full stack over a partial one, and keeps a failure picture apart', () => {
    const out = runFolder({
      'L3-api-journeys': ['001-home-01-open.jpg', '001-home.webm'],
      'L4-candidate-journeys': ['001-home-01-open.jpg', '001-home-02-total.jpg', '001-home.webm', '001-home.trace.zip', '002-pay-01-open.jpg', '002-pay-failed-full-page.jpg', '002-pay.webm'],
      'R2-base-repro': ['repro-01-open.jpg', 'repro.webm'],
      'build-logs': ['x.jpg'],
    });
    const j = collectJourneys(out);
    expect(j.map((x) => x.name)).toEqual(['001-home', '002-pay', 'R2-base-repro-repro']);
    expect(j[0]!.stage).toBe('L4-candidate-journeys');
    expect(j[0]!.shots).toHaveLength(2);
    expect(j[0]!.video).toContain('001-home.webm');
    expect(j[1]!.failedShot).toContain('failed-full-page');
    expect(j[1]!.shots).toHaveLength(1);
  });

  it('chooses failure pictures first, then each journey\'s last step, then its first, up to the limit', () => {
    const j = [
      { name: 'a', stem: 'a', stage: 's', shots: ['a1', 'a2', 'a3'], video: undefined, failedShot: undefined },
      { name: 'b', stem: 'b', stage: 's', shots: ['b1', 'b2'], failedShot: 'bfail' },
    ];
    expect(chooseShots(j, 8)).toEqual(['bfail', 'a3', 'b2', 'a1', 'b1']);
    expect(chooseShots(j, 2)).toEqual(['bfail', 'a3']);
    expect(chooseShots(j, 0)).toEqual([]);
  });
});

describe('keeping the folder under its size limit', () => {
  const files = [file('index', 'index.md', 100), file('shot', 'screenshots/a.jpg', 1000), file('shot', 'screenshots/b.jpg', 1000), file('gif', 'gifs/short.gif', 3000), file('gif', 'gifs/long.gif', 6000), file('video', 'videos/a.webm', 20000), file('video', 'videos/b.webm', 9000)];

  it('keeps everything when it fits', () => {
    const r = fitToCap(files, 1_000_000);
    expect(r.dropped).toEqual([]);
    expect(r.kept).toHaveLength(7);
  });

  it('drops videos first (largest first), then GIFs (largest first), then screenshots from the end, and never the index', () => {
    const order = (cap: number) => fitToCap(files, cap).dropped.map((f) => f.path);
    expect(order(20_000)).toEqual(['videos/a.webm', 'videos/b.webm']);
    expect(order(8_000)).toEqual(['videos/a.webm', 'videos/b.webm', 'gifs/long.gif']);
    expect(order(2_500)).toEqual(['videos/a.webm', 'videos/b.webm', 'gifs/long.gif', 'gifs/short.gif']);
    expect(order(1_500)).toEqual(['videos/a.webm', 'videos/b.webm', 'gifs/long.gif', 'gifs/short.gif', 'screenshots/b.jpg']);
    const hard = fitToCap(files, 1);
    expect(hard.kept.map((f) => f.path)).toEqual(['index.md']);
  });
});

describe('the index and the folder', () => {
  it('lists each journey with its result, links only what is really in the folder, and says what was left out', async () => {
    const manifest = await manifestFor();
    const out = runFolder({ 'L4-candidate-journeys': ['001-home-01-open.jpg', '001-home.webm', '002-pay-failed-full-page.jpg', '002-pay.webm'] });
    const b = await buildEvidence({ ticket: 'T-1', outDir: out, manifest, maxKb: 1, maxScreenshots: 8, converter: passThrough });
    expect(b.journeys).toBe(2);
    const index = b.files.find((f) => f.kind === 'index')!.data.toString();
    expect(index).toContain('# Evidence for T-1');
    expect(index).toContain('002-pay | failed (picture of the failure kept)');
    expect(index).toContain('Over the 1 KB limit');
    expect(b.files.filter((f) => f.kind === 'video')).toHaveLength(0);
    // A journey whose GIF is in the folder links it; one without says none.
    for (const f of b.files.filter((x) => x.kind === 'gif')) expect(index).toContain(f.path);
  });

  it('writes nothing for a ticket with no journeys', async () => {
    const b = await buildEvidence({ ticket: 'T-1', outDir: runFolder({ 'build-logs': ['x.jpg'] }), manifest: await manifestFor(), maxKb: 4000, maxScreenshots: 8, converter: passThrough });
    expect(b).toEqual({ files: [], notes: [], journeys: 0 });
  });

  it('says so, and keeps the pictures that fit, when the converter cannot run', async () => {
    const broken: Converter = { convert: async () => ({ ok: false, note: 'The evidence image could not be built, so there are no GIFs.' }) };
    const out = runFolder({ 'L4-candidate-journeys': ['001-home-01-open.jpg', '001-home.webm'] });
    const b = await buildEvidence({ ticket: 'T-1', outDir: out, manifest: await manifestFor(), maxKb: 4000, maxScreenshots: 8, converter: broken });
    expect(b.files.some((f) => f.kind === 'gif')).toBe(false);
    expect(b.files.some((f) => f.kind === 'shot')).toBe(true);
    expect(b.files.some((f) => f.kind === 'video')).toBe(true);
    expect(b.notes.join()).toContain('no GIFs');
  });

  it('never puts an email address or a secret into the index', async () => {
    const manifest = await manifestFor();
    const idx = renderIndex({
      ticket: 'T-1',
      manifest: { ...manifest, repro: { ...manifest.repro } },
      journeys: [{ name: 'sign-in-for-ada@example.com', stem: 's', stage: 'L4-candidate-journeys', shots: [] }],
      files: [],
      notes: ['token=abcdefghijklmnop1234'],
    });
    expect(idx).not.toMatch(/ada@example\.com/);
    expect(idx).toContain('[email removed]');
    expect(idx).not.toContain('abcdefghijklmnop1234');
  });
});

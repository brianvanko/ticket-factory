import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context, RepoConfig } from '../config.js';
import type { DesignBundle } from '../design/bundle.js';
import { diffPng, isUniform, type DiffResult } from '../design/imagediff.js';
import { run } from '../util/exec.js';
import { Workbench } from './docker.js';
import type { VisualCase, VisualResult } from './evidence.js';
import { toolchainImage } from './toolchain.js';

const pct = (r: number): string => `${(r * 100).toFixed(1)}%`;

/** Decides pass, flag or fail from the share of differing pixels. */
export function judgeRatio(ratio: number, passBelow: number, failAbove: number): VisualCase['status'] {
  return ratio < passBelow ? 'pass' : ratio > failAbove ? 'fail' : 'flag';
}

/**
 * One case's verdict. The pixel ratio is only a guide, so these fail whatever the ratio is:
 *  - the story threw while rendering (a page error), because a screen that crashes is not the design;
 *  - the render is not the reference's size, because the missing area is not "a few pixels";
 *  - the render is one flat colour while the reference is not, because a blank page can stay under the threshold on a sparse design.
 */
export function judgeRender(d: DiffResult, actual: Buffer, reference: Buffer, pageErrors: string[], passBelow: number, failAbove: number): { status: VisualCase['status']; problem?: string } {
  if (pageErrors.length > 0) return { status: 'fail', problem: `the story threw while rendering: ${pageErrors.slice(0, 2).join(' | ')}` };
  if (d.sizeMismatch) return { status: 'fail', problem: `the render is ${d.sizeMismatch.actual.width}x${d.sizeMismatch.actual.height} but the reference is ${d.sizeMismatch.reference.width}x${d.sizeMismatch.reference.height}` };
  if (isUniform(actual) && !isUniform(reference)) return { status: 'fail', problem: 'the render is blank (one flat colour)' };
  return { status: judgeRatio(d.ratio, passBelow, failAbove) };
}

export function summarise(cases: VisualCase[], passBelow: number, failAbove: number, reason?: string): VisualResult {
  const status = cases.some((c) => c.status === 'fail' || c.status === 'error') ? 'failed' : cases.some((c) => c.status === 'flag') ? 'flagged' : 'passed';
  return { status, cases, passBelow, failAbove, ...(reason ? { reason } : {}) };
}

/**
 * Builds the candidate's Storybook in the repo's own toolchain container, renders each story that the coder named for a
 * reference image, in the journey image with no network, and compares the render with the reference. The coder's mapping
 * is a claim: a wrong story id just produces a bad render or no render, and fails.
 */
export async function runVisual(
  ctx: Context,
  cfg: RepoConfig,
  candDir: string,
  bundle: DesignBundle,
  maps: { image: string; story: string }[],
  outDir: string,
): Promise<VisualResult> {
  const v = cfg.ui?.visual;
  if (!v) return { status: 'did_not_run', cases: [], passBelow: 0, failAbove: 0, reason: 'the repo has no ui.visual build command' };
  const { passBelow, failAbove } = v;
  const done = (cases: VisualCase[], reason?: string): VisualResult => (cases.length === 0 ? { status: 'did_not_run', cases, passBelow, failAbove, reason } : summarise(cases, passBelow, failAbove, reason));
  // A fault in the plane (a timeout, a failed copy, a render step that gave no answer) says nothing about the change, so it is
  // "did not run" and flags the gate. Cases already judged as failures stay failures.
  const fault = (cases: VisualCase[], reason: string): VisualResult =>
    cases.some((c) => c.status === 'fail' || c.status === 'error') ? summarise(cases, passBelow, failAbove, reason) : { status: 'did_not_run', cases, passBelow, failAbove, reason };
  mkdirSync(outDir, { recursive: true });
  const cases: VisualCase[] = [];
  const toShoot: { image: string; name: string; story: string; reference: Buffer }[] = [];
  for (const img of bundle.images) {
    const entry = maps.find((m) => m.image === img.name);
    if (img.type !== 'png') cases.push({ image: img.name, story: entry?.story ?? '', status: 'error', detail: 'the reference must be a PNG to be compared; export it as PNG' });
    else if (!entry) cases.push({ image: img.name, story: '', status: 'error', detail: 'your note names no story for this image; add { "image": "' + img.name + '", "story": "<storybook story id>" } under "design" in out/evidence.json' });
    else toShoot.push({ image: img.name, name: img.name.replace(/\.png$/i, ''), story: entry.story, reference: readFileSync(img.file) });
  }
  if (toShoot.length === 0) return done(cases, cases.length === 0 ? 'there is no reference image to compare' : undefined);

  // The bench copies the checkout into its own container, so nothing it builds touches the plane's copy; the built site is copied out.
  const scratch = mkdtempSync(join(tmpdir(), 'factory-visual-'));
  const site = join(scratch, 'site');
  try {
    const image = await toolchainImage(ctx, cfg.toolchain);
    const bench = new Workbench(image, candDir, ctx.config.agent.memory);
    try {
      const timeoutMs = ctx.config.verification.commandTimeoutMinutes * 60_000;
      const install = await bench.exec(cfg.commands.install, { timeoutMs });
      if (install.code !== 0) return done(cases, 'the install command failed, so Storybook could not be built');
      const build = await bench.exec(v.build, { timeoutMs });
      if (build.timedOut) return fault(cases, 'the Storybook build timed out');
      if (build.code !== 0) return done([...cases, ...toShoot.map((s) => ({ image: s.image, story: s.story, status: 'error' as const, detail: 'Storybook failed to build with your change' }))]);
      if (!(await bench.copyOut(v.outDir, site))) {
        // The plane refused or failed to copy the output out: that is its own limit or fault, not a design problem. A build that wrote no folder is the change's.
        if (bench.copyProblem) return fault(cases, bench.copyProblem);
        return done([...cases, ...toShoot.map((s) => ({ image: s.image, story: s.story, status: 'error' as const, detail: `the build wrote no ${v.outDir} folder` }))]);
      }
    } finally {
      await bench.stop();
    }
    if (!existsSync(join(site, 'iframe.html'))) return done([...cases, ...toShoot.map((s) => ({ image: s.image, story: s.story, status: 'error' as const, detail: `the build wrote no ${v.outDir}/iframe.html` }))]);

    const tmp = mkdtempSync(join(tmpdir(), 'factory-shoot-'));
    const shots = join(tmp, 'shots');
    mkdirSync(shots);
    chmodSync(shots, 0o777);
    writeFileSync(join(tmp, 'spec.json'), JSON.stringify({ shots: toShoot.map((s) => ({ name: s.name, story: s.story, width: bundle.meta.viewport.width, height: bundle.meta.viewport.height, scale: bundle.meta.scale })) }));
    const res = await run(
      'docker',
      ['run', '--rm', '--network', 'none', '--memory', '1g', '--shm-size', '256m', '-v', `${site}:/site:ro`, '-v', `${tmp}:/spec:ro`, '-v', `${shots}:/out`, '-v', `${join(ctx.paths.root, 'verification', 'runner', 'shoot.mjs')}:/runner/shoot.mjs:ro`, ctx.config.verification.journeyImage, 'node', '/runner/shoot.mjs', '/site', '/out', '/spec/spec.json'],
      { timeoutMs: 5 * 60_000 },
    );
    let results: { name: string; ok: boolean; error?: string; pageErrors?: string[] }[] = [];
    try {
      results = (JSON.parse(res.stdout.trim().split('\n').pop() ?? '{}') as { results?: typeof results }).results ?? [];
    } catch {
      return fault(cases, `the render step produced no result (render step exit ${res.code})`);
    }
    const reviewRows: ReviewRow[] = [];
    for (const s of toShoot) {
      const r = results.find((x) => x.name === s.name);
      if (!r?.ok) {
        cases.push({ image: s.image, story: s.story, status: 'error', detail: r?.error ?? 'the story was not rendered' });
        continue;
      }
      const actual = readFileSync(join(shots, `${s.name}.png`));
      const d = diffPng(s.reference, actual);
      const files = { reference: `visual-${s.name}-reference.png`, actual: `visual-${s.name}-actual.png`, diff: `visual-${s.name}-diff.png` };
      writeFileSync(join(outDir, files.reference), s.reference);
      writeFileSync(join(outDir, files.actual), actual);
      writeFileSync(join(outDir, files.diff), d.diffPng);
      const judged = judgeRender(d, actual, s.reference, r.pageErrors ?? [], passBelow, failAbove);
      const status = judged.status;
      const size = judged.problem ? `; ${judged.problem}` : '';
      reviewRows.push({ image: s.image, story: s.story, files, detail: `${pct(d.ratio)} differ`, status });
      cases.push({ image: s.image, story: s.story, status, ratio: d.ratio, detail: `${pct(d.ratio)} of pixels differ (pass under ${pct(passBelow)}, fail over ${pct(failAbove)})${size}`, files });
    }
    if (reviewRows.length > 0) writeFileSync(join(outDir, 'review.html'), reviewPage(outDir, reviewRows));
    return done(cases);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

interface ReviewRow {
  image: string;
  story: string;
  files: { reference: string; actual: string; diff: string };
  detail: string;
  status: VisualCase['status'];
}

const esc = (t: string): string => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** One self-contained page: reference, render and diff side by side for each image, for the person reviewing the PR. */
export function reviewPage(dir: string, rows: ReviewRow[]): string {
  const img = (f: string): string => `<img alt="${esc(f)}" src="data:image/png;base64,${readFileSync(join(dir, f)).toString('base64')}">`;
  const body = rows
    .map((r) => `<section><h2>${esc(r.image)} <small>${esc(r.story)} - ${esc(r.status)} - ${esc(r.detail)}</small></h2><div class="row"><figure>${img(r.files.reference)}<figcaption>Reference</figcaption></figure><figure>${img(r.files.actual)}<figcaption>Rendered</figcaption></figure><figure>${img(r.files.diff)}<figcaption>Difference</figcaption></figure></div></section>`)
    .join('\n');
  return `<!doctype html><meta charset="utf-8"><title>Design review</title><style>body{font:14px system-ui;margin:24px;background:#fafafa;color:#111}.row{display:flex;gap:16px;flex-wrap:wrap}figure{margin:0}img{max-width:420px;border:1px solid #ccc;background:#fff}figcaption{color:#555;margin-top:4px}small{font-weight:400;color:#555}</style><h1>Design review</h1><p>A pixel comparison is a guide, not a verdict. Look at the two images.</p>${body}`;
}

import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { evidenceSection } from '../prset/render.js';
import type { EvidenceManifest } from './evidence.js';

function pictures(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? pictures(join(dir, e.name)) : /\.(jpg|png|webm|zip)$/.test(e.name) ? [join(dir, e.name)] : []));
}

/**
 * Writes the evidence for one verification run next to its logs: the manifest (`evidence.json`) and a readable
 * summary (`evidence.md`) that names the exact commits, the gate, why, and every picture the browser journeys took.
 * Nothing here is new proof; it is the plane's own result, saved in one place.
 */
export function writeEvidenceFiles(outDir: string, manifest: EvidenceManifest): { json: string; md: string; html: string; zip?: string } {
  const shots = pictures(join(outDir, 'logs', 'screenshots')).map((f) => relative(outDir, f)).sort();
  const json = join(outDir, 'evidence.json');
  const md = join(outDir, 'evidence.md');
  writeFileSync(json, JSON.stringify(manifest, null, 2));
  const lines = [
    `# Verification evidence: ${manifest.ticket}`,
    '',
    `Gate: **${manifest.gate}**. Reached ${manifest.reached}, target ${manifest.target}. Reproduction ${manifest.repro.grade}.`,
    '',
    '## Commits this applies to',
    ...manifest.repos.map((r) => `- ${r.name}: base \`${r.baseSha.slice(0, 12)}\`, candidate \`${r.headSha.slice(0, 12)}\``),
    '',
    '## Why',
    ...(manifest.reasons.length ? manifest.reasons.map((r) => `- ${r}`) : ['- no flags']),
    '',
    evidenceSection(manifest),
    '',
    '## Browser pictures, video and traces',
    ...(shots.length ? shots.map((s) => `- ${s}`) : ['- none were taken']),
    '',
    'Open `review.html` in a browser to see them. A trace opens with `npx playwright show-trace <file>`.',
    '',
    `Written ${new Date().toISOString()}.`,
  ];
  writeFileSync(md, lines.join('\n'));
  const html = join(outDir, 'review.html');
  writeFileSync(html, reviewPage(manifest, shots));
  // One file to hand to the reviewer. Only the evidence goes in, never the stack logs.
  const zip = join(outDir, 'review-bundle.zip');
  const visual = existsSync(join(outDir, 'visual')) ? readdirSync(join(outDir, 'visual')).map((f) => `visual/${f}`) : [];
  const files = ['evidence.md', 'evidence.json', 'review.html', ...shots, ...visual];
  const z = spawnSync('zip', ['-q', '-X', zip, ...files], { cwd: outDir });
  return { json, md, html, zip: z.status === 0 ? zip : undefined };
}

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** A single page for the human reviewer: gate, reasons, and each journey's pictures and video. Links are relative. */
function reviewPage(m: EvidenceManifest, files: string[]): string {
  const groups = new Map<string, string[]>();
  for (const f of files) {
    const stem = (f.split('/').pop() ?? f).replace(/(-\d\d-.*|-failed-full-page)?\.(jpg|webm|zip)$/, '').replace(/\.trace$/, '');
    groups.set(stem, [...(groups.get(stem) ?? []), f]);
  }
  const body = [...groups].map(([stem, fs]) => {
    const media = fs.map((f) => (f.endsWith('.jpg') ? `<figure><img loading="lazy" src="${esc(f)}"><figcaption>${esc(f.split('/').pop()!)}</figcaption></figure>` : f.endsWith('.webm') ? `<video controls src="${esc(f)}"></video>` : `<p><a href="${esc(f)}">${esc(f.split('/').pop()!)}</a> (trace: <code>npx playwright show-trace</code>)</p>`)).join('\n');
    return `<section><h2>${esc(stem)}</h2>${media}</section>`;
  }).join('\n');
  return `<!doctype html><meta charset="utf-8"><title>Evidence ${esc(m.ticket)}</title>
<style>body{font:15px system-ui;margin:2rem auto;max-width:960px;padding:0 1rem}figure{display:inline-block;margin:.4rem;vertical-align:top}img{width:300px;border:1px solid #8884}video{max-width:100%}figcaption{font-size:12px;opacity:.7;max-width:300px;overflow-wrap:anywhere}</style>
<h1>Evidence: ${esc(m.ticket)}</h1><p>Gate: <b>${esc(m.gate)}</b>. Reached ${esc(m.reached)}, target ${esc(m.target)}. Reproduction ${esc(m.repro.grade)}.</p>
<ul>${m.reasons.map((r) => `<li>${esc(r)}</li>`).join('') || '<li>no flags</li>'}</ul>${body || '<p>No browser evidence was captured.</p>'}`;
}

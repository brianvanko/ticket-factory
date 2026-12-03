import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { z } from 'zod';

/**
 * A ticket's design material: reference images the owner put in <workspace>/designs/<TICKET>/, the acceptance
 * criteria written in the story, and any Figma links the story names. A Figma link is read on the host with the owner's
 * token (design/figma.ts): the frames it names are exported into this folder as images (figma-<file>-<frame>.png) next to
 * a written summary, figma.md. Agents see the images, that summary and the criteria, never anything else in the folder.
 */
export const DesignMetaSchema = z
  .object({
    /** Viewport the reference was drawn at, so the render is compared at the same size. */
    viewport: z.object({ width: z.number().int().min(200).max(4000), height: z.number().int().min(200).max(6000) }).default({ width: 1280, height: 800 }),
    /** Pixel ratio of the reference: 2 for a Figma export at 2x. The render is taken at the same ratio. */
    scale: z.number().min(1).max(4).default(1),
    /** Notes for the coder, for example "ignore the browser chrome at the top". */
    notes: z.string().max(2000).optional(),
  })
  .strict();
export type DesignMeta = z.infer<typeof DesignMetaSchema>;

export interface DesignImage {
  name: string;
  file: string;
  bytes: number;
  type: 'png' | 'jpeg' | 'webp';
  /** Pixel size, for PNG only. */
  size?: { width: number; height: number };
}

export interface DesignBundle {
  dir: string;
  images: DesignImage[];
  meta: DesignMeta;
  criteria: string[];
  figmaLinks: string[];
}

const MAX_IMAGES = 10;
const MAX_BYTES = 5 * 1024 * 1024;

export function sniff(buf: Buffer): DesignImage['type'] | null {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length > 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function pngSize(buf: Buffer): { width: number; height: number } | undefined {
  return buf.length >= 24 ? { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) } : undefined;
}

export function designDir(workspace: string, ticket: string): string {
  return join(workspace, 'designs', ticket);
}

/** Bullets under an "Acceptance criteria" heading, up to the next heading or the first non-list line after the list. */
export function parseCriteria(description: string): string[] {
  const lines = description.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*(#{1,6}\s*)?\*{0,2}acceptance criteria\*{0,2}\s*:?\s*$/i.test(l.trim()) || /^\s*\*{0,2}acceptance criteria\*{0,2}\s*:/i.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    // Blank lines between bullets are fine; the list ends at a heading or at a line that is not a bullet.
    if (line === '') continue;
    if (/^#{1,6}\s/.test(line)) break;
    const m = /^(?:[-*•]|\d+[.)]|\[[ xX]?\])\s*(?:\[[ xX]?\]\s*)?(.+)$/.exec(line);
    if (m) out.push(m[1]!.trim().slice(0, 400));
    else if (out.length > 0) break;
  }
  return out.slice(0, 40);
}

export function figmaLinks(text: string): string[] {
  const found = text.match(/https?:\/\/(?:www\.)?figma\.com\/(?:file|design|proto|board|make)\/[^\s)>\]"']+/gi) ?? [];
  return [...new Set(found)].slice(0, 10);
}

export function loadBundle(workspace: string, ticket: { id: string; description: string }): DesignBundle | undefined {
  const dir = designDir(workspace, ticket.id);
  const criteria = parseCriteria(ticket.description);
  const links = figmaLinks(ticket.description);
  const images: DesignImage[] = [];
  let meta: DesignMeta = DesignMetaSchema.parse({});
  if (existsSync(dir)) {
    const metaFile = join(dir, 'design.json');
    if (existsSync(metaFile)) meta = DesignMetaSchema.parse(JSON.parse(readFileSync(metaFile, 'utf8')));
    for (const f of readdirSync(dir).sort()) {
      if (!/\.(png|jpe?g|webp)$/i.test(f)) continue;
      const file = join(dir, f);
      const st = statSync(file);
      if (!st.isFile()) continue;
      if (st.size > MAX_BYTES) throw new Error(`${file} is larger than ${MAX_BYTES} bytes`);
      const buf = readFileSync(file);
      const type = sniff(buf);
      if (!type) throw new Error(`${file} is not a PNG, JPEG or WebP image`);
      images.push({ name: f, file, bytes: st.size, type, size: type === 'png' ? pngSize(buf) : undefined });
    }
    if (images.length > MAX_IMAGES) throw new Error(`${dir} has ${images.length} images, more than ${MAX_IMAGES}`);
  }
  if (images.length === 0 && criteria.length === 0 && links.length === 0) return undefined;
  return { dir, images, meta, criteria, figmaLinks: links };
}

/** Adds images (and optionally the viewport) to a ticket's design folder. Each file is checked, not trusted by extension. */
export function addImages(workspace: string, ticket: string, files: string[], viewport?: { width: number; height: number }): DesignImage[] {
  const dir = designDir(workspace, ticket);
  mkdirSync(dir, { recursive: true });
  const added: DesignImage[] = [];
  for (const src of files) {
    const buf = readFileSync(src);
    const type = sniff(buf);
    if (!type) throw new Error(`${src} is not a PNG, JPEG or WebP image`);
    if (buf.length > MAX_BYTES) throw new Error(`${src} is larger than ${MAX_BYTES} bytes`);
    const name = `${basename(src, extname(src)).replace(/[^A-Za-z0-9._-]/g, '-')}.${type === 'jpeg' ? 'jpg' : type}`;
    copyFileSync(src, join(dir, name));
    added.push({ name, file: join(dir, name), bytes: buf.length, type, size: type === 'png' ? pngSize(buf) : undefined });
  }
  if (viewport) writeFileSync(join(dir, 'design.json'), JSON.stringify(DesignMetaSchema.parse({ ...readMeta(dir), viewport }), null, 2));
  return added;
}

/**
 * Stores images that came from somewhere else (a ticket's attachments) in the ticket's design folder. Each is checked by its
 * first bytes, not its name or the type the sender claimed, and the folder never holds more than ten.
 * Returns the names that were new.
 */
export function addImageData(workspace: string, ticket: string, files: { name: string; data: Buffer }[], prefix = 'jira'): { added: string[]; skipped: string[] } {
  const dir = designDir(workspace, ticket);
  mkdirSync(dir, { recursive: true });
  const have = new Set(readdirSync(dir));
  const count = () => [...have].filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).length;
  const added: string[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    const type = sniff(f.data);
    if (!type) { skipped.push(`${f.name}: not a PNG, JPEG or WebP image`); continue; }
    if (f.data.length > MAX_BYTES) { skipped.push(`${f.name}: larger than ${MAX_BYTES} bytes`); continue; }
    const stem = basename(f.name, extname(f.name)).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^\.+/, '') || 'image';
    const name = `${prefix.replace(/[^A-Za-z0-9-]/g, '')}-${stem}.${type === 'jpeg' ? 'jpg' : type}`;
    if (have.has(name)) continue;
    if (count() >= 10) { skipped.push(`${f.name}: the ticket already has 10 reference images`); continue; }
    writeFileSync(join(dir, name), f.data);
    have.add(name);
    added.push(name);
  }
  return { added, skipped };
}

function readMeta(dir: string): Partial<DesignMeta> {
  const f = join(dir, 'design.json');
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Partial<DesignMeta>) : {};
}

/** Copies the reference images into an agent's sandbox at <ws>/design/ and returns the brief text. '' when there is no bundle. */
export function designSection(workspace: string, ticket: { id: string; description: string }, ws: string): string {
  const b = loadBundle(workspace, ticket);
  if (!b) return '';
  const parts: string[] = ['## Design'];
  if (b.images.length > 0) {
    const out = join(ws, 'design');
    mkdirSync(out, { recursive: true });
    for (const i of b.images) copyFileSync(i.file, join(out, i.name));
    parts.push(
      `The owner supplied reference images. They are at /workspace/design/. Look at them before you write anything, and match them: layout, spacing, type, colour and states. The reference was drawn at ${b.meta.viewport.width}x${b.meta.viewport.height}.`,
      b.images.map((i) => `- /workspace/design/${i.name}${i.size ? ` (${i.size.width}x${i.size.height})` : ''}`).join('\n'),
    );
    if (b.meta.notes) parts.push(`Owner's notes: ${b.meta.notes}`);
  } else {
    parts.push('The ticket has no reference image. Build from the written criteria and the existing components; do not invent a visual design.');
  }
  const figmaMd = join(b.dir, 'figma.md');
  const exported = b.images.some((i) => i.name.startsWith('figma-'));
  if (existsSync(figmaMd)) {
    // Written by the factory from the Figma API (design/figma.ts); already reduced to quoted single lines.
    parts.push(
      `${exported ? 'The story links a Figma file; the frames it names are exported as the figma-*.png images above and described below.' : 'The story links a Figma file; this is what could be read from it.'} If the images and this description do not show something the story needs, say so in your notes instead of guessing.\n\n${readFileSync(figmaMd, 'utf8').slice(0, 7000)}`,
    );
  } else if (b.figmaLinks.length > 0) {
    parts.push(`The story links Figma (${b.figmaLinks.join(', ')}). The factory could not read those links, so any images above are the design. If they do not show something the story needs, say so in your notes instead of guessing.`);
  }
  if (b.criteria.length > 0) parts.push(`Acceptance criteria from the story. Each one needs a test or a story that shows it holds:\n${b.criteria.map((c, n) => `${n + 1}. ${c}`).join('\n')}`);
  return parts.join('\n\n');
}

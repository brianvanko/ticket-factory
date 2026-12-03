import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DesignMetaSchema, addImageData, designDir } from './bundle.js';
import { parseFigmaLinks, resolveFigma, type FigmaFetch } from './figma.js';

export interface FigmaStepResult {
  /** Figma links that were accepted and tried. */
  links: number;
  /** Frames exported into the ticket's design folder. */
  images: number;
  /** Plain sentences for the pull request's "Needs your eye": what could not be read. Empty when all went well or there was no link. */
  notes: string[];
}

/** How many times in all a read that exported nothing is tried (one per run of the ticket), so a fixed token or a new answer gets another go. */
export const FIGMA_ATTEMPTS = 3;
export const figmaKey = (ticket: string, rev: number, attempt: number): string => `figma:${ticket}:${rev}:${attempt}`;

type LogReader = { get<T>(key: string): { payload: T } | undefined };

/** A read that found links and exported nothing, or had to ignore them: worth another try on the next run. */
const failed = (r: FigmaStepResult): boolean => r.images === 0 && r.notes.length > 0;

/** The attempt to run now: the first one that has not been recorded, or the next one after a failed one, up to FIGMA_ATTEMPTS. */
export function nextFigmaAttempt(log: LogReader, ticket: string, rev: number): number {
  let a = 0;
  while (a < FIGMA_ATTEMPTS - 1) {
    const prev = log.get<FigmaStepResult>(figmaKey(ticket, rev, a));
    if (prev && failed(prev.payload)) a++;
    else break;
  }
  return a;
}

/** The latest recorded result for the ticket's current round, if any. */
export function latestFigma(log: LogReader, ticket: string, rev: number): FigmaStepResult | undefined {
  for (let a = FIGMA_ATTEMPTS - 1; a >= 0; a--) {
    const r = log.get<FigmaStepResult>(figmaKey(ticket, rev, a));
    if (r) return r.payload;
  }
  return undefined;
}

export interface FigmaStepInput {
  workspace: string;
  ticket: string;
  /** The ticket text, with the owner's answers. */
  text: string;
  /** Addresses the tracker found on the story outside the text (smart links, comments, remote links). Judged here, like the text. */
  trackerLinks?: string[];
  token: string | undefined;
  fetch: FigmaFetch;
}

/**
 * Reads the Figma links of a UI ticket into the ticket's design folder: the frames as `figma-<file>-<frame>.png`, a summary as
 * `figma.md`, the status as `figma.json`, and (when the owner gave none) the size to draw the render at in `design.json`.
 * Never throws and never fails the ticket: whatever could not be read is a note for the pull request.
 */
export async function figmaForTicket(input: FigmaStepInput): Promise<FigmaStepResult> {
  const text = [input.text, ...(input.trackerLinks ?? [])].join('\n');
  const parsed = parseFigmaLinks(text);
  if (parsed.links.length === 0) {
    return { links: 0, images: 0, notes: parsed.ignored.length > 0 ? [`The ticket links Figma, but ${parsed.ignored[0]}; no design reference was used.`] : [] };
  }
  const token = input.token?.trim();
  const scrub = (s: string): string => (token ? s.split(token).join('[token]') : s);
  const resolved = await resolveFigma(parsed.links, { token, fetch: input.fetch });
  const dir = designDir(input.workspace, input.ticket);
  mkdirSync(dir, { recursive: true });

  let images = 0;
  if (resolved.images.length > 0) {
    images = addImageData(input.workspace, input.ticket, resolved.images, 'figma').added.length;
    // Draw the render at the size the frame was drawn at, with the 2x the export used, unless the owner said otherwise.
    const meta = join(dir, 'design.json');
    const f = resolved.firstFrame;
    if (!existsSync(meta) && f && f.width >= 200 && f.width <= 4000 && f.height >= 200 && f.height <= 6000) {
      writeFileSync(meta, JSON.stringify(DesignMetaSchema.parse({ viewport: { width: f.width, height: f.height }, scale: 2 }), null, 2));
    }
  }
  if (resolved.summary) writeFileSync(join(dir, 'figma.md'), `${scrub(resolved.summary)}\n`);
  writeFileSync(join(dir, 'figma.json'), JSON.stringify({ at: new Date().toISOString(), links: parsed.links.length, images, problems: resolved.problems.map(scrub), ignored: parsed.ignored }, null, 2));

  const notes: string[] = [];
  if (images === 0) {
    const why = resolved.problems.length > 0 ? resolved.problems.map(scrub).slice(0, 3).join('; ') : 'no frame could be exported';
    notes.push(`The ticket links a Figma file but it could not be read (${why}); no design reference was used.`);
  } else if (resolved.problems.length > 0) {
    notes.push(`Part of the linked Figma design could not be read (${resolved.problems.map(scrub).slice(0, 3).join('; ')}); the design reference is incomplete.`);
  }
  return { links: parsed.links.length, images, notes };
}

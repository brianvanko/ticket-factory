import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { addImages, designSection, figmaLinks, loadBundle, parseCriteria } from '../src/design/bundle.js';

// A 1x1 PNG, with its header patched to claim 320x200 so the size read can be checked.
function png(w = 320, h = 200): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

const story = (extra = '') => `Add a pricing card.\n\n## Acceptance criteria\n- Shows the plan name and price\n- [ ] The CTA is disabled while loading\n3. Works on mobile\n\n## Notes\n- not a criterion\n${extra}`;

describe('parseCriteria', () => {
  it('reads the list under the heading and stops at the next heading', () => {
    expect(parseCriteria(story())).toEqual(['Shows the plan name and price', 'The CTA is disabled while loading', 'Works on mobile']);
  });
  it('accepts a bold label and a colon', () => {
    expect(parseCriteria('Intro\n\n**Acceptance Criteria:**\n* one\n* two\n\nOther text')).toEqual(['one', 'two']);
  });
  it('returns nothing when there is no such section', () => {
    expect(parseCriteria('Just a description\n- a bullet')).toEqual([]);
  });
});

describe('figmaLinks', () => {
  it('finds and dedupes links, ignores other hosts', () => {
    const t = 'see https://www.figma.com/design/abc/Pricing?node-id=1-2 and https://www.figma.com/design/abc/Pricing?node-id=1-2 and https://example.com/design/x';
    expect(figmaLinks(t)).toEqual(['https://www.figma.com/design/abc/Pricing?node-id=1-2']);
  });
});

describe('design bundle', () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'design-'));
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    return { dir, ws };
  };

  it('is absent when the ticket has no images, criteria or links', () => {
    const { ws } = setup();
    expect(loadBundle(ws, { id: 'UI-1', description: 'Fix a bug' })).toBeUndefined();
    expect(designSection(ws, { id: 'UI-1', description: 'Fix a bug' }, join(ws, 'sandbox'))).toBe('');
  });

  it('adds images by content, not by extension, and reads the viewport', () => {
    const { dir, ws } = setup();
    const good = join(dir, 'card.png');
    writeFileSync(good, png());
    const bad = join(dir, 'evil.png');
    writeFileSync(bad, 'not an image');
    expect(() => addImages(ws, 'UI-1', [bad])).toThrow(/not a PNG/);
    const added = addImages(ws, 'UI-1', [good], { width: 390, height: 844 });
    expect(added[0]).toMatchObject({ name: 'card.png', type: 'png', size: { width: 320, height: 200 } });
    const b = loadBundle(ws, { id: 'UI-1', description: story() });
    expect(b?.meta.viewport).toEqual({ width: 390, height: 844 });
    expect(b?.images).toHaveLength(1);
    expect(b?.criteria).toHaveLength(3);
  });

  it('rejects a stray non-image file that is named like one', () => {
    const { ws } = setup();
    const d = join(ws, 'designs', 'UI-2');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'x.png'), 'hello');
    expect(() => loadBundle(ws, { id: 'UI-2', description: 'd' })).toThrow(/not a PNG/);
  });

  it('writes the brief and copies the images into the sandbox', () => {
    const { dir, ws } = setup();
    const f = join(dir, 'card.png');
    writeFileSync(f, png());
    addImages(ws, 'UI-1', [f]);
    const sandbox = join(dir, 'sandbox');
    const text = designSection(ws, { id: 'UI-1', description: story('\nhttps://www.figma.com/design/abc/Pricing') }, sandbox);
    expect(text).toContain('/workspace/design/card.png (320x200)');
    expect(text).toContain('1. Shows the plan name and price');
    // No Figma read happened for this ticket (no figma.md), so the brief says the link was not read: before Figma links were
    // read the sentence said the factory "cannot open" them, which is no longer true when a token is set.
    expect(text).toContain('could not read those links');
    expect(loadBundle(sandbox, { id: 'x', description: '' })).toBeUndefined();
    expect(existsSync(join(sandbox, 'design', 'card.png'))).toBe(true);
  });

  it('says so when there is a story but no image', () => {
    const { ws } = setup();
    expect(designSection(ws, { id: 'UI-3', description: story() }, join(ws, 'sb'))).toContain('no reference image');
  });
});

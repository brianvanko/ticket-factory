import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makePng } from '../src/design/imagediff.js';
import type { Ticket } from '../src/intake/tracker.js';
import { EventLog } from '../src/log/eventlog.js';
import { isUiTicket, prepareTicketContext } from '../src/ticket-context.js';

const png = makePng(20, 10, [1, 2, 3]);
const KEY = 'AbCdEfGhIjKlMnOp';
const LINK = `https://www.figma.com/design/${KEY}/Shop?node-id=12-34`;

const ticket = (over: Partial<Ticket> = {}): Ticket => ({ id: 'UI-1', title: 'New header', description: 'Build it', kind: 'feature', labels: ['factory', 'ui'], ...over }) as Ticket;

/** The module on its own: a real log in a temp folder, a fake tracker and no Docker, no model, no network. */
function setup(over: { tracker?: Record<string, unknown>; figma?: { token?: string; fetch: never } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-context-'));
  const workspace = join(dir, 'workspace');
  mkdirSync(join(workspace, 'mcp'), { recursive: true });
  const log = new EventLog(join(dir, 'log.db'));
  const calls = { attachments: 0, download: 0, links: 0, held: 0, budget: 0 };
  const tracker = {
    attachments: async () => {
      calls.attachments++;
      return [{ id: '1', filename: 'card.png', mimeType: 'image/png', size: png.length, content: 'x' }];
    },
    download: async () => {
      calls.download++;
      return png;
    },
    designLinks: async () => {
      calls.links++;
      return [];
    },
    ...over.tracker,
  };
  const deps = {
    log,
    tracker: tracker as never,
    limits: { check: () => { calls.budget++; } } as never,
    ctx: { paths: { workspace, state: join(dir, 'state') } } as never,
    ...(over.figma ? { figma: over.figma } : {}),
    mcp: { adapters: [] },
  };
  return { log, deps, calls, stillHeld: () => { calls.held++; } };
}

const keys = (log: EventLog) => log.all('UI-1').map((e) => e.key);

describe('the ticket context module on its own', () => {
  it('knows a UI ticket by the ui label or the ui-feature playbook, and nothing else', () => {
    expect(isUiTicket(['ui'])).toBe(true);
    expect(isUiTicket(['playbook:ui-feature'])).toBe(true);
    expect(isUiTicket(['factory', 'bug'])).toBe(false);
  });

  it('writes design:<ticket> once, checks the lease once, and leaves nothing else for a ticket with no link', async () => {
    const { log, deps, calls, stillHeld } = setup();
    const a = await prepareTicketContext(deps as never, 'UI-1', ticket(), stillHeld);
    const b = await prepareTicketContext(deps as never, 'UI-1', ticket(), stillHeld);
    expect(calls.download).toBe(1);
    expect(calls.held).toBe(2);
    expect(keys(log)).toEqual(['design:UI-1', 'figma:UI-1:0:0']);
    expect(a.rev).toBe(0);
    expect(a.figma).toEqual(b.figma);
    expect(a.channel).toBeUndefined();
    expect(a.briefFor('coder')).toBe('');
  });

  it('a failed attachment download stops the step and records nothing, so the next run tries again', async () => {
    let fail = true;
    const { log, deps, stillHeld } = setup({ tracker: { download: async () => { if (fail) throw new Error('download refused'); return png; } } });
    await expect(prepareTicketContext(deps as never, 'UI-1', ticket(), stillHeld)).rejects.toThrow('download refused');
    expect(keys(log)).toEqual([]);
    fail = false;
    await prepareTicketContext(deps as never, 'UI-1', ticket(), stillHeld);
    expect(keys(log)).toContain('design:UI-1');
  });

  it('takes the revision from the owner answers and keys the Figma read by it', async () => {
    const { log, deps, stillHeld } = setup({ figma: { token: undefined, fetch: (async () => { throw new Error('offline'); }) as never } });
    log.append({ key: 'answer:UI-1:1', type: 'answer', ticket: 'UI-1', payload: { text: 'Use the dark variant.', at: '2026-01-01T00:00:00.000Z' } });
    log.append({ key: 'answer:UI-1:2', type: 'answer', ticket: 'UI-1', payload: { text: 'Keep the logo.', at: '2026-01-02T00:00:00.000Z' } });
    const ctx = await prepareTicketContext(deps as never, 'UI-1', ticket({ description: `Build it ${LINK}` }), stillHeld);
    expect(ctx.rev).toBe(2);
    expect(ctx.ticket.description).toContain('1. Use the dark variant.');
    expect(ctx.ticket.description).toContain('2. Keep the logo.');
    expect(keys(log)).toContain('figma:UI-1:2:0');
    expect(ctx.figma!.notes[0]).toMatch(/Figma/);
  });

  it('does not read Figma or the attachments for a ticket that is not a UI ticket', async () => {
    const { log, deps, calls, stillHeld } = setup();
    const ctx = await prepareTicketContext(deps as never, 'UI-1', ticket({ labels: ['factory'] }), stillHeld);
    expect(keys(log)).toEqual([]);
    expect(calls.attachments).toBe(0);
    expect(ctx.figma).toBeUndefined();
  });
});

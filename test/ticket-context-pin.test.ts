import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { designDir } from '../src/design/bundle.js';
import { makePng } from '../src/design/imagediff.js';
import type { FigmaFetch } from '../src/design/figma.js';
import { sessionLinkTemplate } from '../src/mcp/adapters.js';
import { runTicket } from '../src/orchestrator.js';
import { FakeVerifier, makeWorld, PLAN } from './helpers.js';
import { TOKEN, fakeMcpServer, registryWith, type FakeTool } from './mcp-fakes.js';

/**
 * Characterization tests for the steps that prepare a ticket's context before planning: the design attachments, the owner's answers,
 * the Figma read, the MCP read and the data-request channel. They pin the log keys (which are persisted in real event logs, so a crash
 * resume replays them: renaming one is a bug), their order, and what reaches the agents. They were written against the code before the
 * steps moved out of the orchestrator's drive(), and they must pass unchanged after.
 */
const FIGMA_KEY = 'AbCdEfGhIjKlMnOp';
const FIGMA_LINK = `https://www.figma.com/design/${FIGMA_KEY}/Shop?node-id=12-34`;
const IMG = 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/images/abc';
const png = makePng(20, 10, [1, 2, 3]);

function figmaFetch(urls: string[] = []): FigmaFetch {
  return async (url) => {
    urls.push(url);
    const j = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (url.startsWith(`https://api.figma.com/v1/files/${FIGMA_KEY}/nodes`)) return j({ name: 'Shop', nodes: { '12:34': { document: { id: '12:34', name: 'Header', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width: 1440, height: 900 }, children: [] } } } }) as never;
    if (url.startsWith(`https://api.figma.com/v1/images/${FIGMA_KEY}`)) return j({ err: null, images: { '12:34': IMG } }) as never;
    if (url === IMG) return new Response(new Uint8Array(png), { status: 200 }) as never;
    return new Response('{}', { status: 404 }) as never;
  };
}

/** The keys a run wrote, in order, that belong to the context steps or mark where planning starts. */
const contextKeys = (log: { all(t: string): { key: string }[] }, id: string): string[] =>
  log.all(id).map((e) => e.key).filter((k) => /^(intake|design|figma|mcp-step|answer|base|plan|datareq)/.test(k));

function uiWorld(id: string, description: string, labels: string[]) {
  const world = makeWorld();
  const workspace = join(world.dir, 'workspace');
  mkdirSync(join(workspace, 'mcp'), { recursive: true });
  world.ctx.paths = { ...world.ctx.paths, workspace };
  writeFileSync(join(world.dir, 'tickets', `${id}.json`), JSON.stringify({ id, title: 'New header', description, kind: 'feature', labels }));
  return { world, workspace };
}

/** Records the ticket text the investigator was given. */
function watchPlan(deps: { runner: { plan: (i: never) => Promise<unknown> } }): string[] {
  const seen: string[] = [];
  const orig = deps.runner.plan.bind(deps.runner);
  deps.runner.plan = (async (input: { ticket: { description: string } }) => {
    seen.push(input.ticket.description);
    return orig(input as never);
  }) as never;
  return seen;
}

describe('ticket context steps, pinned', () => {
  it('a plain ticket writes only intake, base and plan', async () => {
    const world = makeWorld();
    const deps = world.deps({});
    await runTicket(deps, 'BUG-1');
    expect(contextKeys(deps.log, 'BUG-1')).toMatchInlineSnapshot(`
      [
        "intake:BUG-1",
        "base:BUG-1",
        "plan:BUG-1",
      ]
    `);
    expect(deps.runner.calls.filter((c) => c.role === 'investigator').map((c) => c.dataBrief)).toMatchInlineSnapshot(`
      [
        undefined,
      ]
    `);
  });

  it('a UI ticket with a Figma link writes the figma key after intake, keeps the notes out when it worked', async () => {
    const { world, workspace } = uiWorld('UI-1', `Build the new header: ${FIGMA_LINK}`, ['factory', 'ui']);
    const verifier = new FakeVerifier();
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, verifier), figma: { token: 'figd_TEST_TOKEN_123', fetch: figmaFetch() } };
    await runTicket(deps, 'UI-1');
    expect(contextKeys(deps.log, 'UI-1')).toMatchInlineSnapshot(`
      [
        "intake:UI-1",
        "figma:UI-1:0:0",
        "base:UI-1",
        "plan:UI-1",
      ]
    `);
    expect(readdirSync(designDir(workspace, 'UI-1')).sort()).toMatchInlineSnapshot(`
      [
        "design.json",
        "figma-AbCdEfGhIjKlMnOp-12-34.png",
        "figma.json",
        "figma.md",
      ]
    `);
    expect(verifier.calls[0]!.designNotes).toMatchInlineSnapshot(`undefined`);
  });

  it('a failed Figma read is recorded per attempt and retried on the next run, with the note kept', async () => {
    const { world } = uiWorld('UI-1', `Build the new header: ${FIGMA_LINK}`, ['factory', 'ui']);
    const verifier = new FakeVerifier();
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, verifier), figma: { token: undefined as string | undefined, fetch: figmaFetch() } };
    await runTicket(deps, 'UI-1');
    const first = contextKeys(deps.log, 'UI-1');
    await runTicket(deps, 'UI-1');
    const second = contextKeys(deps.log, 'UI-1');
    expect({ first, second }).toMatchInlineSnapshot(`
      {
        "first": [
          "intake:UI-1",
          "figma:UI-1:0:0",
          "base:UI-1",
          "plan:UI-1",
        ],
        "second": [
          "intake:UI-1",
          "figma:UI-1:0:0",
          "base:UI-1",
          "plan:UI-1",
          "figma:UI-1:0:1",
        ],
      }
    `);
    expect(verifier.calls[0]!.designNotes).toMatchInlineSnapshot(`
      [
        "The ticket links a Figma file but it could not be read (FIGMA_TOKEN is not set (store it with \`factory secrets set FIGMA_TOKEN\`)); no design reference was used.",
      ]
    `);
  });

  it('a ticket that is not a UI ticket never reads Figma, whatever it links', async () => {
    const { world } = uiWorld('UI-1', `Build the new header: ${FIGMA_LINK}`, ['factory']);
    const urls: string[] = [];
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, new FakeVerifier()), figma: { token: 'figd_TEST_TOKEN_123', fetch: figmaFetch(urls) } };
    await runTicket(deps, 'UI-1');
    expect(urls).toEqual([]);
    expect(contextKeys(deps.log, 'UI-1')).toMatchInlineSnapshot(`
      [
        "intake:UI-1",
        "base:UI-1",
        "plan:UI-1",
      ]
    `);
  });

  it('the playbook:ui-feature label counts as a UI ticket for Figma', async () => {
    const { world } = uiWorld('UI-1', `Build the new header: ${FIGMA_LINK}`, ['factory', 'playbook:ui-feature']);
    const urls: string[] = [];
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, new FakeVerifier()), figma: { token: 'figd_TEST_TOKEN_123', fetch: figmaFetch(urls) } };
    await runTicket(deps, 'UI-1');
    expect(urls.length).toBeGreaterThan(0);
    expect(contextKeys(deps.log, 'UI-1')).toMatchInlineSnapshot(`
      [
        "intake:UI-1",
        "figma:UI-1:0:0",
        "base:UI-1",
        "plan:UI-1",
      ]
    `);
  });

  it('design attachments on a UI ticket are fetched once, under design:<ticket>, before the answers are read', async () => {
    const { world, workspace } = uiWorld('UI-1', 'Build the new header', ['factory', 'ui']);
    const downloads: string[] = [];
    const deps = world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, new FakeVerifier());
    Object.assign(deps.tracker as object, {
      attachments: async () => [{ id: '1', filename: 'card.png', mimeType: 'image/png', size: png.length, content: 'x' }],
      download: async (a: { id: string }) => { downloads.push(a.id); return png; },
    });
    await runTicket(deps, 'UI-1');
    await runTicket(deps, 'UI-1');
    expect(downloads).toEqual(['1']);
    expect(contextKeys(deps.log, 'UI-1')).toMatchInlineSnapshot(`
      [
        "intake:UI-1",
        "design:UI-1",
        "figma:UI-1:0:0",
        "base:UI-1",
        "plan:UI-1",
      ]
    `);
    expect(readdirSync(designDir(workspace, 'UI-1')).sort()).toMatchInlineSnapshot(`
      [
        "jira-card.png",
      ]
    `);
  });

  it('an MCP adapter writes mcp-step:<ticket>:<rev> once; with no adapter nothing is written', async () => {
    const mk = (adapters: ReturnType<typeof sessionLinkTemplate>[] | undefined) => {
      const world = makeWorld();
      const workspace = join(world.dir, 'workspace');
      mkdirSync(join(workspace, 'mcp'), { recursive: true });
      world.ctx.paths = { ...world.ctx.paths, workspace };
      writeFileSync(join(world.dir, 'tickets', 'MCP-1.json'), JSON.stringify({ id: 'MCP-1', title: 'Checkout fails', description: 'See https://app.example.invalid/org/project/s/abc123XYZ', kind: 'bug', labels: ['factory', 'session-link'] }));
      const registry = registryWith({});
      writeFileSync(join(workspace, 'mcp', 'servers.yaml'), JSON.stringify({ servers: registry.servers }));
      const tool: FakeTool = { name: 'read_record', annotations: { readOnlyHint: true }, result: () => 'the error was a timeout' };
      const server = fakeMcpServer({ tools: [tool], token: TOKEN });
      const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'MCP-1' } as never }, new FakeVerifier()), mcp: { adapters, fetch: server.fetch, secret: (n: string) => (n === 'LOGROCKET_TOKEN' ? TOKEN : undefined) } };
      return { deps, server };
    };
    const off = mk(undefined);
    await runTicket(off.deps, 'MCP-1');
    const on = mk([sessionLinkTemplate('fake')]);
    await runTicket(on.deps, 'MCP-1');
    await runTicket(on.deps, 'MCP-1');
    expect({ off: contextKeys(off.deps.log, 'MCP-1'), on: contextKeys(on.deps.log, 'MCP-1'), calls: on.server.called }).toMatchInlineSnapshot(`
      {
        "calls": [
          "read_record",
        ],
        "off": [
          "intake:MCP-1",
          "base:MCP-1",
          "plan:MCP-1",
        ],
        "on": [
          "intake:MCP-1",
          "mcp-step:MCP-1:0",
          "base:MCP-1",
          "plan:MCP-1",
        ],
      }
    `);
  });

  it('an owner answer starts revision 1: keys carry the revision and the investigator sees the answer', async () => {
    const { world } = uiWorld('UI-1', `Build the new header: ${FIGMA_LINK}`, ['factory', 'ui']);
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'UI-1', kind: 'feature' } as never }, new FakeVerifier()), figma: { token: 'figd_TEST_TOKEN_123', fetch: figmaFetch() }, mcp: { adapters: [sessionLinkTemplate('fake')] } };
    deps.log.append({ key: 'answer:UI-1:1', type: 'answer', ticket: 'UI-1', payload: { text: 'Use the dark variant.', at: '2026-01-01T00:00:00.000Z' } });
    const seen = watchPlan(deps as never);
    await runTicket(deps, 'UI-1');
    expect(contextKeys(deps.log, 'UI-1')).toMatchInlineSnapshot(`
      [
        "answer:UI-1:1",
        "intake:UI-1",
        "figma:UI-1:1:0",
        "mcp-step:UI-1:1",
        "base:UI-1:a1",
        "plan:UI-1:a1",
      ]
    `);
    expect(seen.map((d) => d.slice(d.indexOf('## Answers')))).toMatchInlineSnapshot(`
      [
        "## Answers from the owner (to the questions the factory asked)

      1. Use the dark variant.",
      ]
    `);
  });

  it('an approved data source puts a brief in the investigator and coder calls and writes its decisions under datareq keys', async () => {
    const world = makeWorld();
    const workspace = join(world.dir, 'workspace');
    mkdirSync(join(workspace, 'mcp'), { recursive: true });
    world.ctx.paths = { ...world.ctx.paths, workspace };
    const ref = 'abc123XYZ';
    writeFileSync(join(world.dir, 'tickets', 'MCP-1.json'), JSON.stringify({ id: 'MCP-1', title: 'Checkout fails', description: `See https://app.example.invalid/org/project/s/${ref}`, kind: 'bug', labels: ['factory', 'session-link'] }));
    const registry = registryWith({ agentMayRequest: true, approval: 'auto', requestTool: { tool: 'read_record', argName: 'id' }, refPattern: '[A-Za-z0-9]{6,20}', refHint: 'a session id such as abc123XYZ' });
    writeFileSync(join(workspace, 'mcp', 'servers.yaml'), JSON.stringify({ servers: registry.servers }));
    const tool: FakeTool = { name: 'read_record', annotations: { readOnlyHint: true }, result: () => 'the error was a timeout' };
    const server = fakeMcpServer({ tools: [tool], token: TOKEN });
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'MCP-1', dataRequests: [{ source: 'fake', ref, why: 'to see the error' }] } as never }, new FakeVerifier()), mcp: { fetch: server.fetch, secret: (n: string) => (n === 'LOGROCKET_TOKEN' ? TOKEN : undefined) } };
    await runTicket(deps, 'MCP-1');
    const inv = deps.runner.calls.filter((c) => c.role === 'investigator');
    const coder = deps.runner.calls.filter((c) => c.role === 'coder');
    expect({
      keys: contextKeys(deps.log, 'MCP-1'),
      investigatorBriefs: inv.map((c) => (c.dataBrief ?? '').split('\n')[0]),
      investigatorAnswers: inv.map((c) => (c.dataAnswer ?? '').split('\n')[0]),
      coderBriefs: coder.map((c) => (c.dataBrief ?? '').split('\n')[0]),
      fetched: server.called,
    }).toMatchInlineSnapshot(`
      {
        "coderBriefs": [
          "## Outside data you may ask for",
          "## Outside data you may ask for",
        ],
        "fetched": [
          "read_record",
        ],
        "investigatorAnswers": [
          "",
          "## Data you asked for",
        ],
        "investigatorBriefs": [
          "## Outside data you may ask for",
          "## Outside data you may ask for",
        ],
        "keys": [
          "intake:MCP-1",
          "base:MCP-1",
          "datareq:MCP-1:r0:investigator:-:eb74bdc50639d5e7:allowed",
          "datareq:MCP-1:r0:investigator:-:eb74bdc50639d5e7:fetched",
          "datareq-round:MCP-1:r0:investigator:-",
          "plan:MCP-1",
        ],
      }
    `);
  });
});

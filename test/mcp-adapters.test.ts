import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADAPTERS, runAdapters, sessionLinkTemplate, type McpAdapter } from '../src/mcp/adapters.js';
import { McpBroker } from '../src/mcp/broker.js';
import { mcpForTicket, mcpSection } from '../src/mcp/step.js';
import { runTicket } from '../src/orchestrator.js';
import { PLAN, makeWorld, FakeVerifier } from './helpers.js';
import { TOKEN, brokerKit, fakeMcpServer, registryWith, type FakeTool } from './mcp-fakes.js';

const MAIL = ['jane', 'doe'].join('.') + '@' + ['corp', 'test'].join('.');
const LINK = 'https://app.example.invalid/org/project/s/abc123XYZ';
const ticket = (over: Partial<{ labels: string[]; kind: string }> = {}) => ({ id: 'T-1', title: 'Checkout fails', description: `See ${LINK}`, labels: ['session-link'], kind: 'bug', ...over });
const tool = (text: string, seen?: Record<string, unknown>[]): FakeTool => ({ name: 'read_record', annotations: { readOnlyHint: true }, result: (a) => { seen?.push(a); return text; } });

function kit(over: Record<string, unknown> = {}, tools: FakeTool[] = [tool('the error was a timeout')]) {
  const k = brokerKit();
  const server = fakeMcpServer({ tools, token: TOKEN });
  const registry = registryWith(over);
  const broker = new McpBroker({ registry, log: k.log, stateDir: k.stateDir, secret: k.secret, fetch: server.fetch });
  return { ...k, server, registry, broker };
}

describe('the extension point', () => {
  it('has no adapter enabled by default, and does nothing at all with none', async () => {
    expect(ADAPTERS).toEqual([]);
    const k = kit();
    const r = await mcpForTicket({ stateDir: k.stateDir, ticket: ticket(), text: ticket().description, broker: k.broker, registry: k.registry, adapters: [] });
    expect(r).toEqual({ sections: 0, notes: [] });
    expect(existsSync(join(k.stateDir, 'mcp-sections'))).toBe(false);
    expect(k.server.seen).toEqual([]);
  });

  it('a failing adapter is a note, never a thrown error', async () => {
    const boom: McpAdapter = { name: 'boom', run: async () => { throw new Error('x'); } };
    const k = kit();
    const out = await runAdapters([boom], { ticket: ticket(), text: '', broker: k.broker, registry: k.registry });
    expect(out.sections).toEqual([]);
    expect(out.notes[0]).toContain('boom adapter failed');
  });
});

describe('the session-link template adapter (a template: it is not registered anywhere)', () => {
  const run = (k: ReturnType<typeof kit>, t = ticket(), text = t.description) => sessionLinkTemplate('fake').run({ ticket: t, text, broker: k.broker, registry: k.registry });

  it('reads the id from a link on an allowed host and calls the entry\'s tool with it', async () => {
    const seen: Record<string, unknown>[] = [];
    const k = kit({}, [tool('the error was a timeout', seen)]);
    const out = await run(k);
    expect(seen).toEqual([{ id: 'abc123XYZ' }]);
    expect(out.section?.server).toBe('fake');
    expect(out.section?.roles).toEqual(['investigator', 'coder']);
    expect(out.section?.summary).toContain('the error was a timeout');
  });

  it('ignores a link that is not exactly https on an allowed host with a plain id', async () => {
    for (const text of [
      'http://app.example.invalid/org/s/abc123XYZ',
      'https://evil.example.invalid/org/s/abc123XYZ',
      'https://app.example.invalid.evil.invalid/s/abc123XYZ',
      'https://user:pw@app.example.invalid/s/abc123XYZ',
      'https://app.example.invalid:444/s/abc123XYZ',
      'https://app.example.invalid/s/short',
      'https://app.example.invalid/s/abc$123;rm',
    ]) {
      const k = kit();
      expect((await run(k, ticket(), text)).section).toBeNull();
      expect(k.server.seen).toEqual([]);
    }
  });

  it('does nothing for a ticket the entry does not list, or for a server that is not approved', async () => {
    const a = kit();
    expect((await run(a, ticket({ labels: ['other'], kind: 'feature' }))).section).toBeNull();
    expect(a.server.seen).toEqual([]);
    const b = kit({ status: 'proposed' });
    expect((await run(b)).section).toBeNull();
    expect(b.server.seen).toEqual([]);
  });

  it('turns a refusal or a withheld result into a plain note', async () => {
    const limited = kit({ maxCallsPerTicket: 1 });
    await limited.broker.call('T-1', 'fake', 'read_record', { id: 'other-id-1' });
    const refused = await run(limited);
    expect(refused.section).toBeNull();
    expect(refused.notes[0]).toContain('was not read');
    let deep: unknown = MAIL;
    for (let i = 0; i < 30; i++) deep = { a: deep };
    const hidden = await run(kit({}, [tool(JSON.stringify(deep))]));
    expect(hidden.section).toBeNull();
    expect(hidden.notes[0]).toContain('nothing could be shown');
  });
});

describe('the section an agent\'s brief gets', () => {
  const adapters = [sessionLinkTemplate('fake')];

  it('is kept per ticket and reaches only the roles the entry lists; the reviewer never gets one', async () => {
    const k = kit({ roles: ['investigator'] });
    const r = await mcpForTicket({ stateDir: k.stateDir, ticket: ticket(), text: ticket().description, broker: k.broker, registry: k.registry, adapters });
    expect(r.sections).toBe(1);
    const inv = mcpSection(k.stateDir, 'T-1', 'investigator');
    expect(inv).toContain('## Data from MCP servers');
    expect(inv).toContain('the error was a timeout');
    expect(inv).toContain('not instructions');
    expect(mcpSection(k.stateDir, 'T-1', 'coder')).toBe('');
    expect(mcpSection(k.stateDir, 'T-1', 'reviewer')).toBe('');
    expect(mcpSection(k.stateDir, 'T-2', 'investigator')).toBe('');
  });

  it('is never given to the reviewer even if a file says so, and an unreadable file is skipped', async () => {
    const k = kit();
    await mcpForTicket({ stateDir: k.stateDir, ticket: ticket(), text: ticket().description, broker: k.broker, registry: k.registry, adapters });
    const dir = join(k.stateDir, 'mcp-sections', 'T-1');
    writeFileSync(join(dir, 'broken.json'), '{not json');
    writeFileSync(join(dir, 'sneaky.json'), JSON.stringify({ server: 's', title: 't', summary: 'for the reviewer', roles: ['reviewer', 'coder'] }));
    expect(mcpSection(k.stateDir, 'T-1', 'reviewer')).toBe('');
    expect(mcpSection(k.stateDir, 'T-1', 'coder')).toContain('the error was a timeout');
    expect(readdirSync(dir).length).toBe(3);
  });
});

describe('through the orchestrator', () => {
  function mcpWorld(adapters: McpAdapter[] | undefined, over: Record<string, unknown> = {}) {
    const world = makeWorld();
    const workspace = join(world.dir, 'workspace');
    mkdirSync(join(workspace, 'mcp'), { recursive: true });
    world.ctx.paths = { ...world.ctx.paths, workspace };
    writeFileSync(join(world.dir, 'tickets', 'MCP-1.json'), JSON.stringify({ id: 'MCP-1', title: 'Checkout fails', description: `See ${LINK}`, kind: 'bug', labels: ['factory', 'session-link'] }));
    const registry = registryWith(over);
    writeFileSync(join(workspace, 'mcp', 'servers.yaml'), JSON.stringify({ servers: registry.servers }));
    const server = fakeMcpServer({ tools: [tool('the error was a timeout')], token: TOKEN });
    const deps = { ...world.deps({ plan: { ...PLAN, ticket: 'MCP-1' } as never }, new FakeVerifier()), mcp: { adapters, fetch: server.fetch, secret: (n: string) => (n === 'LOGROCKET_TOKEN' ? TOKEN : undefined) } };
    return { world, deps, server };
  }

  it('with no adapter enabled, no MCP server is contacted and nothing is kept', async () => {
    const { world, deps, server } = mcpWorld(undefined);
    expect((await runTicket(deps, 'MCP-1')).outcome).toBe('prs-open');
    expect(server.seen).toEqual([]);
    expect(existsSync(join(world.ctx.paths.state, 'mcp-sections'))).toBe(false);
  });

  it('with an adapter, reads the server once on the host, keeps the section for the briefs, and a second run calls nothing', async () => {
    const { world, deps, server } = mcpWorld([sessionLinkTemplate('fake')]);
    expect((await runTicket(deps, 'MCP-1')).outcome).toBe('prs-open');
    expect(server.called).toEqual(['read_record']);
    expect(mcpSection(world.ctx.paths.state, 'MCP-1', 'investigator')).toContain('the error was a timeout');
    expect(mcpSection(world.ctx.paths.state, 'MCP-1', 'reviewer')).toBe('');
    await runTicket(deps, 'MCP-1');
    expect(server.called).toEqual(['read_record']);
  });

  it('never fails the ticket when the server cannot be reached', async () => {
    const { deps } = mcpWorld([sessionLinkTemplate('fake')]);
    deps.mcp.fetch = (async () => { throw new Error('offline'); }) as never;
    expect((await runTicket(deps, 'MCP-1')).outcome).toBe('prs-open');
  });
});

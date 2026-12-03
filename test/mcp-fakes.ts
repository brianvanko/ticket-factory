import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog } from '../src/log/eventlog.js';
import { parseRegistry, type Registry } from '../src/mcp/registry.js';
import type { McpFetch } from '../src/mcp/transport.js';

/** A fake MCP server over the http transport: no network, no real server. It records what it was asked. */
export interface FakeTool {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  /** What the tool returns for the arguments it was given: text, or a whole result object. */
  result: (args: Record<string, unknown>) => string | { content?: unknown[]; structuredContent?: unknown; isError?: boolean };
}

export interface FakeServer {
  fetch: McpFetch;
  /** Names of tools actually called (tools/call). */
  called: string[];
  /** Every request's method, header names and url, never the body. */
  seen: { method: string; url: string; headers: Record<string, string> }[];
}

export function fakeMcpServer(opts: { tools: FakeTool[]; token?: string; sse?: boolean; status?: number; bigBody?: number }): FakeServer {
  const called: string[] = [];
  const seen: FakeServer['seen'] = [];
  const fetch: McpFetch = async (url, init) => {
    const body = JSON.parse(init.body ?? '{}') as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    seen.push({ method: body.method, url, headers: init.headers });
    const reply = (status: number, payload?: unknown, extra: Record<string, string> = {}) => {
      const text = payload === undefined ? '' : opts.sse ? `event: message\ndata: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload);
      const type = opts.sse ? 'text/event-stream' : 'application/json';
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? type : (extra[n.toLowerCase()] ?? null)) },
        text: async () => (opts.bigBody ? 'x'.repeat(opts.bigBody) : text),
      });
    };
    if (opts.status) return reply(opts.status);
    if (opts.token && init.headers.Authorization !== `Bearer ${opts.token}`) return reply(401);
    switch (body.method) {
      case 'initialize':
        return reply(200, { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '0' } } }, { 'mcp-session-id': 'sess-1' });
      case 'notifications/initialized':
        return reply(202);
      case 'tools/list':
        return reply(200, { jsonrpc: '2.0', id: body.id, result: { tools: opts.tools.map((t) => ({ name: t.name, description: 'd', inputSchema: { type: 'object' }, ...(t.annotations ? { annotations: t.annotations } : {}) })) } });
      case 'tools/call': {
        const tool = opts.tools.find((t) => t.name === body.params?.name);
        if (!tool) return reply(200, { jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'unknown tool' } });
        called.push(tool.name);
        const r = tool.result(body.params?.arguments ?? {});
        return reply(200, { jsonrpc: '2.0', id: body.id, result: typeof r === 'string' ? { content: [{ type: 'text', text: r }] } : r });
      }
      default:
        return reply(200, { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } });
    }
  };
  return { fetch, called, seen };
}

export const TOKEN = 'tok_9f8e7d6c5b4a39281706';

/** A registry with one approved http server, overridable per test. */
export function registryWith(over: Record<string, unknown> = {}, tools: string[] = ['read_record']): Registry {
  const entry = {
    name: 'fake',
    purpose: 'A fake server for tests.',
    status: 'approved',
    transport: 'http',
    url: 'https://mcp.example.invalid/mcp',
    allowedHosts: ['mcp.example.invalid'],
    tokenSecret: 'LOGROCKET_TOKEN',
    tools: tools.map((name) => ({ name, readOnly: true })),
    usedFor: { labels: ['session-link'], hosts: ['app.example.invalid'], tool: tools[0] },
    roles: ['investigator', 'coder'],
    ...over,
  };
  const r = parseRegistry(JSON.stringify({ servers: [entry] }));
  if (r.problems.length > 0) throw new Error(`test registry invalid: ${r.problems.join('; ')}`);
  return r;
}

export function brokerKit() {
  const stateDir = mkdtempSync(join(tmpdir(), 'mcp-state-'));
  const log = new EventLog(':memory:');
  return { stateDir, log, secret: (n: string) => (n === 'LOGROCKET_TOKEN' ? TOKEN : undefined) };
}

import { spawn } from 'node:child_process';

/**
 * The smallest MCP client the broker needs: JSON-RPC 2.0 over Streamable HTTP or over a child process's standard input and output.
 * Only `initialize`, `notifications/initialized`, `tools/list` and `tools/call` are ever sent. No vendor knowledge lives here.
 *
 * Errors raised here never contain a header, a token or a response body; the message is the factory's own plain sentence.
 */

export const PROTOCOL_VERSION = '2025-06-18';

export class McpError extends Error {}

export interface McpTransport {
  request(method: string, params?: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
}

/** A fetch like the platform's, narrowed to what is used here, so tests can pass a fake MCP server. */
export type McpFetch = (
  url: string,
  init: { method: 'POST' | 'DELETE'; headers: Record<string, string>; body?: string; redirect: 'manual'; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

/** The real fetch, reading at most `capBytes` of the body and refusing a bigger one. */
export function realMcpFetch(capBytes: number): McpFetch {
  return async (url, init) => {
    const res = await fetch(url, init);
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > capBytes) {
          await reader.cancel().catch(() => undefined);
          throw new McpError('the server answered with more than the allowed size');
        }
        chunks.push(value);
      }
    }
    const body = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    return { ok: res.ok, status: res.status, headers: res.headers, text: async () => body };
  };
}

export interface HttpOptions {
  url: string;
  allowedHosts: string[];
  /** Extra headers, such as the token. Never logged, never put in an error. */
  headers: Record<string, string>;
  fetch: McpFetch;
  timeoutMs: number;
  maxBytes: number;
}

type RpcResponse = { jsonrpc?: string; id?: number | string | null; result?: unknown; error?: { code?: number; message?: string } };

/** The text of a JSON-RPC error from a server, cut to one short plain line (it is outside data, not the factory's own words). */
const rpcMessage = (e: { code?: number; message?: string }): string =>
  `the server returned error ${typeof e.code === 'number' ? e.code : 'unknown'}: ${String(e.message ?? '').replace(/[^\x20-\x7e]+/g, ' ').slice(0, 120)}`;

function parseBody(text: string, contentType: string, id: number): RpcResponse | undefined {
  if (contentType.includes('text/event-stream')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      try {
        const msg = JSON.parse(data) as RpcResponse;
        if (msg.id === id) return msg;
      } catch {
        /* not a message */
      }
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as RpcResponse | RpcResponse[];
    if (Array.isArray(parsed)) return parsed.find((m) => m.id === id);
    return parsed;
  } catch {
    return undefined;
  }
}

export class HttpTransport implements McpTransport {
  private id = 0;
  private session: string | undefined;
  private initialised = false;
  constructor(private readonly o: HttpOptions) {}

  private async post(body: unknown, wantId?: number): Promise<RpcResponse | undefined> {
    const u = new URL(this.o.url);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !this.o.allowedHosts.includes(u.hostname.toLowerCase())) {
      throw new McpError('the server address is not one the registry allows');
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.o.timeoutMs);
    try {
      const headers: Record<string, string> = {
        ...this.o.headers,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      if (this.initialised) headers['MCP-Protocol-Version'] = PROTOCOL_VERSION;
      if (this.session) headers['Mcp-Session-Id'] = this.session;
      let res;
      try {
        res = await this.o.fetch(this.o.url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: ctl.signal });
      } catch (e) {
        if (e instanceof McpError) throw e;
        throw new McpError(ctl.signal.aborted ? 'the server did not answer in time' : 'the server could not be reached');
      }
      if (res.status >= 300 && res.status < 400) throw new McpError('the server tried to redirect, which is refused');
      if (res.status === 401 || res.status === 403) throw new McpError(`the server refused the token (status ${res.status})`);
      if (!res.ok) throw new McpError(`the server answered with status ${res.status}`);
      const sid = res.headers.get('mcp-session-id');
      if (sid && /^[\x21-\x7e]{1,200}$/.test(sid)) this.session = sid;
      if (wantId === undefined) return undefined;
      const text = await res.text();
      if (text.length > this.o.maxBytes) throw new McpError('the server answered with more than the allowed size');
      const msg = parseBody(text, res.headers.get('content-type') ?? '', wantId);
      if (!msg) throw new McpError('the server sent no answer to the request');
      return msg;
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const id = ++this.id;
    const msg = await this.post({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }, id);
    if (msg?.error) throw new McpError(rpcMessage(msg.error));
    if (method === 'initialize') this.initialised = true;
    return msg?.result;
  }

  async notify(method: string, params?: unknown): Promise<void> {
    await this.post({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  async close(): Promise<void> {
    /* A session left open on the server times out there; nothing is sent that could be refused. */
  }
}

export interface McpChild {
  stdin: { write(chunk: string): unknown; end(): unknown };
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown };
  on(event: 'exit' | 'error', cb: (...args: unknown[]) => void): unknown;
  kill(): unknown;
}
export type McpSpawn = (command: string, args: string[], opts: { env: Record<string, string> }) => McpChild;

/** The real spawn: no shell, standard error discarded (it could hold anything), a bare environment. */
export const realMcpSpawn: McpSpawn = (command, args, opts) =>
  spawn(command, args, { env: opts.env, stdio: ['pipe', 'pipe', 'ignore'], shell: false, windowsHide: true }) as unknown as McpChild;

export interface StdioOptions {
  command: string;
  args: string[];
  env: Record<string, string>;
  spawn: McpSpawn;
  timeoutMs: number;
  maxBytes: number;
}

export class StdioTransport implements McpTransport {
  private child: McpChild | undefined;
  private id = 0;
  private buf = '';
  private bytes = 0;
  private dead: string | undefined;
  private readonly waiting = new Map<number, { ok(v: RpcResponse): void; fail(e: McpError): void }>();
  constructor(private readonly o: StdioOptions) {}

  private start(): McpChild {
    if (this.child) return this.child;
    const child = this.o.spawn(this.o.command, this.o.args, { env: this.o.env });
    this.child = child;
    child.stdout.on('data', (chunk) => {
      this.bytes += chunk.length;
      if (this.bytes > this.o.maxBytes * 8) return this.die('the server wrote more than the allowed size');
      this.buf += chunk.toString();
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === 'number') this.waiting.get(msg.id)?.ok(msg);
        } catch {
          /* a log line, not a message */
        }
      }
    });
    child.on('exit', () => this.die('the server program ended before it answered'));
    child.on('error', () => this.die('the server program could not be started'));
    return child;
  }

  private die(why: string): void {
    this.dead ??= why;
    for (const w of this.waiting.values()) w.fail(new McpError(why));
    this.waiting.clear();
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const child = this.start();
    if (this.dead) throw new McpError(this.dead);
    const id = ++this.id;
    const answer = new Promise<RpcResponse>((ok, fail) => {
      this.waiting.set(id, { ok, fail });
    });
    const timer = setTimeout(() => this.waiting.get(id)?.fail(new McpError('the server did not answer in time')), this.o.timeoutMs);
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`);
      const msg = await answer;
      if (msg.error) throw new McpError(rpcMessage(msg.error));
      return msg.result;
    } finally {
      clearTimeout(timer);
      this.waiting.delete(id);
    }
  }

  async notify(method: string, params?: unknown): Promise<void> {
    const child = this.start();
    if (this.dead) throw new McpError(this.dead);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n`);
  }

  async close(): Promise<void> {
    try {
      this.child?.stdin.end();
      this.child?.kill();
    } catch {
      /* already gone */
    }
  }
}

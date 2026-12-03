import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * A long streamed answer must be charged for all of its output. The proxy used to keep only the first 4 MB of a response, so the
 * closing message_delta that carries the output token count was never read and the spend caps undercounted.
 */
describe('the model proxy meters a long stream to its end', () => {
  let procs: ChildProcess[] = [];
  let servers: Server[] = [];
  afterEach(() => {
    procs.forEach((p) => p.kill());
    servers.forEach((s) => s.close());
    procs = [];
    servers = [];
  });

  async function start(streamBytes: number, finalOutput: number) {
    const upstream = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}\n\n');
        const chunk = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello world"}}\n\n';
        let sent = 0;
        // Odd-sized pieces, so event boundaries fall in the middle of network chunks.
        const piece = chunk.repeat(7).slice(3);
        while (sent < streamBytes) {
          res.write(piece);
          sent += piece.length;
        }
        res.end(`\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":${finalOutput}}}\n\n`);
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    servers.push(upstream);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proc = spawn('node', ['docker/model-proxy/proxy.mjs'], {
      env: {
        PATH: process.env.PATH ?? '',
        PORT: String(port),
        ANTHROPIC_API_KEY: 'real-key',
        MODEL_API_HOST: '127.0.0.1',
        UPSTREAM_PROTOCOL: 'http',
        UPSTREAM_PORT: String((upstream.address() as AddressInfo).port),
        MODEL_PRICES: JSON.stringify({ m: { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 1.25 } }),
      },
      stdio: 'ignore',
    });
    procs.push(proc);
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      if (await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    return base;
  }

  it('charges the output named in the last event of a 5 MB stream', async () => {
    const base = await start(5_000_000, 60000);
    const res = await fetch(`${base}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'm', max_tokens: 100000 }), headers: { 'x-api-key': 'agent' } });
    expect((await res.text()).length).toBeGreaterThan(5_000_000);
    await new Promise((r) => setTimeout(r, 200));
    const usage = (await (await fetch(`${base}/_usage`)).json()) as { usd: number; tokens: { input: number; output: number } };
    expect(usage.tokens.output).toBe(60000);
    expect(usage.tokens.input).toBe(10);
    // 10 input at $1/M + 60,000 output at $10/M
    expect(usage.usd).toBeCloseTo(0.6, 3);
  });

  it('still charges a short stream exactly', async () => {
    const base = await start(1000, 1234);
    await (await fetch(`${base}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: 'm', max_tokens: 5000 }), headers: { 'x-api-key': 'agent' } })).text();
    await new Promise((r) => setTimeout(r, 200));
    const usage = (await (await fetch(`${base}/_usage`)).json()) as { tokens: { output: number } };
    expect(usage.tokens.output).toBe(1234);
  });
});

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { signRequest } from '../docker/model-proxy/sigv4.mjs';
import { mintRunToken } from '../src/sandbox/run-token.js';

/**
 * The model proxy in Bedrock mode, against a fake upstream. No AWS call is made and the keys are invented.
 * The Claude Code request shapes (paths, bearer token, no model field in the body) were observed from the real Claude Code
 * in the agent image, pointed at a local fake endpoint.
 */
const ID = 'us.anthropic.test-model-v1:0';
const SECRET = 'test-secret';
const procs: ChildProcess[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill();
  for (const s of servers.splice(0)) s.close();
});

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** One event-stream frame carrying an Anthropic event, as Bedrock frames it: JSON {"bytes": base64(event)}. The checksums are zero: the proxy only reads lengths. */
function frame(event: object): Buffer {
  const payload = Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(event)).toString('base64') }));
  const total = 12 + payload.length + 4;
  const b = Buffer.alloc(total);
  b.writeUInt32BE(total, 0);
  b.writeUInt32BE(0, 4);
  payload.copy(b, 12);
  return b;
}

async function start(opts: { env?: Record<string, string>; reply?: (seen: Seen, res: import('node:http').ServerResponse) => void } = {}) {
  const seen: Seen[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(s);
      if (opts.reply) return opts.reply(s, res);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ content: [], usage: { input_tokens: 1000, output_tokens: 500 } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  servers.push(upstream);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proc = spawn('node', ['docker/model-proxy/proxy.mjs'], {
    env: {
      PATH: process.env.PATH ?? '',
      PORT: String(port),
      PROVIDER: 'bedrock',
      BEDROCK_REGION: 'us-east-1',
      BEDROCK_MODEL_NAMES: JSON.stringify({ [ID]: 'claude-test' }),
      MODEL_PRICES: JSON.stringify({ 'claude-test': { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 } }),
      MODEL_API_HOST: '127.0.0.1',
      UPSTREAM_PROTOCOL: 'http',
      UPSTREAM_PORT: String((upstream.address() as AddressInfo).port),
      TOKEN_SECRET: SECRET,
      ...opts.env,
    },
    stdio: 'ignore',
  });
  procs.push(proc);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const token = () => mintRunToken(SECRET, 'T-1', 60_000);
  const invoke = (id = ID, action = 'invoke', body: object = { anthropic_version: 'bedrock-2023-05-31', max_tokens: 100, messages: [] }, headers: Record<string, string> = {}) =>
    fetch(`${base}/model/${id.replace(':', '%3A')}/${action}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', authorization: `Bearer ${token()}`, ...headers } });
  const usage = async () => (await (await fetch(`${base}/_usage`)).json()) as { usd: number; requests: number; tokens: { input: number; output: number } };
  return { base, seen, invoke, usage, token };
}

const credsFile = (c: object) => {
  const dir = mkdtempSync(join(tmpdir(), 'aws-'));
  const file = join(dir, 'credentials.json');
  writeFileSync(file, JSON.stringify(c));
  return file;
};

describe('the model proxy in Bedrock mode', () => {
  it('forwards with the upstream Bedrock API key and drops the caller\'s own headers and token', async () => {
    const p = await start({ env: { AWS_BEARER_TOKEN_BEDROCK: 'upstream-bedrock-key' } });
    const r = await p.invoke(ID, 'invoke', undefined, { 'anthropic-version': '2023-06-01', 'x-stainless-os': 'Linux', 'x-amzn-bedrock-service-tier': 'priority' });
    expect(r.status).toBe(200);
    const s = p.seen[0]!;
    expect(s.url).toBe('/model/us.anthropic.test-model-v1%3A0/invoke');
    expect(s.headers.authorization).toBe('Bearer upstream-bedrock-key');
    expect(s.headers['content-type']).toBe('application/json');
    expect(s.headers['x-amzn-bedrock-service-tier']).toBe('priority');
    expect(s.headers['anthropic-version']).toBeUndefined();
    expect(s.headers['x-stainless-os']).toBeUndefined();
    expect(JSON.stringify(s.headers)).not.toContain('factory-run');
    expect(Number(s.headers['content-length'])).toBe(s.body.length);
  });

  it('signs with SigV4 from the credentials file, and the signature is the one AWS would compute for those inputs', async () => {
    const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: 'TOKENEXAMPLE' };
    const file = credsFile({ ...credentials, expiresAt: Date.now() + 3_600_000 });
    const p = await start({ env: { AWS_CREDENTIALS_FILE: file } });
    expect((await p.invoke()).status).toBe(200);
    const s = p.seen[0]!;
    expect(s.headers['x-amz-security-token']).toBe('TOKENEXAMPLE');
    // The client sends an accept header too, and the proxy keeps and signs it.
    expect(s.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request, SignedHeaders=accept;content-type;host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/);
    // Sign the same request again, from what the upstream received, and compare.
    const again = signRequest({ method: 'POST', host: '127.0.0.1', path: s.url!, headers: { accept: String(s.headers.accept), 'content-type': 'application/json', 'x-amz-date': String(s.headers['x-amz-date']) }, body: s.body, region: 'us-east-1', service: 'bedrock', credentials });
    expect(again.headers.authorization).toBe(s.headers.authorization);
    expect(JSON.stringify(s.headers)).not.toContain('factory-run');
  });

  it('says so, forwards nothing and holds nothing when there are no usable credentials', async () => {
    const expired = credsFile({ accessKeyId: 'A', secretAccessKey: 's', expiresAt: Date.now() - 1000 });
    const p = await start({ env: { AWS_CREDENTIALS_FILE: expired } });
    const r = await p.invoke();
    expect(r.status).toBe(503);
    expect(await r.text()).toMatch(/no usable AWS credentials/);
    expect(p.seen).toHaveLength(0);
    expect((await p.usage()).requests).toBe(0);
  });

  it('allows only the configured model ids, the invoke paths and a valid run token', async () => {
    const p = await start({ env: { AWS_BEARER_TOKEN_BEDROCK: 'k' } });
    expect((await p.invoke('us.anthropic.some-dearer-model-v1:0')).status).toBe(403);
    expect((await fetch(`${p.base}/model/${encodeURIComponent(ID)}/converse`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${p.token()}` } })).status).toBe(403);
    expect((await fetch(`${p.base}/v1/messages`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${p.token()}` } })).status).toBe(403);
    expect((await fetch(`${p.base}/model/${encodeURIComponent(ID)}/invoke`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(`${p.base}/model/${encodeURIComponent(ID)}/invoke`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer factory-run.bad.1.bad' } })).status).toBe(401);
    expect(p.seen).toHaveLength(0);
  });

  it('answers the inference profile listing itself, without a token and without calling upstream', async () => {
    const p = await start({ env: { AWS_BEARER_TOKEN_BEDROCK: 'k' } });
    const r = await fetch(`${p.base}/inference-profiles?type=SYSTEM_DEFINED`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ inferenceProfileSummaries: [] });
    expect(p.seen).toHaveLength(0);
  });

  it('counts the tokens of a JSON reply and prices them under the factory\'s own model name', async () => {
    const p = await start({ env: { AWS_BEARER_TOKEN_BEDROCK: 'k' } });
    await (await p.invoke()).text();
    await new Promise((r) => setTimeout(r, 100));
    const u = await p.usage();
    expect(u.tokens).toMatchObject({ input: 1000, output: 500 });
    expect(u.usd).toBeCloseTo((1000 * 1 + 500 * 10) / 1e6, 6);
  });

  it('passes an event stream through byte for byte, however it is cut into chunks, and counts tokens from the frames', async () => {
    const wire = Buffer.concat([
      frame({ type: 'message_start', message: { usage: { input_tokens: 2000, output_tokens: 1, cache_read_input_tokens: 0 } } }),
      frame({ type: 'content_block_delta', delta: { text: 'hello' } }),
      frame({ type: 'message_delta', usage: { output_tokens: 300 } }),
    ]);
    const p = await start({
      env: { AWS_BEARER_TOKEN_BEDROCK: 'k' },
      reply: (_s, res) => {
        res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
        // Cut in the middle of a frame on purpose.
        res.write(wire.subarray(0, 37));
        setTimeout(() => res.write(wire.subarray(37, 120)), 20);
        setTimeout(() => res.end(wire.subarray(120)), 40);
      },
    });
    const r = await p.invoke(ID, 'invoke-with-response-stream');
    const got = Buffer.from(await r.arrayBuffer());
    expect(got.equals(wire)).toBe(true);
    await new Promise((res) => setTimeout(res, 100));
    const u = await p.usage();
    expect(u.tokens).toMatchObject({ input: 2000, output: 300 });
    expect(u.usd).toBeCloseTo((2000 * 1 + 300 * 10) / 1e6, 6);
  });

  it('reserves the worst case from max_tokens and refuses a request that does not fit the ticket budget', async () => {
    const p = await start({ env: { AWS_BEARER_TOKEN_BEDROCK: 'k', MAX_TICKET_USD: '0.01' } });
    // 100,000 output tokens at $10 per million is $1.00, far over $0.01.
    const r = await p.invoke(ID, 'invoke', { max_tokens: 100_000, messages: [] });
    expect(r.status).toBe(429);
    expect(p.seen).toHaveLength(0);
  });
});

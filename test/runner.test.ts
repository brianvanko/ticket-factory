import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';
import { JourneySchema } from '../src/plan/schema.js';

/** Runs the real journey runner against a throwaway local server. No Docker: HTTP and probe steps only. */
let server: Server;
let port = 0;
const seen: { method: string; url: string; body: string; type: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body, type: String(req.headers['content-type'] ?? '') });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/down') return res.writeHead(503).end('{}');
      if (req.url === '/broken') return res.writeHead(500).end('{}');
      if (req.method === 'POST' && req.url === '/orders') return res.writeHead(201).end(JSON.stringify({ id: 7, customer: 'Ada' }));
      res.end(JSON.stringify({ id: 1, customer: 'Ada', items: [{ sku: 'a' }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
});
afterAll(() => server.close());

const exec = promisify(execFile);

async function run(journey: unknown): Promise<{ passed: boolean; failures: string[]; errored?: boolean }[]> {
  const dir = mkdtempSync(join(tmpdir(), 'factory-runner-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '001.json'), JSON.stringify(journey));
  const { stdout: out } = await exec('node', [join(FACTORY_ROOT, 'verification/runner/journey.mjs'), dir], { env: { PATH: process.env.PATH ?? '', TARGET_api: `http://127.0.0.1:${port}` } });
  return (JSON.parse(out.trim().split('\n').pop()!) as { journeyResults: never[] }).journeyResults;
}

describe('journey runner: request steps', () => {
  it('sends a method, headers and a JSON body, and checks status, fields, and fields that must be absent', async () => {
    const journey = { name: 'create order', steps: [{ target: 'api', method: 'POST', path: '/orders', headers: { 'x-test': '1' }, body: { customer: 'Ada' }, expect: { status: 201, json: { customer: 'Ada' }, jsonAbsent: ['password', 'items.0.secret'] } }] };
    expect(JourneySchema.safeParse(journey).success).toBe(true);
    const [r] = await run(journey);
    expect(r).toMatchObject({ passed: true, failures: [] });
    expect(seen.at(-1)).toMatchObject({ method: 'POST', url: '/orders', body: '{"customer":"Ada"}', type: 'application/json' });
  });

  it('fails when a field that must be absent is present, and when the status differs', async () => {
    const [r] = await run({ name: 'leak', steps: [{ target: 'api', path: '/orders/1', expect: { status: 404, jsonAbsent: ['customer'] } }] });
    expect(r!.passed).toBe(false);
    expect(r!.failures.join()).toMatch(/status 200, expected 404/);
    expect(r!.failures.join()).toMatch(/customer is present/);
  });

  it('errors, rather than fails, a journey a gateway answered for (502, 503, 504); a 500 from the application is still a failure', async () => {
    const [down] = await run({ name: 'down', steps: [{ target: 'api', path: '/down', expect: { status: 200 } }] });
    expect(down).toMatchObject({ errored: true, passed: false });
    expect(down!.failures.join()).toMatch(/gateway answered 503/);
    // Asking for the 503 on purpose is an ordinary assertion.
    const [wanted] = await run({ name: 'down on purpose', steps: [{ target: 'api', path: '/down', expect: { status: 503 } }] });
    expect(wanted).toMatchObject({ errored: false, passed: true });
    const [broken] = await run({ name: 'broken', steps: [{ target: 'api', path: '/broken', expect: { status: 200 } }] });
    expect(broken).toMatchObject({ errored: false, passed: false });
  });

  it('errors, rather than fails, a journey whose request could not be sent (a timeout must never look like a reproduced bug)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-runner-'));
    writeFileSync(join(dir, '001.json'), JSON.stringify({ name: 'down', steps: [{ target: 'api', path: '/x', expect: { status: 500 } }] }));
    const { stdout } = await exec('node', [join(FACTORY_ROOT, 'verification/runner/journey.mjs'), dir], { env: { PATH: process.env.PATH ?? '', TARGET_api: 'http://127.0.0.1:1' } });
    const [r] = (JSON.parse(stdout.trim().split('\n').pop()!) as { journeyResults: { passed: boolean; errored: boolean; failures: string[] }[] }).journeyResults;
    expect(r).toMatchObject({ passed: false, errored: true });
    expect(r!.failures.join()).toContain('could not be sent');
  });

  it('errors, rather than fails, a probe step with no probes file or connection', async () => {
    const journey = { name: 'probe', steps: [{ probe: 'order-row', expect: { count: 1 } }] };
    expect(JourneySchema.safeParse(journey).success).toBe(true);
    const [r] = await run(journey);
    expect(r).toMatchObject({ passed: false, errored: true });
    expect(r!.failures.join()).toMatch(/unknown probe/);
  });

  it('errors, rather than fails, a journey that names a target the stack does not define (it must never look like a reproduced bug)', async () => {
    const [r] = await run({ name: 'j', steps: [{ target: 'no-such-service', path: '/health', expect: { status: 200 } }] });
    expect(r!.errored).toBe(true);
    expect(r!.failures.join(' ')).toContain('unknown target "no-such-service"');
  });

  it('rejects a probe step with no expectation and a request with an unknown method', () => {
    expect(JourneySchema.safeParse({ name: 'x', steps: [{ probe: 'a', expect: {} }] }).success).toBe(false);
    expect(JourneySchema.safeParse({ name: 'x', steps: [{ target: 'api', method: 'TRACE', path: '/', expect: {} }] }).success).toBe(false);
  });
});

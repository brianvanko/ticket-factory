import { describe, expect, it } from 'vitest';
import { HttpError, JsonApi, UnknownOutcomeError } from '../src/util/http.js';

type Step = { status: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fake fetch that plays `steps` in order and records every call. */
function fake(steps: Step[]) {
  const calls: { method: string; url: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(url) });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]!;
    if (step instanceof Error) throw step;
    return new Response(JSON.stringify(step.body ?? {}), { status: step.status, headers: { 'content-type': 'application/json', ...step.headers } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const sleeps: number[] = [];
const api = (steps: Step[]) => {
  sleeps.length = 0;
  const f = fake(steps);
  return { f, api: new JsonApi('Test', 'https://api.example.test', {}, f.fetchImpl, 10, async (ms: number) => void sleeps.push(ms)) };
};
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });

describe('a request that creates something is not repeated when its outcome is unknown', () => {
  it('still retries a read after a timeout or a server error, as before', async () => {
    const { f, api: a } = api([timeout(), { status: 503 }, { status: 200, body: { ok: true } }]);
    await expect(a.request('GET', '/x')).resolves.toEqual({ ok: true });
    expect(f.calls).toHaveLength(3);
  });

  it('does not repeat a create POST after a timeout: the server may have written', async () => {
    const { f, api: a } = api([timeout(), { status: 201, body: { key: 'X-1' } }]);
    await expect(a.request('POST', '/issue', { a: 1 }, { retry: 'safe-only' })).rejects.toBeInstanceOf(UnknownOutcomeError);
    expect(f.calls).toHaveLength(1);
  });

  it('does not repeat a create POST after a 5xx', async () => {
    const { f, api: a } = api([{ status: 502 }, { status: 201, body: { key: 'X-1' } }]);
    await expect(a.request('POST', '/issue', { a: 1 }, { retry: 'safe-only' })).rejects.toBeInstanceOf(UnknownOutcomeError);
    expect(f.calls).toHaveLength(1);
  });

  it('does retry a create POST when nothing was sent (connection refused) or the server said slow down', async () => {
    const { f, api: a } = api([refused(), { status: 429, headers: { 'retry-after': '1' } }, { status: 201, body: { key: 'X-1' } }]);
    await expect(a.request('POST', '/issue', { a: 1 }, { retry: 'safe-only' })).resolves.toEqual({ key: 'X-1' });
    expect(f.calls).toHaveLength(3);
  });

  it('never repeats anything in never mode, and says the outcome is unknown', async () => {
    const { f, api: a } = api([refused(), { status: 201 }]);
    await expect(a.request('POST', '/issue', {}, { retry: 'never' })).rejects.toBeInstanceOf(HttpError);
    expect(f.calls).toHaveLength(1);
  });

  it('names the request in the unknown-outcome error', async () => {
    const { api: a } = api([timeout()]);
    await expect(a.request('POST', '/issue', {}, { retry: 'safe-only' })).rejects.toThrow(/POST \/issue.*may have been made/);
  });
});

describe('rate limits', () => {
  it('waits as long as Retry-After says, up to 60 seconds', async () => {
    const { f, api: a } = api([{ status: 429, headers: { 'retry-after': '7' } }, { status: 200, body: { ok: 1 } }]);
    await expect(a.request('GET', '/x')).resolves.toEqual({ ok: 1 });
    expect(f.calls).toHaveLength(2);
    expect(sleeps).toEqual([7000]);
  });

  it('treats a 403 secondary rate limit like a 429', async () => {
    const { f, api: a } = api([{ status: 403, body: { message: 'You have exceeded a secondary rate limit.' }, headers: { 'retry-after': '2' } }, { status: 200, body: { ok: 2 } }]);
    await expect(a.request('GET', '/x')).resolves.toEqual({ ok: 2 });
    expect(f.calls).toHaveLength(2);
    expect(sleeps).toEqual([2000]);
  });

  it('gives up with a clear message when the wait is longer than 60 seconds', async () => {
    const { f, api: a } = api([{ status: 429, headers: { 'retry-after': '600' } }]);
    await expect(a.request('GET', '/x')).rejects.toThrow(/rate limited.*600 s.*60 s/);
    expect(f.calls).toHaveLength(1);
  });

  it('still fails at once on a plain 403', async () => {
    const { f, api: a } = api([{ status: 403, body: { message: 'Resource not accessible by personal access token' } }]);
    await expect(a.request('GET', '/x')).rejects.toBeInstanceOf(HttpError);
    expect(f.calls).toHaveLength(1);
  });
});

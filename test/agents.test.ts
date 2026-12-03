import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LiveUsage, parseStream } from '../src/agents/docker-runner.js';
import { estimateCostUsd } from '../src/budget/limits.js';
import { renderReport, type CaseReport } from '../src/backtest/harness.js';
import { FACTORY_ROOT } from '../src/config.js';
import { JourneySchema, PlanSchema } from '../src/plan/schema.js';
import { breakingChanges } from '../src/verify/openapi-diff.js';

describe('stream-json parsing', () => {
  const line = (o: unknown) => JSON.stringify(o);

  it('reads cost, turns and token usage from the result message', () => {
    const r = parseStream([
      line({ type: 'system', subtype: 'init' }),
      line({ type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 5 } } }),
      'not json',
      line({ type: 'result', is_error: false, total_cost_usd: 0.42, num_turns: 7, duration_ms: 9000, usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 900, cache_creation_input_tokens: 20 } }),
    ]);
    expect(r).toEqual({ costUsd: 0.42, turns: 7, durationMs: 9000, isError: false, error: null, usage: { input: 100, output: 50, cacheRead: 900, cacheCreation: 20 } });
  });

  it('reports unknown cost and the tokens it saw when the run died without a result', () => {
    const r = parseStream([line({ type: 'assistant', message: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 30 } } })]);
    expect(r.costUsd).toBeNull();
    expect(r.isError).toBe(true);
    expect(r.error).toBe('the run ended without a result message');
    expect(r.usage).toEqual({ input: 10, output: 5, cacheRead: 30, cacheCreation: 0 });
  });
});

describe('stream-json errors', () => {
  it('carries the reason when the run ends in an API error', () => {
    const r = parseStream([JSON.stringify({ type: 'result', is_error: true, terminal_reason: 'api_error', result: 'Invalid API key', total_cost_usd: 0, usage: {} })]);
    expect(r.error).toBe('api_error: Invalid API key');
    expect(r.costUsd).toBe(0);
  });
});

describe('cost of a run while it is still running', () => {
  const pricing = { 'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, 'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } };
  const event = (id: string, usage: Record<string, number>): string => JSON.stringify({ type: 'assistant', message: { id, usage } });

  it('counts each API response once, however many events repeat its usage', () => {
    const live = new LiveUsage();
    live.add(event('m1', { input_tokens: 1000, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
    live.add(event('m1', { input_tokens: 1000, output_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }));
    live.add(event('m2', { input_tokens: 50, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }));
    live.add('not json "usage"');
    live.add(JSON.stringify({ type: 'user', message: { usage: { input_tokens: 999999 } } }));
    expect(live.total()).toEqual({ input: 1050, output: 500, cacheRead: 1000, cacheCreation: 200 });
  });

  it('prices usage per million tokens and assumes the dearest rate for an unknown model', () => {
    const usage = { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheCreation: 100_000 };
    expect(estimateCostUsd(usage, 'claude-sonnet-5-5', pricing)).toBeCloseTo(2 + 1 + 0.2 + 0.25);
    expect(estimateCostUsd(usage, 'some-new-model', pricing)).toBeCloseTo(4 + 2 + 0.4 + 0.5);
    expect(estimateCostUsd(usage, 'claude-sonnet-5-5', {})).toBe(0);
  });
});

describe('OpenAPI breaking-change diff', () => {
  const spec = JSON.parse(readFileSync(join(FACTORY_ROOT, 'fixtures/api/openapi.json'), 'utf8')) as Record<string, unknown>;
  interface Spec {
    paths: Record<string, unknown>;
    components: { schemas: Record<string, { properties: Record<string, { type?: string }> }> };
  }
  const edit = (fn: (s: Spec) => void): Record<string, unknown> => {
    const copy = structuredClone(spec);
    fn(copy as unknown as Spec);
    return copy;
  };

  it('finds nothing between identical specs or when a property is added', () => {
    expect(breakingChanges(spec, spec)).toEqual([]);
    expect(breakingChanges(spec, edit((s) => void (s.components.schemas.OrderDto!.properties.note = { type: 'string' })))).toEqual([]);
  });

  it('reports removed properties, retyped properties and removed paths', () => {
    expect(breakingChanges(spec, edit((s) => void delete s.components.schemas.OrderSummaryDto!.properties.totalCents)).join()).toContain('totalCents: response property removed');
    expect(breakingChanges(spec, edit((s) => void (s.components.schemas.OrderDto!.properties.totalCents!.type = 'string'))).join()).toContain('type changed from number to string');
    expect(breakingChanges(spec, edit((s) => void delete s.paths['/orders/{id}']))).toEqual(['/orders/{id}: path removed']);
  });
});

describe('OpenAPI request-body breaking changes', () => {
  const op = (body: unknown) => ({ paths: { '/orders': { post: { requestBody: body, responses: { '201': { description: 'ok' } } } } } });
  const json = (schema: unknown, required?: boolean) => ({ ...(required ? { required: true } : {}), content: { 'application/json': { schema } } });
  const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required });

  it('flags a field that was optional and is now required, and a new required field', () => {
    const base = op(json(obj({ customer: { type: 'string' }, note: { type: 'string' } }, ['customer'])));
    const noteRequired = op(json(obj({ customer: { type: 'string' }, note: { type: 'string' } }, ['customer', 'note'])));
    expect(breakingChanges(base, noteRequired)).toEqual(['POST /orders request.note: request property is now required']);
    const newRequired = op(json(obj({ customer: { type: 'string' }, note: { type: 'string' }, coupon: { type: 'string' } }, ['customer', 'coupon'])));
    expect(breakingChanges(base, newRequired)).toEqual(['POST /orders request.coupon: request property is now required (and is new)']);
  });

  it('flags a body that is now required and a retyped field, and passes an added optional field', () => {
    expect(breakingChanges(op(json(obj({}))), op(json(obj({}), true)))).toEqual(['POST /orders: the request body is now required']);
    const base = op(json(obj({ qty: { type: 'number' } })));
    expect(breakingChanges(base, op(json(obj({ qty: { type: 'string' } }))))).toEqual(['POST /orders request.qty: request property type changed from number to string']);
    expect(breakingChanges(base, op(json(obj({ qty: { type: 'number' }, note: { type: 'string' } }))))).toEqual([]);
  });

  it('follows a $ref to the request schema', () => {
    const withRef = (required: string[]) => ({ ...op(json({ $ref: '#/components/schemas/NewOrder' })), components: { schemas: { NewOrder: obj({ a: { type: 'string' } }, required) } } });
    expect(breakingChanges(withRef([]), withRef(['a']))).toEqual(['POST /orders request.a: request property is now required']);
  });
});

describe('fixture data', () => {
  const read = (p: string): unknown => JSON.parse(readFileSync(join(FACTORY_ROOT, p), 'utf8'));

  it('ships a canned plan and journeys that match the schemas', () => {
    expect(PlanSchema.parse(read('fixtures/plans/BUG-1.json')).repos.map((r) => r.name)).toEqual(['api', 'web']);
    for (const f of ['fixtures/workspace/verification/journeys/l4/001-browse-orders.json', 'fixtures/workspace/verification/journeys/l4/002-click-through.json', 'fixtures/workspace/verification/journeys/l3-api/001-health-and-list.json', 'fixtures/workspace/verification/journeys/l3-web/001-pages-render.json', 'fixtures/workspace/sealed/cases/001.json', 'fixtures/workspace/sealed/cases/002.json', 'fixtures/workspace/sealed/cases/003.json']) {
      expect(() => JourneySchema.parse(read(f))).not.toThrow();
    }
  });

  it('accepts browser steps and rejects malformed ones', () => {
    const journey = (step: unknown): unknown => ({ name: 'j', steps: [step] });
    expect(JourneySchema.safeParse(journey({ target: 'web', click: { role: 'link', name: 'Ada' }, expect: { urlPath: '/orders/1', visible: ['Total'] } })).success).toBe(true);
    expect(JourneySchema.safeParse(journey({ target: 'web', fill: { label: 'Search', value: 'ada', press: 'Enter' } })).success).toBe(true);
    // Two ways to find the element, an unknown field, and an HTTP expectation on a browser step.
    expect(JourneySchema.safeParse(journey({ target: 'web', click: { role: 'link', css: 'a' } })).success).toBe(false);
    expect(JourneySchema.safeParse(journey({ target: 'web', open: '/', evaluate: 'fetch("http://x")' })).success).toBe(false);
    expect(JourneySchema.safeParse(journey({ target: 'web', click: { text: 'Ada' }, expect: { bodyContains: ['x'] } })).success).toBe(false);
  });
});

describe('backtest report', () => {
  const base: CaseReport = { id: 'BUG-1', outcome: 'prs-open', gate: 'pass', reached: 'L4', repro: 'R2', rounds: 1, seconds: 60, agentRuns: 4, spendUsd: 2.5, cacheReadShare: 0.8, fileOverlap: 1, humanTestsPass: true, suspectedFalseGreen: false };

  it('scores the measurable go/no-go rows and leaves the human ones to a human', () => {
    const md = renderReport([base, { ...base, id: 'BUG-2', gate: 'fail', outcome: 'gate-failed', reached: 'L1', repro: 'R0', spendUsd: 1.5 }]);
    expect(md).toContain('| Bugs reproduced (R1 or R2) before any fix | at least 60% | 50% (1/2) |');
    expect(md).toContain('| PR sets reaching L4 evidence | at least 50% | 50% (1/2) |');
    expect(md).toContain('$2.00 mean, $4.00 total');
    expect(md.match(/needs a human reviewer/g)).toHaveLength(2);
  });

  it('counts a passing gate with failing human tests as a case to read', () => {
    // The row was renamed: the first real backtest showed these failures are not always a false green (see test/backtest-human-tests.test.ts).
    expect(renderReport([{ ...base, humanTestsPass: false, suspectedFalseGreen: true }])).toContain('| each read and explained | 1 case(s) to read |');
  });
});

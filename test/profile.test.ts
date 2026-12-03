import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadProfile } from '../src/profile/load.js';
import { parseRoute, parseRouteList, staleRoutes, uncoveredRoutes } from '../src/profile/routes.js';
import { probeProblems } from '../src/profile/schema.js';

const PROFILE = `
repo: shop
launch: { command: "docker compose up -d" }
ready: { command: "curl -fs localhost:8000/health" }
doctor: "curl -fs localhost:8000/health"
teardown: "docker compose down"
isolation: { parallelSafe: false, notes: one port }
routesCommand: "python -m app.routes"
probes:
  order-row: { description: the order was written, service: db, sql: "select total_cents from orders where id = 1" }
`;
const FEATURE = `
name: orders
summary: A user views an order.
routes: ["GET /api/orders/{id}", "/orders/:id"]
howToReach: open an order from the list
journeys: [l4-orders]
probes: [order-row]
`;

function make(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'factory-profile-'));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, 'verification/profiles/shop', f)), { recursive: true });
    writeFileSync(join(root, 'verification/profiles/shop', f), c);
  }
  return root;
}

describe('probes', () => {
  it('accepts one SELECT and rejects anything that could write or hide a second statement', () => {
    expect(probeProblems('select count(*) from orders;')).toEqual([]);
    expect(probeProblems('WITH x AS (select 1) select * from x')).toEqual([]);
    for (const bad of ['delete from orders', 'select 1; drop table orders', 'select 1 -- x', 'select * into backup from orders', "select pg_read_file('/etc/passwd')", 'update orders set total_cents = 0', 'select 1 /* x */']) {
      expect(probeProblems(bad).length, bad).toBeGreaterThan(0);
    }
  });
});

describe('verification profile', () => {
  it('loads a consistent profile, its features and its unmapped routes', () => {
    const root = make({ 'profile.yaml': PROFILE, 'features/orders.yaml': FEATURE, 'unmapped.txt': 'GET /health # liveness only\n' });
    const loaded = loadProfile(root, 'shop', ['l4-orders']);
    expect(loaded.features.map((f) => f.name)).toEqual(['orders']);
    expect(loaded.unmapped).toEqual(['GET /health']);
  });

  it('lists every problem: a write probe, an unknown probe, a missing journey, an unmapped route with no reason', () => {
    const root = make({
      'profile.yaml': PROFILE.replace('select total_cents from orders where id = 1', 'delete from orders'),
      'features/orders.yaml': FEATURE.replace('[order-row]', '[order-row, missing]'),
      'unmapped.txt': 'GET /health\n',
    });
    expect(() => loadProfile(root, 'shop', ['other'])).toThrow(/keyword not allowed in a probe: delete[\s\S]*probe "missing"[\s\S]*journey "l4-orders"[\s\S]*no reason/);
  });

  it('refuses an unknown field instead of ignoring it', () => {
    expect(() => loadProfile(make({ 'profile.yaml': `${PROFILE}\nrunScript: "rm -rf /"\n` }), 'shop')).toThrow();
  });
});

describe('route coverage', () => {
  it('matches parameters in any style, and methods only when both name one', () => {
    expect(parseRoute('GET /api/orders/{id}')).toEqual({ method: 'GET', segments: ['api', 'orders', ':'] });
    expect(parseRoute('/orders/[id]/edit')).toEqual({ method: '*', segments: ['orders', ':', 'edit'] });
    expect(parseRoute('not a route')).toBeNull();
    const app = ['GET /api/orders/{order_id}', 'POST /api/orders', 'GET /health', '/settings', 'DELETE /api/orders/{id}'];
    expect(uncoveredRoutes(app, ['GET /api/orders/:id', 'POST /api/orders', '/settings'], ['GET /health'])).toEqual(['DELETE /api/orders/{id}']);
  });

  it('finds a documented route the app no longer has', () => {
    expect(staleRoutes(['GET /api/orders/{id}'], ['GET /api/orders/:id', 'GET /api/invoices'])).toEqual(['GET /api/invoices']);
  });

  it('reads a route list as lines or as JSON, and refuses other JSON', () => {
    expect(parseRouteList('GET /a\n\n GET /b \n')).toEqual(['GET /a', 'GET /b']);
    expect(parseRouteList('["GET /a","/b"]')).toEqual(['GET /a', '/b']);
    expect(() => parseRouteList('[1,2]')).toThrow(/not a list of strings/);
  });
});

describe('route flags', () => {
  it('flags only routes the change added or removed, never ones the map already missed', async () => {
    const { routeFlags } = await import('../src/profile/coverage.js');
    const base = ['GET /api/orders/{id}', 'GET /legacy'];
    const cand = ['GET /api/orders/{order_id}', 'GET /api/invoices', 'GET /legacy', 'GET /health'];
    const flags = routeFlags('shop', base, cand, ['GET /api/orders/:id'], ['GET /health']);
    expect(flags.map((f) => f.kind)).toEqual(['route-without-journey']);
    expect(flags[0]!.detail).toContain('GET /api/invoices');
    // The change removes a documented route.
    const removed = routeFlags('shop', ['GET /a', 'GET /b'], ['GET /a'], ['GET /a', 'GET /b'], []);
    expect(removed.map((f) => f.kind)).toEqual(['feature-route-removed']);
    expect(removed[0]!.detail).toContain('GET /b');
    // Nothing changed: nothing flagged, even though the base map already had a gap.
    expect(routeFlags('shop', ['GET /a', 'GET /gap'], ['GET /a', 'GET /gap'], ['GET /a'], [])).toEqual([]);
  });
});

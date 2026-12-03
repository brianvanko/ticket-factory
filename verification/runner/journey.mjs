// Runs journey files (JSON) against the stack and prints one JSON line.
// A journey is data: HTTP steps (`path`) and browser steps (`open`, `click`,
// `fill`) against named services, each with expectations. Browser steps drive
// a headless Chromium through Playwright and share one page per journey.
// Runs inside the stack's internal network, in the factory-journey image.
import { readdirSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const dir = process.argv[2];
/** Attach a screenshot to failed browser journeys. Off for sealed cases, so nothing about them leaves. */
const shots = process.env.SCREENSHOTS === '1';
/** Where a video and a Playwright trace of each browser journey are written. Set only for runs that are not sealed. */
const captures = shots && process.env.CAPTURES === '1' ? '/captures' : '';
const WAIT = Number(process.env.STEP_TIMEOUT_MS || 15000);

function dig(value, path) {
  return path.split('.').reduce((v, key) => (v == null ? undefined : v[key]), value);
}

const short = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 200);

/** Stack services are plain http, and a production build sets Secure cookies, which Chromium drops on a plain-http origin
 *  unless the host is `localhost`. So the browser reaches each http service as `<service>.localhost`, which the browser's own
 *  resolver maps to the real container. Test stack only. Applies to browser steps; HTTP steps use the TARGET_ address as is. */
function browserHost(base) {
  const u = new URL(base);
  if (u.protocol !== 'http:' || u.hostname === 'localhost' || u.hostname.endsWith('.localhost') || /^[\d.]+$/.test(u.hostname)) return { base, rule: null };
  const alias = `${u.hostname}.localhost`;
  return { base: `http://${alias}:${u.port || 80}`, rule: `MAP ${alias} ${u.hostname}` };
}
function resolverRules() {
  const rules = Object.entries(process.env).filter(([k]) => k.startsWith('TARGET_')).map(([, v]) => browserHost(v ?? '').rule).filter(Boolean);
  return rules.length ? [`--host-resolver-rules=${rules.join(',')}`] : [];
}

async function httpStep(step) {
  const base = process.env[`TARGET_${step.target.replace(/-/g, '_')}`];
  // A target the stack does not define cannot say anything about the application: the journey is errored, not failed.
  if (!base) throw Object.assign(new Error(`unknown target "${step.target}"`), { errored: true });
  const failures = [];
  let res, body;
  try {
    const method = step.method ?? 'GET';
    const headers = { ...(step.headers ?? {}) };
    if (step.body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    res = await fetch(base + step.path, {
      method,
      headers,
      body: step.body === undefined ? undefined : JSON.stringify(step.body),
      signal: AbortSignal.timeout(20000),
      redirect: 'manual',
    });
    body = await res.text();
  } catch (err) {
    // A timeout or refused connection says nothing about the application's behavior. It must never count as the
    // bug being reproduced on base, so the journey errors and the whole set is "not run".
    throw Object.assign(new Error(`${step.method ?? 'GET'} ${step.target}:${step.path} could not be sent: ${err.cause?.code ?? err.message}`), { errored: true });
  }
  const where = `${step.method ?? 'GET'} ${step.target}:${step.path}`;
  const e = step.expect ?? {};
  if (GATEWAY.has(res.status) && e.status !== res.status) throw Object.assign(new Error(`${where}: the gateway answered ${res.status}, so the service did not respond`), { errored: true });
  if (e.status !== undefined && res.status !== e.status) failures.push(`${where}: status ${res.status}, expected ${e.status}`);
  for (const text of e.bodyContains ?? []) if (!body.includes(text)) failures.push(`${where}: body does not contain ${JSON.stringify(text)}`);
  for (const text of e.bodyNotContains ?? []) if (body.includes(text)) failures.push(`${where}: body contains ${JSON.stringify(text)}`);
  if (e.json || e.jsonAbsent) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      failures.push(`${where}: body is not JSON`);
    }
    if (parsed !== undefined) {
      for (const [path, expected] of Object.entries(e.json ?? {})) {
        const actual = dig(parsed, path);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          failures.push(`${where}: ${path} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
        }
      }
      for (const path of e.jsonAbsent ?? []) {
        if (dig(parsed, path) !== undefined) failures.push(`${where}: ${path} is present, expected it to be absent`);
      }
    }
  }
  return failures;
}

/**
 * A probe step: runs a named, read-only SELECT from the profile's probes file against the synthetic database and
 * compares the rows. The connection string comes from PROBE_<SERVICE> in the journey service's own environment (a
 * read-only role defined by the stack), the SQL from PROBES_FILE. A probe that cannot run errors the journey.
 */
let probesFile = null;
async function probeStep(step) {
  probesFile ??= JSON.parse((process.env.PROBES_FILE ? readFileSync(process.env.PROBES_FILE, 'utf8') : '').trim() || '{}');
  const probe = probesFile[step.probe];
  if (!probe) throw Object.assign(new Error(`unknown probe "${step.probe}"`), { errored: true });
  const url = process.env[`PROBE_${probe.service.toUpperCase().replace(/-/g, '_')}`];
  if (!url) throw Object.assign(new Error(`no read-only connection for service "${probe.service}"`), { errored: true });
  let rows;
  try {
    const { default: pg } = await import('pg');
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const res = await client.query({ text: probe.sql, rowMode: 'array' });
      await client.query('ROLLBACK');
      rows = res.rows;
    } finally {
      await client.end().catch(() => {});
    }
  } catch (err) {
    throw Object.assign(new Error(`probe "${step.probe}" could not run: ${short(err)}`), { errored: true });
  }
  const failures = [];
  const e = step.expect;
  if (e.count !== undefined && rows.length !== e.count) failures.push(`probe ${step.probe}: ${rows.length} row(s), expected ${e.count}`);
  if (e.rows !== undefined && JSON.stringify(rows) !== JSON.stringify(e.rows)) failures.push(`probe ${step.probe}: rows are ${JSON.stringify(rows).slice(0, 300)}, expected ${JSON.stringify(e.rows).slice(0, 300)}`);
  return failures;
}

let browserPromise = null;
function browser() {
  browserPromise ??= import('playwright-core').then(
    ({ chromium }) => chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', ...resolverRules()] }),
    () => {
      throw new Error('browser steps need the factory-journey image (playwright-core is not installed here)');
    },
  );
  return browserPromise;
}

function locate(page, by) {
  if (by.role) return page.getByRole(by.role, by.name ? { name: by.name } : {});
  if (by.label) return page.getByLabel(by.label);
  if (by.testId) return page.getByTestId(by.testId);
  if (by.text) return page.getByText(by.text);
  return page.locator(by.css);
}

const describe = (by) => (by.role ? `${by.role} ${JSON.stringify(by.name ?? '')}` : JSON.stringify(by.label ?? by.testId ?? by.text ?? by.css));

/**
 * Failures that say nothing about the application: the connection was refused or reset, the name did not resolve, the page or
 * browser crashed or closed, or the navigation timed out. A step that hits one is "could not run" (errored), never a failed
 * assertion, so it can never count as the bug being reproduced on the base commits.
 */
const INFRA = /net::ERR_(CONNECTION_|NAME_NOT_RESOLVED|EMPTY_RESPONSE|TIMED_OUT|NETWORK_|INTERNET_DISCONNECTED|ADDRESS_|SOCKET_|PROXY_|TUNNEL_)|page crashed|has been closed|browser has disconnected|Target (page, context or browser )?closed|Protocol error/i;
/** A gateway answering for a service that is down, not the application answering. */
const GATEWAY = new Set([502, 503, 504]);

/** One browser step on the journey's shared page. `state` holds the page and collected page errors. */
async function browserStep(step, state) {
  const target = process.env[`TARGET_${step.target.replace(/-/g, '_')}`];
  if (!target) throw Object.assign(new Error(`unknown target "${step.target}"`), { errored: true });
  const base = browserHost(target).base;
  if (!state.page) {
    // A browser that will not start says nothing about the application: the journey is errored, not failed.
    const context = await browser().then((b) => b.newContext({ baseURL: base, ...(captures ? { recordVideo: { dir: join(captures, `.video-${state.stem}`), size: { width: 960, height: 540 } }, viewport: { width: 960, height: 540 } } : {}) }), (err) => {
      throw Object.assign(new Error(`the browser could not start: ${short(err)}`), { errored: true });
    });
    state.context = context;
    if (captures) await context.tracing.start({ screenshots: true, snapshots: true }).catch(() => {});
    state.page = await context.newPage();
    state.page.setDefaultTimeout(WAIT);
    state.page.on('pageerror', (err) => state.pageErrors.push(short(err)));
    // Seen, not judged: a console error or a failed request during a journey is reported with the evidence.
    // The stack network has no route out, so a call to an outside host (analytics, fonts) always fails here.
    // That is the isolation working, not an application error: it is listed apart and never flagged.
    const DNS = /ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED/;
    state.page.on('console', (m) => { if (m.type() === 'error' && !DNS.test(m.text()) && state.observed.length < 20) state.observed.push(`console error: ${m.text().slice(0, 160)}`); });
    state.page.on('requestfailed', (r) => {
      const u = new URL(r.url());
      // A request cancelled because the page moved on is normal; it says nothing about the application.
      if (/ERR_ABORTED/.test(r.failure()?.errorText ?? '')) return;
      if (DNS.test(r.failure()?.errorText ?? '')) state.external.push(u.host);
      else if (state.observed.length < 20) state.observed.push(`request failed: ${u.host}${u.pathname.slice(0, 60)} (${r.failure()?.errorText ?? 'unknown'})`);
    });
    state.page.on('response', (r) => { if (r.status() >= 400 && !/favicon/.test(r.url()) && state.observed.length < 20) state.observed.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`); });
  }
  const page = state.page;
  const failures = [];
  let where;
  try {
    if (step.open !== undefined) {
      where = `open ${step.target}:${step.open}`;
      const res = await page.goto(base + step.open, { waitUntil: 'load' });
      const want = step.expect?.status;
      if (res && GATEWAY.has(res.status()) && want !== res.status()) {
        throw Object.assign(new Error(`${where}: the gateway answered ${res.status()}, so the service did not respond`), { errored: true });
      }
      if (want !== undefined && res?.status() !== want) failures.push(`${where}: status ${res?.status()}, expected ${want}`);
    } else if (step.click) {
      where = `click ${describe(step.click)}`;
      await locate(page, step.click).first().click();
    } else {
      where = `fill ${describe(step.fill)}`;
      await locate(page, step.fill).first().fill(step.fill.value);
      if (step.fill.press) await page.keyboard.press(step.fill.press);
    }
  } catch (err) {
    if (err?.errored) throw err;
    const text = String(err?.message ?? err);
    // A navigation that times out or is refused is the environment. A click or fill that times out means the element is not
    // there, which is an observation about the page and stays a failure.
    if (INFRA.test(text) || (step.open !== undefined && /Timeout|net::ERR_/.test(text))) {
      throw Object.assign(new Error(`${where} could not run: ${short(err)}`), { errored: true });
    }
    return [`${where} failed: ${short(err)}`];
  }
  const e = step.expect ?? {};
  // An expectation wait that ends because the page, context or browser went away (a crash, a closed page, a lost connection)
  // says nothing about the application. It is the environment, so the journey errors; a wait that simply timed out because
  // the text or URL never came is an observation about the page and stays a failure.
  const settle = async (wait, onFailure) => {
    try {
      await wait();
    } catch (err) {
      if (INFRA.test(String(err?.message ?? err))) throw Object.assign(new Error(`${where}: could not check the expectation: ${short(err)}`), { errored: true });
      failures.push(onFailure());
    }
  };
  if (e.urlPath !== undefined) {
    await settle(() => page.waitForURL((url) => url.pathname === e.urlPath), () => `${where}: page is at ${new URL(page.url()).pathname}, expected ${e.urlPath}`);
  }
  for (const text of e.visible ?? []) {
    await settle(() => page.getByText(text).filter({ visible: true }).first().waitFor({ state: 'visible' }), () => `${where}: ${JSON.stringify(text)} is not visible on the page`);
  }
  for (const text of e.notVisible ?? []) {
    // A count that cannot be taken is not a count of zero: "absent" must be observed, not assumed from a dead page.
    let n;
    try {
      n = await page.getByText(text).filter({ visible: true }).count();
    } catch (err) {
      throw Object.assign(new Error(`${where}: could not check that ${JSON.stringify(text)} is absent: ${short(err)}`), { errored: true });
    }
    if (n > 0) failures.push(`${where}: ${JSON.stringify(text)} is visible on the page`);
  }
  return failures;
}

const results = [];
let files = [];
try {
  files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
} catch {
  files = [];
}
for (const file of files) {
  const failures = [];
  const state = { stem: file.replace(/\.json$/, ''), page: null, context: null, pageErrors: [], external: [], shots: [], observed: [] };
  let name = file;
  let errored = false;
  try {
    const journey = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    name = journey.name ?? file;
    for (const step of journey.steps ?? []) {
      const failed = step.probe !== undefined ? await probeStep(step) : step.path !== undefined ? await httpStep(step) : await browserStep(step, state);
      failures.push(...failed);
      if (shots && state.page && step.path === undefined && step.probe === undefined && state.shots.length < 12) {
        // One picture per browser step, whether it passed or not. A screenshot never changes a result.
        const name = (l) => l.name ?? l.label ?? l.testId ?? l.text ?? l.role ?? l.css ?? '';
        const label = step.open !== undefined ? `open ${step.open}` : step.click !== undefined ? `click ${name(step.click)}` : `fill ${name(step.fill)}`;
        const data = await state.page.screenshot({ type: 'jpeg', quality: 55 }).then((b) => b.toString('base64'), () => undefined);
        if (data) state.shots.push({ label, url: new URL(state.page.url()).pathname, data });
      }
      // A browser journey is a sequence: later steps make no sense once one has failed.
      if (failed.length && step.path === undefined && step.probe === undefined) break;
    }
    if (!journey.steps?.length) failures.push('journey has no steps');
    for (const err of state.pageErrors) failures.push(`uncaught error in the page: ${err}`);
  } catch (err) {
    errored = true;
    failures.push(`could not run journey: ${short(err)}`);
  }
  let screenshot;
  if (state.page && failures.length && shots) {
    // A screenshot is a convenience; its absence never changes a result.
    screenshot = await state.page.screenshot({ fullPage: true, type: 'jpeg', quality: 60 }).then((b) => b.toString('base64'), () => undefined);
  }
  let video;
  let trace;
  if (captures && state.context) {
    // Video and trace are conveniences for a human reviewer; failing to write them never changes a result.
    const stem = state.stem;
    trace = await state.context.tracing.stop({ path: join(captures, `${stem}.trace.zip`) }).then(() => `${stem}.trace.zip`, () => undefined);
    const clip = state.page?.video();
    await state.context.close().catch(() => {});
    video = await clip?.saveAs(join(captures, `${stem}.webm`)).then(() => `${stem}.webm`, () => undefined);
    await rm(join(captures, `.video-${stem}`), { recursive: true, force: true }).catch(() => {});
  } else await state.context?.close().catch(() => {});
  results.push({ file, name, passed: failures.length === 0, failures, browser: state.page !== null, errored, screenshot, steps: state.shots, video, trace, external: [...new Set(state.external)], observed: [...new Set(state.observed)] });
}
if (browserPromise) await browserPromise.then((b) => b.close(), () => {});
console.log(JSON.stringify({ journeyResults: results }));

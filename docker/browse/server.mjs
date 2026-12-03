// The agent browser's sidecar. It runs inside the factory-journey image (Playwright and a headless Chromium) as a copy of the stack's
// `journey` service: on the stack's internal network and on one more internal network that only the agent shares. It listens on port
// 9222 with no published port, and answers only requests that carry the per-run token.
//
// What it will not do, by construction: open a page on any origin that is not one of the stack's own TARGET_* addresses; run
// script supplied by the agent (the one script it evaluates is fixed in this file); download, upload, open popups, answer dialogs
// or use permissions. Every request the page makes to another origin is aborted and listed in `console`.
//
// What the agent sees here is never evidence. The verification plane runs and judges journeys itself, on exact commits.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const MAX_SNAPSHOT_CHARS = 20_000;
export const MAX_CONSOLE_ENTRIES = 50;
export const MAX_FILL_CHARS = 500;
export const MAX_SHOT_BYTES = 300 * 1024;
const MAX_BODY = 16 * 1024;
const ACTION_TIMEOUT = 8000;

/** A refusal is the agent's mistake or an attempt to leave the stack: it is answered with 400 and a plain reason, never a stack trace. */
export class Refusal extends Error {}

/** Same rule as the journey runner: plain-http services are reached as `<service>.localhost`, so a production build's Secure cookies work. */
export function browserHost(base) {
  const u = new URL(base);
  if (u.protocol !== 'http:' || u.hostname === 'localhost' || u.hostname.endsWith('.localhost') || /^[\d.]+$/.test(u.hostname)) return { base, rule: null };
  const alias = `${u.hostname}.localhost`;
  return { base: `http://${alias}:${u.port || 80}`, rule: `MAP ${alias} ${u.hostname}` };
}

export function resolverRules(env) {
  const rules = Object.entries(env).filter(([k]) => k.startsWith('TARGET_')).map(([, v]) => browserHost(v ?? '').rule).filter(Boolean);
  return rules.length ? [`--host-resolver-rules=${rules.join(',')}`] : [];
}

/** Every origin the stack serves, as the browser sees it (the `.localhost` alias) and as the container does. */
export function allowedOrigins(env) {
  const out = new Set();
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith('TARGET_') || !v) continue;
    try {
      out.add(new URL(v).origin);
      out.add(new URL(browserHost(v).base).origin);
    } catch {
      /* not a URL */
    }
  }
  return out;
}

/** The origin `open` is relative to: the stack target named in BROWSE_TARGET, as the browser reaches it. */
export function primaryOrigin(env) {
  const name = (env.BROWSE_TARGET ?? '').replace(/-/g, '_');
  const base = env[`TARGET_${name}`];
  if (!base) throw new Error(`BROWSE_TARGET "${env.BROWSE_TARGET}" is not a stack target`);
  return new URL(browserHost(base).base).origin;
}

/** A path on the stack's own origin, or a refusal. The only thing `open` accepts. */
export function resolveOpenPath(path, origin) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 500) throw new Refusal('open needs a path such as /orders (at most 500 characters)');
  if (!path.startsWith('/') || path.startsWith('//')) throw new Refusal('open takes a path on the stack, starting with a single /; other hosts are not reachable');
  // eslint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(path)) throw new Refusal('that path has characters that are not allowed');
  const url = new URL(path, origin);
  if (url.origin !== new URL(origin).origin) throw new Refusal('that address is not on the stack');
  return url.toString();
}

/** Whether a request the page makes may go out. Everything else is aborted. */
export function isAllowedRequestUrl(url, origins) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return origins.has(u.origin);
  } catch {
    return false;
  }
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
/** Pages can show addresses; none goes back to the agent, which may copy text into a plan. */
export function redact(text) {
  return String(text).replace(EMAIL, '[email removed]');
}

export function capText(text, max = MAX_SNAPSHOT_CHARS) {
  const s = String(text);
  return s.length <= max ? s : `${s.slice(0, max)}\n[cut: the page text is longer than ${max} characters; open a narrower page or act and snapshot again]`;
}

export function authorized(header, token) {
  if (typeof header !== 'string' || typeof token !== 'string' || token.length < 16) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const path1 = (url) => {
  try {
    const u = new URL(url);
    return u.pathname + (u.search ? '?…' : '');
  } catch {
    return String(url).slice(0, 80);
  }
};
export { path1 as pathOf };

/** The agent's console: at most MAX_CONSOLE_ENTRIES recent entries, one line each, addresses of other origins shown as a host only. */
export class ConsoleLog {
  constructor(origins) {
    this.origins = origins;
    this.entries = [];
  }
  add(kind, text) {
    const line = redact(`${kind}: ${String(text).replace(/\s+/g, ' ').slice(0, 300)}`);
    this.entries.push(line);
    if (this.entries.length > MAX_CONSOLE_ENTRIES * 2) this.entries.splice(0, this.entries.length - MAX_CONSOLE_ENTRIES);
  }
  blocked(url) {
    let host = 'an unknown address';
    try {
      host = new URL(url).host;
    } catch {
      /* keep the default */
    }
    this.add('blocked', `a request to ${host} was refused (only the stack's own addresses are reachable)`);
  }
  recent() {
    return this.entries.slice(-MAX_CONSOLE_ENTRIES);
  }
}

/**
 * The HTTP API. `driver` does the browser work; this layer owns the rules: the token, the body size, the one allowed origin, the
 * caps. Requests are handled one at a time.
 */
export function createApp(driver, { token, origin, onAction = () => {} }) {
  let chain = Promise.resolve();
  const respond = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  };
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let size = 0;
      let tooBig = false;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        // Read and drop the rest, so the answer can still be delivered; nothing past the cap is kept.
        if (size > MAX_BODY) {
          tooBig = true;
          chunks.length = 0;
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (tooBig) return reject(new Refusal('the request body is too large'));
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
        } catch {
          reject(new Refusal('the request body is not JSON'));
        }
      });
      req.on('error', reject);
    });

  const handlers = {
    'POST /open': async (b) => driver.open(resolveOpenPath(b.path, origin)),
    'POST /snapshot': async () => ({ text: capText(redact(await driver.snapshot())) }),
    'POST /click': async (b) => driver.click(ref(b.ref)),
    'POST /fill': async (b) => {
      if (typeof b.text !== 'string') throw new Refusal('fill needs text');
      if (b.text.length > MAX_FILL_CHARS) throw new Refusal(`fill text is limited to ${MAX_FILL_CHARS} characters`);
      return driver.fill(ref(b.ref), b.text);
    },
    'POST /screenshot': async () => {
      const jpeg = await driver.screenshot();
      if (jpeg.length > MAX_SHOT_BYTES) throw new Refusal(`the screenshot is over ${MAX_SHOT_BYTES} bytes even when compressed; open a simpler page`);
      return { jpeg: jpeg.toString('base64'), bytes: jpeg.length };
    },
    'GET /console': async () => ({ entries: driver.console() }),
    'POST /close': async () => driver.close(),
  };

  return createServer((req, res) => {
    const key = `${req.method} ${new URL(req.url ?? '/', 'http://x').pathname}`;
    // A health probe from inside the container needs no token and says nothing.
    if (key === 'GET /health') return respond(res, 200, { ok: true });
    if (!authorized(req.headers['x-browse-token'], token)) return respond(res, 401, { ok: false, error: 'missing or wrong token' });
    const handler = handlers[key];
    if (!handler) return respond(res, 404, { ok: false, error: 'unknown request' });
    chain = chain.then(async () => {
      try {
        const body = req.method === 'POST' ? await readBody(req) : {};
        onAction(key);
        respond(res, 200, { ok: true, ...(await handler(body)) });
      } catch (err) {
        if (err instanceof Refusal) respond(res, 400, { ok: false, error: err.message });
        else respond(res, 500, { ok: false, error: String(err?.message ?? err).split('\n')[0].slice(0, 300) });
      }
    });
  });
}

function ref(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 5000) throw new Refusal('ref must be a number from the latest snapshot');
  return n;
}

/** Runs in the page. Fixed code, never built from anything the agent sends. Marks interactive elements and returns text. */
function pageSnapshot() {
  document.querySelectorAll('[data-browse-ref]').forEach((e) => e.removeAttribute('data-browse-ref'));
  const lines = [];
  let line = '';
  let n = 0;
  const flush = () => {
    const t = line.replace(/\s+/g, ' ').trim();
    if (t) lines.push(t);
    line = '';
  };
  const visible = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden') return false;
    const r = el.getClientRects();
    return r.length > 0 && r[0].width > 0 && r[0].height > 0;
  };
  const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=switch]';
  const label = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria;
    if (el.labels && el.labels[0]) return el.labels[0].innerText;
    const t = (el.innerText || '').trim();
    if (t) return t.slice(0, 80);
    return el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('id') || el.getAttribute('value') || '';
  };
  const describe = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' || tag === 'summary' ? 'button' : tag === 'select' ? 'select' : tag === 'textarea' ? 'textbox' : el.type === 'checkbox' ? 'checkbox' : el.type === 'radio' ? 'radio' : el.type === 'submit' || el.type === 'button' ? 'button' : 'textbox');
    let extra = '';
    if (tag === 'a') {
      try {
        const u = new URL(el.href);
        extra = ` -> ${u.pathname}${u.search ? '?…' : ''}`;
      } catch {
        /* no href */
      }
    }
    if (role === 'textbox' || tag === 'textarea') extra += el.type === 'password' ? ' value="(hidden)"' : el.value ? ` value="${String(el.value).slice(0, 60)}"` : ' (empty)';
    if (tag === 'select') extra += ` selected="${el.selectedOptions[0] ? el.selectedOptions[0].text : ''}" options=[${[...el.options].slice(0, 10).map((o) => o.text).join(' | ')}]`;
    if (el.type === 'checkbox' || el.type === 'radio') extra += el.checked ? ' (checked)' : ' (not checked)';
    if (el.disabled) extra += ' (disabled)';
    return `[${++n}] ${role} "${label(el).replace(/\s+/g, ' ').slice(0, 80)}"${extra}`;
  };
  const BLOCK = new Set(['DIV', 'P', 'LI', 'UL', 'OL', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'NAV', 'MAIN', 'TABLE', 'TR', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'ASIDE', 'DL', 'DT', 'DD', 'FIELDSET', 'BR']);
  const walk = (node) => {
    if (node.nodeType === 3) {
      line += ` ${node.nodeValue}`;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'HEAD'].includes(el.tagName.toUpperCase())) return;
    if (!visible(el)) return;
    if (el.matches(INTERACTIVE)) {
      flush();
      const text = describe(el);
      el.setAttribute('data-browse-ref', String(n));
      lines.push(text);
      return;
    }
    const block = BLOCK.has(el.tagName);
    if (block) flush();
    if (/^H[1-6]$/.test(el.tagName)) line += `${'#'.repeat(Number(el.tagName[1]))} `;
    if (el.tagName === 'LI') line += '- ';
    for (const c of el.childNodes) walk(c);
    if (block) flush();
  };
  walk(document.body);
  flush();
  return `${location.pathname}${location.search ? '?…' : ''}  title: ${document.title}\n${lines.join('\n')}`;
}

/** The Playwright-backed driver. Created once; the page is made on first use. */
export async function playwrightDriver(env) {
  const { chromium } = await import('playwright-core');
  const origins = allowedOrigins(env);
  const log = new ConsoleLog(origins);
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', ...resolverRules(env)] });
  let context = null;
  let page = null;
  const ensure = async () => {
    if (page) return page;
    context = await browser.newContext({ viewport: { width: 1100, height: 800 }, acceptDownloads: false, serviceWorkers: 'block', permissions: [] });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (isAllowedRequestUrl(url, origins)) return route.continue();
      log.blocked(url);
      return route.abort('blockedbyclient');
    });
    page = await context.newPage();
    page.on('console', (m) => (m.type() === 'error' || m.type() === 'warning') && log.add(`console ${m.type()}`, m.text()));
    page.on('pageerror', (e) => log.add('page error', e.message));
    page.on('requestfailed', (r) => isAllowedRequestUrl(r.url(), origins) && log.add('request failed', `${r.method()} ${path1(r.url())} (${r.failure()?.errorText ?? 'failed'})`));
    page.on('response', (r) => r.status() >= 400 && isAllowedRequestUrl(r.url(), origins) && log.add('HTTP', `${r.status()} ${r.request().method()} ${path1(r.url())}`));
    page.on('popup', (p) => void p.close().catch(() => {}));
    page.on('dialog', (d) => void d.dismiss().catch(() => {}));
    page.on('download', (d) => void d.cancel().catch(() => {}));
    return page;
  };
  const settle = async (p) => {
    await p.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
    await p.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  };
  const where = async (p) => ({ path: path1(p.url()), title: await p.title().catch(() => '') });
  const target = async (n) => {
    const p = await ensure();
    const loc = p.locator(`[data-browse-ref="${n}"]`);
    if ((await loc.count()) !== 1) throw new Refusal(`ref ${n} is not on the page; take a new snapshot`);
    return { p, loc };
  };
  return {
    async open(url) {
      const p = await ensure();
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch((e) => {
        throw new Refusal(`could not open that page: ${String(e.message).split('\n')[0].slice(0, 160)}`);
      });
      await settle(p);
      return where(p);
    },
    async snapshot() {
      const p = await ensure();
      if (p.url() === 'about:blank') throw new Refusal('nothing is open yet: use open first');
      return p.evaluate(pageSnapshot);
    },
    async click(n) {
      const { p, loc } = await target(n);
      await loc.click({ timeout: ACTION_TIMEOUT, noWaitAfter: false }).catch((e) => {
        throw new Refusal(`could not click ref ${n}: ${String(e.message).split('\n')[0].slice(0, 160)}`);
      });
      await settle(p);
      return where(p);
    },
    async fill(n, text) {
      const { p, loc } = await target(n);
      const tag = await loc.evaluate((e) => e.tagName.toLowerCase());
      if (tag === 'select') await loc.selectOption({ label: text }, { timeout: ACTION_TIMEOUT });
      else if (tag === 'input' || tag === 'textarea') await loc.fill(text, { timeout: ACTION_TIMEOUT });
      else throw new Refusal(`ref ${n} is not a field you can fill`);
      await settle(p);
      return where(p);
    },
    async screenshot() {
      const p = await ensure();
      if (p.url() === 'about:blank') throw new Refusal('nothing is open yet: use open first');
      for (const quality of [60, 40, 25]) {
        const jpeg = await p.screenshot({ type: 'jpeg', quality, fullPage: false });
        if (jpeg.length <= MAX_SHOT_BYTES) return jpeg;
      }
      return p.screenshot({ type: 'jpeg', quality: 15, fullPage: false });
    },
    console: () => log.recent(),
    async close() {
      if (context) await context.close().catch(() => {});
      context = null;
      page = null;
      return {};
    },
  };
}

async function main() {
  const env = process.env;
  const token = env.BROWSE_TOKEN ?? '';
  if (token.length < 16) throw new Error('BROWSE_TOKEN is missing or too short');
  const origin = primaryOrigin(env);
  const driver = await playwrightDriver(env);
  const app = createApp(driver, { token, origin });
  app.listen(9222, '0.0.0.0', () => console.log(`browse sidecar ready for ${origin}`));
  // Last line of defence if the host never tears it down.
  setTimeout(() => process.exit(0), Number(env.BROWSE_LIFETIME_MS || 3_600_000)).unref();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(String(err?.message ?? err));
    process.exit(1);
  });
}

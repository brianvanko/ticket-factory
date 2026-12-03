// Renders Storybook stories from a built, static Storybook and saves one PNG per shot. Prints one JSON line.
// Usage: node shoot.mjs <site dir> <out dir> <spec.json>
//   spec.json: { "shots": [{ "name": "card", "story": "components-pricingcard--default", "width": 1280, "height": 800, "scale": 1 }] }
// Runs with no network: the site is served from inside this container on 127.0.0.1.
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';

const [site, out, specFile] = process.argv.slice(2);
const spec = JSON.parse(readFileSync(specFile, 'utf8'));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff': 'font/woff', '.woff2': 'font/woff2', '.map': 'application/json' };
const root = resolve(site);

const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = join(root, path);
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}`;

const results = [];
const { chromium } = await import('playwright-core');
const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
try {
  for (const shot of spec.shots) {
    const r = { name: shot.name, story: shot.story, ok: false };
    results.push(r);
    const context = await browser.newContext({ viewport: { width: shot.width, height: shot.height }, deviceScaleFactor: shot.scale ?? 1, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e.message).split('\n')[0].slice(0, 200)));
    try {
      // Anything outside the container is refused: a story cannot reach out, and a missing font falls back the same way every time.
      await page.route((url) => !url.href.startsWith(base), (route) => route.abort());
      await page.goto(`${base}/iframe.html?id=${encodeURIComponent(shot.story)}&viewMode=story`, { waitUntil: 'load', timeout: 30000 });
      const sel = '#storybook-root, #root';
      // Wait for either a rendered story or Storybook's own error page. An id that does not exist renders the error page,
      // which must not be mistaken for the design.
      await page.waitForFunction((s) => {
        const el = document.querySelector(s);
        const err = document.body.classList.contains('sb-show-errordisplay') || document.body.classList.contains('sb-show-nopreview');
        return err || (el && el.children.length > 0);
      }, sel, { timeout: 20000 });
      const broken = await page.evaluate(() => document.body.classList.contains('sb-show-errordisplay') || document.body.classList.contains('sb-show-nopreview'));
      if (broken) throw new Error('the story did not render (Storybook shows an error for this id)');
      await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}' });
      await page.evaluate(() => document.fonts?.ready);
      await page.waitForTimeout(150);
      const target = shot.fullPage ? null : await page.$('#storybook-root > *, #root > *');
      const buf = target ? await target.screenshot() : await page.screenshot({ fullPage: true });
      writeFileSync(join(out, `${shot.name}.png`), buf);
      r.ok = true;
      if (errors.length) r.pageErrors = errors.slice(0, 3);
    } catch (err) {
      r.error = String(err?.message ?? err).split('\n')[0].slice(0, 300);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
console.log(JSON.stringify({ results }));

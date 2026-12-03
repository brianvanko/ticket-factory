// Reverse proxy to the model API. It holds the API key; agent containers do not.
//
// What it does, so a compromised agent cannot use the key for anything but the work:
//  - forwards only POST /v1/messages, POST /v1/messages/count_tokens and GET /v1/models (anything else: 403);
//  - replaces whatever key the caller sends;
//  - with TOKEN_SECRET set, accepts only a run token (factory-run.<ticket>.<expiry>.<hmac>) in place of a key, and meters and
//    caps spend per ticket (MAX_TICKET_USD), so one ticket's agent cannot spend another's budget and a leaked token expires;
//  - caps a request body at MAX_BODY_BYTES and the number of requests per hour at MAX_REQUESTS_PER_HOUR;
//  - RESERVES the worst-case cost of a request before forwarding it (the input estimated from the body, plus max_tokens
//    at the output price) against the day's cap and the ticket's cap, in one synchronous step, so requests that arrive
//    together cannot all be admitted against the same remaining balance. When the response completes the reservation is
//    replaced by the real cost, counted from the tokens in the response (JSON or event stream) at MODEL_PRICES; a request
//    that fails upstream releases it, and one the caller abandons mid-stream is charged in full. A request is refused
//    with 429 when its reservation does not fit. The orchestrator's own budget checks still apply; this one holds even if
//    an agent bypasses Claude Code and calls the API directly;
//  - with LEDGER_FILE set, keeps its totals (the day's spend, each ticket's spend, requests in flight) in that file,
//    written atomically, so a restart or a recreated container does not forget what was spent. Requests that were in
//    flight when it stopped are charged at their reservation on the next start. Ticket totals survive the day rolling over
//    (a ticket's budget is for the ticket, not the day); entries untouched for 30 days are dropped.
// GET /healthz and GET /_usage (spend so far, no secrets) are open to the agents' network.
//
// PROVIDER=bedrock turns the same proxy into a front for Amazon Bedrock. Everything above still holds: run tokens, per-ticket and
// daily caps, reservations, the ledger. What changes is the upstream. Claude Code, started with CLAUDE_CODE_USE_BEDROCK=1 and
// ANTHROPIC_BEDROCK_BASE_URL pointing here, sends its run token as a bearer token (AWS_BEARER_TOKEN_BEDROCK) to:
//  - POST /model/<id>/invoke and POST /model/<id>/invoke-with-response-stream, only for the ids in BEDROCK_MODEL_NAMES
//    (the models the factory is configured to use; any other id is 403, so a caller cannot reach a dearer model);
//  - GET /inference-profiles, which Claude Code asks for at start; answered here with an empty list, nothing is forwarded.
// The proxy drops the caller's headers, keeps content-type, accept and x-amzn-bedrock-*, and sends the request to
// bedrock-runtime.<BEDROCK_REGION>.amazonaws.com with either the Bedrock API key (AWS_BEARER_TOKEN_BEDROCK in this container's
// environment, sent as a bearer token) or an AWS Signature Version 4 made from the credentials in AWS_CREDENTIALS_FILE, which
// the host rewrites before they expire and which only this container mounts. Streaming responses pass through byte for byte;
// token counts are read from a copy of the event stream (each frame carries the model's own event, base64 encoded).
// Plain Node, no dependencies. In tests, UPSTREAM_PROTOCOL=http and UPSTREAM_PORT point it at a fake upstream.
import http from 'node:http';
import https from 'node:https';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const PROVIDER = process.env.PROVIDER === 'bedrock' ? 'bedrock' : 'anthropic';
const BEDROCK_REGION = process.env.BEDROCK_REGION ?? '';
let BEDROCK_NAMES = {};
try {
  BEDROCK_NAMES = JSON.parse(process.env.BEDROCK_MODEL_NAMES ?? '{}');
} catch {
  BEDROCK_NAMES = {};
}
const BEDROCK_BEARER = process.env.AWS_BEARER_TOKEN_BEDROCK ?? '';
const AWS_CREDENTIALS_FILE = process.env.AWS_CREDENTIALS_FILE ?? '';
// Loaded only for Bedrock, so the Anthropic path needs no extra file in the container.
const signRequest = PROVIDER === 'bedrock' ? (await import('./sigv4.mjs')).signRequest : null;
const BEDROCK_INVOKE = /^\/model\/([^/?]+)\/(invoke|invoke-with-response-stream)(\?.*)?$/;
const BEDROCK_PROFILES = /^\/inference-profiles(\?.*)?$/;

const KEY = process.env.ANTHROPIC_API_KEY ?? '';
const UPSTREAM = process.env.MODEL_API_HOST ?? (PROVIDER === 'bedrock' ? `bedrock-runtime.${BEDROCK_REGION}.amazonaws.com` : 'api.anthropic.com');
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT ?? 443);
const lib = process.env.UPSTREAM_PROTOCOL === 'http' ? http : https;
const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY = Number(process.env.MAX_BODY_BYTES ?? 24 * 1024 * 1024);
const MAX_PER_HOUR = Number(process.env.MAX_REQUESTS_PER_HOUR ?? 3000);
const MAX_DAILY_USD = Number(process.env.MAX_DAILY_USD ?? Infinity);
const MAX_TICKET_USD = Number(process.env.MAX_TICKET_USD ?? Infinity);
const TOKEN_SECRET = process.env.TOKEN_SECRET ?? '';
const LEDGER_FILE = process.env.LEDGER_FILE ?? '';
const TICKET_KEEP_MS = 30 * 24 * 3_600_000;
/** When a request names no usable max_tokens, assume this much output. */
const DEFAULT_MAX_TOKENS = 64_000;
const MAX_MAX_TOKENS = 200_000;

/** The ticket a valid, unexpired run token names; null for anything else. */
function ticketOf(req) {
  const raw = String(req.headers['x-api-key'] ?? '') || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  const [prefix, enc, exp, mac] = raw.split('.');
  if (prefix !== 'factory-run' || !enc || !exp || !mac) return null;
  const ticket = Buffer.from(enc, 'base64url').toString('utf8');
  const expiry = Number(exp);
  if (!Number.isFinite(expiry) || expiry < Date.now()) return null;
  const want = createHmac('sha256', TOKEN_SECRET).update(`${ticket}.${expiry}`).digest();
  const got = Buffer.from(mac, 'hex');
  return got.length === want.length && timingSafeEqual(got, want) ? ticket : null;
}
let PRICES = {};
try {
  PRICES = JSON.parse(process.env.MODEL_PRICES ?? '{}');
} catch {
  PRICES = {};
}

const ALLOWED =
  PROVIDER === 'bedrock'
    ? [
        ['POST', BEDROCK_INVOKE],
        ['GET', BEDROCK_PROFILES],
      ]
    : [
        ['POST', /^\/v1\/messages(\?.*)?$/],
        ['POST', /^\/v1\/messages\/count_tokens(\?.*)?$/],
        ['GET', /^\/v1\/models(\/[A-Za-z0-9._:-]+)?(\?.*)?$/],
      ];

/** The Bedrock model id in a request path, decoded; null when the path is not an invoke path or the id is malformed. */
function bedrockTarget(url) {
  const m = BEDROCK_INVOKE.exec(url);
  if (!m) return null;
  try {
    return { id: decodeURIComponent(m[1]), action: m[2], query: m[3] ?? '' };
  } catch {
    return null;
  }
}

/** AWS credentials the host wrote for this container, or null when missing, unreadable or about to expire. Read on every request, so a refresh needs no restart. */
function awsCredentials() {
  if (!AWS_CREDENTIALS_FILE) return null;
  try {
    const c = JSON.parse(readFileSync(AWS_CREDENTIALS_FILE, 'utf8'));
    if (!c.accessKeyId || !c.secretAccessKey) return null;
    if (c.expiresAt && Number(c.expiresAt) - Date.now() < 30_000) return null;
    return { accessKeyId: String(c.accessKeyId), secretAccessKey: String(c.secretAccessKey), ...(c.sessionToken ? { sessionToken: String(c.sessionToken) } : {}) };
  } catch {
    return null;
  }
}

/**
 * Reads a Bedrock event stream. Each frame is: total length, headers length, a checksum, headers, payload, a checksum. The payload
 * is JSON with the model's own event base64 encoded in "bytes". Returns the decoded event text from the frames that are complete;
 * a partial frame waits for the next chunk. This copy is only for counting tokens: the response itself is passed on untouched.
 */
function eventStreamDecoder() {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      buf = Buffer.concat([buf, chunk]);
      let text = '';
      while (buf.length >= 16) {
        const total = buf.readUInt32BE(0);
        if (total < 16 || total > 16 * 1024 * 1024) {
          buf = Buffer.alloc(0);
          break;
        }
        if (buf.length < total) break;
        const payload = buf.subarray(12 + buf.readUInt32BE(4), total - 4);
        try {
          const j = JSON.parse(payload.toString('utf8'));
          text += (typeof j.bytes === 'string' ? Buffer.from(j.bytes, 'base64').toString('utf8') : payload.toString('utf8')) + '\n';
        } catch {
          // not JSON: nothing to count in this frame
        }
        buf = buf.subarray(total);
      }
      return text;
    },
  };
}

const fresh = () => ({ day: today(), usd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, requests: 0 });
const state = { ...fresh(), hour: [], tickets: {}, inflight: {} };
function today() {
  return new Date().toISOString().slice(0, 10);
}
function roll() {
  // The day's totals start again at midnight UTC. A ticket's total does not: its budget is for the ticket.
  if (state.day !== today()) Object.assign(state, fresh());
  const cutoff = Date.now() - 3_600_000;
  while (state.hour.length && state.hour[0] < cutoff) state.hour.shift();
}

/** Writes the ledger atomically: a temporary file in the same folder, then a rename. */
function persist() {
  if (!LEDGER_FILE) return;
  const data = JSON.stringify({ day: state.day, usd: state.usd, tokens: state.tokens, requests: state.requests, tickets: state.tickets, inflight: state.inflight });
  const tmp = `${LEDGER_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o644 });
  renameSync(tmp, LEDGER_FILE);
}

/** Loads the ledger from an earlier run, charging what was in flight when it stopped, and proves the file can be written. */
function load() {
  if (!LEDGER_FILE) return;
  mkdirSync(dirname(LEDGER_FILE), { recursive: true });
  if (existsSync(LEDGER_FILE)) {
    let saved;
    try {
      saved = JSON.parse(readFileSync(LEDGER_FILE, 'utf8'));
    } catch (err) {
      // An unreadable ledger must not silently become an empty one: that would hand back the day's budget.
      console.error(`model proxy: the ledger ${LEDGER_FILE} is unreadable (${err.message}); refusing to start`);
      process.exit(1);
    }
    if (saved.day === today()) Object.assign(state, { day: saved.day, usd: Number(saved.usd) || 0, tokens: { ...state.tokens, ...saved.tokens }, requests: Number(saved.requests) || 0 });
    for (const [t, v] of Object.entries(saved.tickets ?? {})) if (v && Date.now() - Number(v.at) < TICKET_KEEP_MS) state.tickets[t] = { usd: Number(v.usd) || 0, at: Number(v.at) || Date.now() };
    for (const r of Object.values(saved.inflight ?? {})) {
      const usd = Number(r.usd) || 0;
      if (saved.day === today()) state.usd += usd;
      if (r.ticket) chargeTicket(r.ticket, usd);
    }
  }
  try {
    persist();
  } catch (err) {
    console.error(`model proxy: cannot write the ledger ${LEDGER_FILE} (${err.message}); refusing to start`);
    process.exit(1);
  }
}
function chargeTicket(ticket, usd) {
  const cur = state.tickets[ticket] ?? { usd: 0, at: 0 };
  state.tickets[ticket] = { usd: cur.usd + usd, at: Date.now() };
}
const ticketUsd = (ticket) => state.tickets[ticket]?.usd ?? 0;

// Reservations of requests in flight, by id; also persisted, so a crash cannot lose them.
let seq = 0;
const reservedUsd = () => Object.values(state.inflight).reduce((n, r) => n + r.usd, 0);
const reservedFor = (ticket) => Object.values(state.inflight).reduce((n, r) => n + (r.ticket === ticket ? r.usd : 0), 0);

/** Prices for a model; an unknown model costs as much as the most expensive one listed, never nothing. */
function priceOf(model) {
  if (PRICES[model]) return PRICES[model];
  const all = Object.values(PRICES);
  if (all.length === 0) return { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
  return all.reduce((a, b) => (b.output > a.output ? b : a));
}

function costOf(model, n) {
  const p = priceOf(model);
  return (n.input * p.input + n.output * p.output + n.cacheRead * p.cacheRead + n.cacheWrite * p.cacheWrite) / 1e6;
}

/** The most a request could cost: its input as estimated from the body, plus max_tokens of output. */
function reservationFor(model, body) {
  let max = DEFAULT_MAX_TOKENS;
  let text = '';
  try {
    text = body.toString('utf8');
    const m = Number(JSON.parse(text).max_tokens);
    if (Number.isFinite(m) && m > 0) max = Math.min(Math.floor(m), MAX_MAX_TOKENS);
  } catch {
    // not JSON: reserved at the default
  }
  // Roughly three characters a token is a high estimate for text. Long base64 runs (images) are not text: an image costs a
  // few thousand tokens however many bytes it takes to send.
  let chars = text.length;
  let extra = 0;
  for (const run of text.matchAll(/[A-Za-z0-9+/=]{2000,}/g)) {
    chars -= run[0].length;
    extra += 6000;
  }
  const inputTokens = Math.ceil(chars / 3) + extra;
  const p = priceOf(model);
  // Input may be priced as a cache write, which costs more than plain input.
  return (inputTokens * Math.max(p.input, p.cacheWrite) + max * p.output) / 1e6;
}

/** Replaces a reservation with what was really spent (0 to release it). */
function settle(id, ticket, usd, tokens) {
  delete state.inflight[id];
  state.usd += usd;
  if (tokens) {
    state.tokens.input += tokens.input;
    state.tokens.output += tokens.output;
    state.tokens.cacheRead += tokens.cacheRead;
    state.tokens.cacheWrite += tokens.cacheWrite;
  }
  if (ticket) chargeTicket(ticket, usd);
  try {
    persist();
  } catch (err) {
    console.error(`model proxy: could not write the ledger: ${err.message}`);
  }
}

const USAGE_PATTERNS = {
  input: /"input_tokens"\s*:\s*(\d+)/g,
  output: /"output_tokens"\s*:\s*(\d+)/g,
  cacheRead: /"cache_read_input_tokens"\s*:\s*(\d+)/g,
  cacheWrite: /"cache_creation_input_tokens"\s*:\s*(\d+)/g,
};
// Bedrock also reports its own counts in the last event. They are used only when the model's own usage block gave nothing.
const BEDROCK_PATTERNS = {
  input: /"inputTokenCount"\s*:\s*(\d+)/g,
  output: /"outputTokenCount"\s*:\s*(\d+)/g,
  cacheRead: /"cacheReadInputTokenCount"\s*:\s*(\d+)/g,
  cacheWrite: /"cacheWriteInputTokenCount"\s*:\s*(\d+)/g,
};
// The longest text a count can span, with room for spaces. A count split across two network chunks is found because this much of
// the previous chunk is scanned again.
const USAGE_CARRY = 256;

/**
 * Reads token counts from a response as it streams, with no limit on its length: message_start carries the input and every
 * message_delta the output so far, and the last event is the one that matters. Keeps the largest value seen per field and only a
 * short tail of the text, so a very long answer is neither stored nor missed.
 */
function usageScanner() {
  const out = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const alt = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let tail = '';
  return {
    push(chunk) {
      const text = tail + chunk;
      for (const [counts, patterns] of [[out, USAGE_PATTERNS], [alt, BEDROCK_PATTERNS]]) {
        for (const [field, re] of Object.entries(patterns)) {
          re.lastIndex = 0;
          for (const m of text.matchAll(re)) counts[field] = Math.max(counts[field], Number(m[1]));
        }
      }
      tail = text.slice(-USAGE_CARRY);
    },
    result: () => (out.input === 0 && out.output === 0 ? { ...alt } : { ...out }),
  };
}

load();

http
  .createServer((req, res) => {
    const reply = (status, text) => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(text);
    };
    roll();
    const url = req.url ?? '';
    if (url === '/healthz') return res.end('ok');
    if (url === '/_usage' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ day: state.day, usd: Number(state.usd.toFixed(4)), requests: state.requests, tokens: state.tokens, limitUsd: Number.isFinite(MAX_DAILY_USD) ? MAX_DAILY_USD : null, reservedUsd: Number(reservedUsd().toFixed(4)), inflight: Object.keys(state.inflight).length, tickets: Object.fromEntries(Object.entries(state.tickets).map(([k, v]) => [k, Number(v.usd.toFixed(4))])) }));
    }
    // Claude Code lists inference profiles at start. Nothing is forwarded and nothing is spent: an empty list, so it uses the ids it was given.
    if (PROVIDER === 'bedrock' && req.method === 'GET' && BEDROCK_PROFILES.test(url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{"inferenceProfileSummaries":[]}');
    }
    if (!ALLOWED.some(([method, re]) => req.method === method && re.test(url))) return reply(403, 'model proxy: only the model endpoints are allowed');
    const target = PROVIDER === 'bedrock' ? bedrockTarget(url) : null;
    if (PROVIDER === 'bedrock') {
      if (!target) return reply(403, 'model proxy: only the model endpoints are allowed');
      // Only the models the factory is configured to use. Any other id would be a model the budget was not planned for.
      if (!Object.hasOwn(BEDROCK_NAMES, target.id)) return reply(403, 'model proxy: that model id is not one the factory is configured to use');
    }
    let ticket = null;
    if (TOKEN_SECRET) {
      ticket = ticketOf(req);
      if (!ticket) return reply(401, 'model proxy: a valid run token is required');
      if (ticketUsd(ticket) + reservedFor(ticket) >= MAX_TICKET_USD) return reply(429, `model proxy: the budget of $${MAX_TICKET_USD} for this ticket is used up`);
    }
    if (state.usd + reservedUsd() >= MAX_DAILY_USD) return reply(429, `model proxy: the daily budget of $${MAX_DAILY_USD} is used up`);
    if (state.hour.length >= MAX_PER_HOUR) return reply(429, 'model proxy: too many requests this hour');

    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        tooBig = true;
        reply(413, 'model proxy: request too large');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return;
      const body = Buffer.concat(chunks);
      // Before anything is reserved: with no credentials to sign with, say so rather than send a request that will be refused.
      if (target && !BEDROCK_BEARER && !awsCredentials()) return reply(503, 'model proxy: no usable AWS credentials; the host writes them before each run (run factory doctor)');
      let model = '';
      if (target) {
        // A Bedrock body has no model field: the id is in the path. Priced under the factory's own name for it.
        model = BEDROCK_NAMES[target.id] ?? target.id;
      } else {
        try {
          model = String(JSON.parse(body.toString('utf8')).model ?? '');
        } catch {
          // not JSON: priced as the most expensive model
        }
      }
      // Reserve before anything awaits: Node runs this step to the end before another request is looked at, so requests that
      // arrive together are admitted one at a time against what is left. count_tokens and model listing cost nothing.
      const metered = req.method === 'POST' && (target ? true : /^\/v1\/messages(\?.*)?$/.test(url));
      const id = String(++seq);
      let hold = 0;
      if (metered) {
        hold = reservationFor(model, body);
        if (ticket && ticketUsd(ticket) + reservedFor(ticket) + hold > MAX_TICKET_USD) return reply(429, `model proxy: this request could cost up to $${hold.toFixed(2)}, which does not fit in the $${MAX_TICKET_USD} budget for this ticket`);
        if (state.usd + reservedUsd() + hold > MAX_DAILY_USD) return reply(429, `model proxy: this request could cost up to $${hold.toFixed(2)}, which does not fit in the daily budget of $${MAX_DAILY_USD}`);
        state.inflight[id] = { usd: hold, ticket };
        try {
          persist();
        } catch (err) {
          delete state.inflight[id];
          return reply(503, `model proxy: cannot write the ledger: ${err.message}`);
        }
      }
      state.requests++;
      state.hour.push(Date.now());
      let done = false;
      const finish = (usd, tokens) => {
        if (done) return;
        done = true;
        if (metered) settle(id, ticket, usd, tokens);
      };
      let headers;
      let upPath = url;
      if (target) {
        // Only what Bedrock needs from the caller. The caller's own authorization and every other header are dropped.
        const keep = {};
        for (const [k, v] of Object.entries(req.headers)) if (k === 'content-type' || k === 'accept' || k.startsWith('x-amzn-bedrock-')) keep[k] = String(v);
        // The id goes upstream encoded once (a colon is %3A, a slash in an ARN is %2F); the signature encodes it a second time.
        upPath = `/model/${encodeURIComponent(target.id)}/${target.action}${target.query}`;
        if (BEDROCK_BEARER) headers = { ...keep, host: UPSTREAM, authorization: `Bearer ${BEDROCK_BEARER}` };
        else headers = signRequest({ method: 'POST', host: UPSTREAM, path: upPath, headers: keep, body, region: BEDROCK_REGION, service: 'bedrock', credentials: awsCredentials() }).headers;
        headers['content-length'] = String(body.length);
        headers['accept-encoding'] = 'identity';
      } else {
        headers = { ...req.headers, host: UPSTREAM, 'x-api-key': KEY, 'content-length': String(body.length) };
        delete headers.authorization;
      }
      const upstream = lib.request({ host: UPSTREAM, port: UPSTREAM_PORT, method: req.method, path: upPath, headers }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        const scan = usageScanner();
        // A Bedrock answer is a binary event stream: decode its frames so the counts inside can be read.
        const stream = target && String(up.headers['content-type'] ?? '').includes('eventstream') ? eventStreamDecoder() : null;
        up.on('data', (c) => {
          res.write(c);
          // Read the counts as they pass, however long the response is.
          scan.push(stream ? stream.push(c) : c.toString('utf8'));
        });
        up.on('end', () => {
          res.end();
          if ((up.statusCode ?? 500) < 400) {
            const n = scan.result();
            finish(costOf(model, n), n);
          } else finish(0);
        });
      });
      // The caller went away before the response finished (at any point, even before the upstream answered): the request was
      // sent and may be billed, and the token count is incomplete, so the whole reservation is charged.
      res.on('close', () => {
        if (!res.writableFinished) {
          upstream.destroy();
          finish(hold);
        }
      });
      upstream.on('error', (err) => {
        // Nothing came back: release the reservation. Something did, then broke: charge it.
        const started = res.headersSent;
        if (!started) res.writeHead(502);
        res.end(`model proxy: upstream error: ${err.message}`);
        finish(started ? hold : 0);
      });
      upstream.end(body);
    });
  })
  .listen(PORT, '0.0.0.0', () => console.log(`model proxy listening on ${PORT} -> ${UPSTREAM}`));

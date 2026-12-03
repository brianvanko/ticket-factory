import { describe, expect, it } from 'vitest';
import { makeScrubber } from '../src/mcp/scrub.js';

// Every test string is built in pieces so this file holds no address, key or number in the shape of a real one.
const MAIL = ['jane', 'doe'].join('.') + '@' + ['corp', 'test'].join('.');
const GH = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const IP4 = [203, 0, 113, 7].join('.');
const IP6 = ['2001', 'db8', '85a3', '0', '0', '8a2e', '370', '7334'].join(':');
const PHONE = '+1 ' + ['415', '555', '0132'].join('-');
const TOKEN = 'tok_' + '9f8e7d6c5b4a39281706';

describe('each scrubber has a deliberately failing test string', () => {
  it('emails: always on, even when the entry lists nothing', () => {
    const r = makeScrubber([]).text(`reporter ${MAIL} saw it`);
    expect(r.ok).toBe(true);
    expect(r.text).toBe('reporter [email removed] saw it');
  });

  it('secrets: always on; a credential-shaped string is removed whole', () => {
    const s = makeScrubber([]);
    const r = s.text(`the header was ${GH}`);
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('ghp_');
    expect(s.counts.secrets).toBe(1);
  });

  it('ips: IPv4 and IPv6 addresses', () => {
    const r = makeScrubber(['ips']).text(`from ${IP4} and ${IP6}`);
    expect(r.text).toBe('from [ip removed] and [ip removed]');
    expect(makeScrubber([]).text(`from ${IP4}`).text).toContain(IP4); // only when listed
  });

  it('phones: international and national numbers', () => {
    expect(makeScrubber(['phones']).text(`call ${PHONE} now`).text).toBe('call [number removed] now');
    expect(makeScrubber(['phones']).text('item 42 of 100').text).toBe('item 42 of 100');
  });

  it('urlQuery: the query and fragment of a URL, where ids and tokens hide', () => {
    const r = makeScrubber(['urlQuery']).text('open https://app.example.invalid/page/12?session=abc123&user=7#frag then stop');
    expect(r.text).toBe('open https://app.example.invalid/page/12?[query removed] then stop');
  });

  it('the server\'s own token is removed wherever it appears', () => {
    const s = makeScrubber([], [TOKEN]);
    expect(s.text(`echo ${TOKEN} and ${TOKEN}`).text).toBe('echo [token] and [token]');
    expect(s.counts.token).toBe(2);
  });
});

describe('scrubbing a whole result', () => {
  it('goes through every string, nested values and object keys included', () => {
    const s = makeScrubber(['ips']);
    const r = s.deep({ [`user ${MAIL}`]: { list: [`ip ${IP4}`, { note: `mail ${MAIL}` }] }, n: 3, ok: true });
    expect(r.ok).toBe(true);
    const text = JSON.stringify(r.value);
    expect(text).not.toContain('@');
    expect(text).not.toContain(IP4);
    expect(text).toContain('"n":3');
  });

  it('fails closed on a value nested too deeply to walk', () => {
    let v: unknown = 'leaf';
    for (let i = 0; i < 30; i++) v = { a: v };
    expect(makeScrubber([]).deep(v).ok).toBe(false);
  });

  it('counts what it removed and never what it was', () => {
    const s = makeScrubber(['ips', 'phones']);
    s.text(`${MAIL} ${IP4} ${PHONE}`);
    expect(s.counts).toEqual({ emails: 1, ips: 1, phones: 1 });
    expect(JSON.stringify(s.counts)).not.toContain('@');
  });
});

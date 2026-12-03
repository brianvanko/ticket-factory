import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceNoiseRules } from '../src/profile/noise.js';
import { ProfileSchema } from '../src/profile/schema.js';
import { compareObserved, NoiseRuleSchema, splitObserved, type NoiseRule } from '../src/verify/browser-noise.js';

const ME_401: NoiseRule = { status: 401, url: '/api/me', why: 'the call that asks who is signed in, when nobody is' };
const UNKNOWN_404: NoiseRule = { status: 404, url: '/api/products/NOPE-1', why: 'a deliberately unknown item' };

const observed = [
  'HTTP 401 /api/me',
  'console error: Failed to load resource: the server responded with a status of 401 (Unauthorized)',
  'HTTP 404 /api/products/NOPE-1',
  'console error: Failed to load resource: the server responded with a status of 404 (Not Found)',
];

describe('browser errors the profile says are expected', () => {
  it('flags everything when there are no rules', () => {
    expect(splitObserved(observed, [])).toEqual({ expected: [], unexpected: observed });
  });

  it('treats the listed error and the browser\'s own console line for it as expected, and nothing else', () => {
    const r = splitObserved(observed, [ME_401]);
    expect(r.expected).toEqual(['HTTP 401 /api/me', 'console error: Failed to load resource: the server responded with a status of 401 (Unauthorized)']);
    expect(r.unexpected).toEqual(['HTTP 404 /api/products/NOPE-1', 'console error: Failed to load resource: the server responded with a status of 404 (Not Found)']);
    expect(splitObserved(observed, [ME_401, UNKNOWN_404]).unexpected).toEqual([]);
  });

  it('keeps the console line flagged when another URL also returned that status and was not listed', () => {
    const r = splitObserved(['HTTP 401 /api/me', 'HTTP 401 /api/orders', 'console error: Failed to load resource: the server responded with a status of 401 (Unauthorized)'], [ME_401]);
    expect(r.expected).toEqual(['HTTP 401 /api/me']);
    expect(r.unexpected).toContain('HTTP 401 /api/orders');
    expect(r.unexpected).toContain('console error: Failed to load resource: the server responded with a status of 401 (Unauthorized)');
  });

  it('does not match a different status on the same URL', () => {
    const r = splitObserved(['HTTP 500 /api/me'], [ME_401]);
    expect(r.unexpected).toEqual(['HTTP 500 /api/me']);
  });

  it('matches by text, without regard to case, for messages that carry no status', () => {
    const rule: NoiseRule = { text: 'favicon', why: 'the app has no favicon' };
    expect(splitObserved(['console error: Failed to load Favicon.ico', 'console error: boom'], [rule])).toEqual({ expected: ['console error: Failed to load Favicon.ico'], unexpected: ['console error: boom'] });
  });

  it('needs at least one of status, url or text, and a reason', () => {
    expect(NoiseRuleSchema.safeParse({ why: 'nothing to match' }).success).toBe(false);
    expect(NoiseRuleSchema.safeParse({ status: 401 }).success).toBe(false);
    expect(NoiseRuleSchema.safeParse({ status: 401, why: 'ok' }).success).toBe(true);
    expect(NoiseRuleSchema.safeParse({ status: 401, why: 'ok', extra: 1 }).success).toBe(false);
  });
});

describe('what is new in this change', () => {
  it('separates what the candidate shows from what the base already showed', () => {
    expect(compareObserved(['HTTP 404 /'], ['HTTP 404 /', 'HTTP 500 /api/x'])).toEqual({ newInThisChange: ['HTTP 500 /api/x'], alreadyOnBase: ['HTTP 404 /'] });
    expect(compareObserved([], ['a'])).toEqual({ newInThisChange: ['a'], alreadyOnBase: [] });
  });
});

describe('the profile field', () => {
  const profile = {
    repo: 'shop',
    launch: { command: 'up' },
    ready: { command: 'curl x' },
    doctor: 'curl y',
    teardown: 'down',
    isolation: { parallelSafe: true },
  };

  it('defaults to no rules, and accepts a list', () => {
    expect(ProfileSchema.parse(profile).knownBrowserNoise).toEqual([]);
    expect(ProfileSchema.parse({ ...profile, knownBrowserNoise: [ME_401] }).knownBrowserNoise).toEqual([ME_401]);
    expect(ProfileSchema.safeParse({ ...profile, knownBrowserNoise: [{ why: 'no matcher' }] }).success).toBe(false);
  });

  it('is read from every repo\'s profile in the workspace, and an unreadable one adds nothing', () => {
    const root = mkdtempSync(join(tmpdir(), 'noise-'));
    const put = (repo: string, text: string): void => {
      mkdirSync(join(root, 'verification', 'profiles', repo), { recursive: true });
      writeFileSync(join(root, 'verification', 'profiles', repo, 'profile.yaml'), text);
    };
    put('shop', 'repo: shop\nlaunch: { command: up }\nready: { command: "curl x" }\ndoctor: "curl y"\nteardown: down\nisolation: { parallelSafe: true }\nknownBrowserNoise:\n  - { status: 401, url: /api/me, why: signed out }\n');
    put('broken', 'repo: [this is not a profile');
    expect(workspaceNoiseRules(root, ['shop', 'broken', 'missing'])).toEqual([{ status: 401, url: '/api/me', why: 'signed out' }]);
  });
});

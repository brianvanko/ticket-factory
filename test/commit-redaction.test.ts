import { describe, expect, it } from 'vitest';
import { pushPatch, stagePatch } from '../src/prset/push.js';
import { makeWorld, sh } from './helpers.js';

const MAIL = ['pat', 'smith'].join('.') + '@' + ['example', 'test'].join('.'); // built in pieces so this file holds no address

describe('a commit message never carries an email address', () => {
  const world = makeWorld();
  const base = sh(world.repos.api, 'git', ['rev-parse', 'HEAD']).trim();
  const opts = (message: string, branch: string) => ({ repo: 'api', branch, baseSha: base, patch: world.patches.api, message, date: '2026-01-01T00:00:00Z' });
  const messageOf = (ref: string) => sh(world.repos.api, 'git', ['log', '-1', '--format=%B', ref]);

  it('is redacted when the branch is pushed', async () => {
    await pushPatch(world.repos.api, opts(`BUG-1: Fix login for ${MAIL}`, 'factory/RED-1'), async () => null);
    const text = messageOf('refs/heads/factory/RED-1');
    expect(text).toContain('Fix login for [email removed]');
    expect(text).not.toContain('@');
  });

  it('is redacted when the commit is staged for the plane', async () => {
    const staging = world.repos.web; // any bare-enough target: stagePatch pushes a ref into it
    const sha = await stagePatch(world.repos.api, staging, opts(`Also ${MAIL}`, 'factory/RED-2'));
    expect(sh(staging, 'git', ['log', '-1', '--format=%B', sha])).not.toContain('@');
  });

  it('gives the same commit for the same input, so a retry finds what it made', async () => {
    const a = await pushPatch(world.repos.api, opts(`Same ${MAIL}`, 'factory/RED-3'), async () => null);
    const b = await pushPatch(world.repos.api, opts(`Same ${MAIL}`, 'factory/RED-3'), async () => a);
    expect(b).toBe(a);
    const clean = await pushPatch(world.repos.api, opts('Same [email removed]', 'factory/RED-4'), async () => null);
    expect(clean).toBe(a); // redaction happens before the commit, so the redacted text and the original give one SHA
  });
});

import { describe, expect, it } from 'vitest';
import { doctorCloud } from '../src/doctor.js';
import { makeWorld } from './helpers.js';

describe('doctor on a machine that is not a Mac', () => {
  it('names the credentials it cannot find and where to put them, without showing a value', () => {
    const { ctx } = makeWorld();
    ctx.config.adapters.tracker = 'jira';
    ctx.config.adapters.codehost = 'github';
    const lines = doctorCloud(ctx, { GITHUB_TOKEN: 'ghp_not_printed' }, 'linux', () => true);
    const l = lines.find((x) => x.check === 'credential sources')!;
    expect(l.ok).toBe(false);
    expect(l.detail).toContain('ANTHROPIC_API_KEY');
    expect(l.detail).toContain('JIRA_API_TOKEN');
    expect(l.detail).toContain('FACTORY_SECRETS_SSM_PATH');
    expect(l.detail).not.toContain('GITHUB_TOKEN,');
    expect(JSON.stringify(lines)).not.toContain('ghp_not_printed');
  });

  it('is satisfied when the environment has everything the workspace needs', () => {
    const { ctx } = makeWorld();
    ctx.config.adapters.tracker = 'file';
    ctx.config.adapters.codehost = 'local';
    const l = doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x' }, 'linux', () => true).find((x) => x.check === 'credential sources')!;
    expect(l.ok).toBe(true);
    expect(l.detail).toContain('every credential this workspace needs is found');
  });

  it('flags a macOS alert channel on Linux, and not on a Mac', () => {
    const { ctx } = makeWorld();
    ctx.config.service.alerts.channels = [{ type: 'macos' }];
    expect(doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x' }, 'linux', () => true).some((x) => x.check === 'alert channel' && !x.ok)).toBe(true);
    expect(doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x' }, 'darwin', () => true).some((x) => x.check === 'alert channel')).toBe(false);
  });

  it('says when the zip program is missing', () => {
    const { ctx } = makeWorld();
    expect(doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x' }, 'linux', () => false).some((x) => x.check === 'zip program' && !x.ok)).toBe(true);
    expect(doctorCloud(ctx, { ANTHROPIC_API_KEY: 'x' }, 'linux', () => true).some((x) => x.check === 'zip program')).toBe(false);
  });
});

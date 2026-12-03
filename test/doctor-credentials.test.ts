import { afterEach, describe, expect, it } from 'vitest';
import { doctorCloud, modelKeyLine } from '../src/doctor.js';
import { makeWorld } from './helpers.js';

const saved = process.env.FACTORY_NO_KEYCHAIN;
afterEach(() => {
  if (saved === undefined) delete process.env.FACTORY_NO_KEYCHAIN;
  else process.env.FACTORY_NO_KEYCHAIN = saved;
});

describe('the doctor does not say ok about a credential that is missing', () => {
  it('on a Mac with no model key anywhere, the credential line fails and names it', () => {
    process.env.FACTORY_NO_KEYCHAIN = '1';
    const { ctx } = makeWorld();
    ctx.config.adapters.tracker = 'file';
    ctx.config.adapters.codehost = 'local';
    const l = doctorCloud(ctx, {}, 'darwin', () => true).find((x) => x.check === 'credential sources')!;
    expect(l.ok).toBe(false);
    expect(l.detail).toContain('ANTHROPIC_API_KEY');
  });

  it('the model key line fails when the key is not set, and says how to set it on a Mac', () => {
    const l = modelKeyLine({}, 'darwin');
    expect(l.ok).toBe(false);
    expect(l.detail).toMatch(/factory secrets set ANTHROPIC_API_KEY/);
  });

  it('on Linux there is no keychain, so the line points at the environment and FACTORY_SECRETS_DIR', () => {
    const l = modelKeyLine({}, 'linux');
    expect(l.ok).toBe(false);
    expect(l.detail).toContain('FACTORY_SECRETS_DIR');
    expect(l.detail).not.toContain('factory secrets set');
  });

  it('the model key line passes when it is set, and never prints the value', () => {
    const l = modelKeyLine({ ANTHROPIC_API_KEY: 'sk-ant-not-printed' });
    expect(l.ok).toBe(true);
    expect(JSON.stringify(l)).not.toContain('sk-ant-not-printed');
  });
});

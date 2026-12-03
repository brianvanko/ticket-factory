import { describe, expect, it } from 'vitest';
import { modelKeyLine } from '../src/doctor.js';

describe('the doctor line for a missing model key', () => {
  it('tells a Mac to use the keychain command and a server to use a file or the environment', () => {
    const mac = modelKeyLine({}, 'darwin');
    expect(mac.ok).toBe(false);
    expect(mac.detail).toContain('factory secrets set ANTHROPIC_API_KEY');
    const linux = modelKeyLine({}, 'linux');
    expect(linux.ok).toBe(false);
    expect(linux.detail).not.toContain('factory secrets set');
    expect(linux.detail).toContain('FACTORY_SECRETS_DIR');
    expect(linux.detail).toContain('docs/cloud.md');
  });

  it('still passes, naming no value, when the key is set', () => {
    const l = modelKeyLine({ ANTHROPIC_API_KEY: 'sk-ant-not-printed' }, 'linux');
    expect(l.ok).toBe(true);
    expect(JSON.stringify(l)).not.toContain('sk-ant-not-printed');
  });
});

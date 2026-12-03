import { describe, expect, it } from 'vitest';
import { MacKeychain } from '../src/secrets.js';

describe('storing a secret on a machine with no keychain', () => {
  it('says where a secret goes there, not only that the keychain is missing', () => {
    const linux = new MacKeychain('linux');
    let message = '';
    try {
      linux.set('GITHUB_TOKEN', 'x');
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/only available on macOS/);
    expect(message).toContain('FACTORY_SECRETS_DIR');
    expect(message).toContain('chmod 600');
    expect(message).toContain('docs/cloud.md');
  });
});

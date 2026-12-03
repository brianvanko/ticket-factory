import { describe, expect, it } from 'vitest';
import { NoKeychain, defaultKeychain, loadSecrets, MacKeychain } from '../src/secrets.js';

describe('FACTORY_NO_KEYCHAIN', () => {
  it('picks a keychain that holds nothing and never starts a process', () => {
    const kc = defaultKeychain({ FACTORY_NO_KEYCHAIN: '1' });
    expect(kc).toBeInstanceOf(NoKeychain);
    expect(kc.get('GITHUB_TOKEN')).toBeUndefined();
    expect(kc.has('GITHUB_TOKEN')).toBe(false);
    expect(() => kc.set('GITHUB_TOKEN', 'x')).toThrow(/FACTORY_NO_KEYCHAIN/);
  });

  it('uses the macOS keychain object otherwise, and an empty or 0 value does not switch it off', () => {
    expect(defaultKeychain({})).toBeInstanceOf(MacKeychain);
    expect(defaultKeychain({ FACTORY_NO_KEYCHAIN: '' })).toBeInstanceOf(MacKeychain);
    expect(defaultKeychain({ FACTORY_NO_KEYCHAIN: '0' })).toBeInstanceOf(MacKeychain);
  });

  it('loadSecrets fills nothing from it', () => {
    const env: NodeJS.ProcessEnv = { FACTORY_NO_KEYCHAIN: '1' };
    expect(loadSecrets(env, undefined, [])).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { defaultsFile } from '../src/defaults.js';

// On a server the service runs with FACTORY_HOME set to a state folder and the user's own home folder hidden from it
// (systemd ProtectHome). The shared defaults must live where the service can read them: under FACTORY_HOME.
describe('where the shared defaults file lives', () => {
  it('is in FACTORY_HOME when that is set, like the project registry and the kill switch', () => {
    expect(defaultsFile({ FACTORY_HOME: '/var/lib/factory' }, '/home/factory')).toBe('/var/lib/factory/defaults.yaml');
  });

  it('is in the home folder\'s .factory folder otherwise, as it always was', () => {
    expect(defaultsFile({}, '/home/me')).toBe('/home/me/.factory/defaults.yaml');
    expect(defaultsFile({ FACTORY_HOME: '' }, '/home/me')).toBe('/home/me/.factory/defaults.yaml');
    expect(defaultsFile({ FACTORY_HOME: '  ' }, '/home/me')).toBe('/home/me/.factory/defaults.yaml');
  });

  it('names a file explicitly when FACTORY_DEFAULTS says so, ahead of everything else', () => {
    expect(defaultsFile({ FACTORY_DEFAULTS: '/etc/factory/defaults.yaml', FACTORY_HOME: '/var/lib/factory' }, '/home/me')).toBe('/etc/factory/defaults.yaml');
  });
});

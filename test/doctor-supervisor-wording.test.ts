import { describe, expect, it } from 'vitest';
import { loadContext } from '../src/config.js';
import { doctorSupervision } from '../src/doctor.js';

describe('the supervisor line of the doctor', () => {
  const ctx = loadContext();

  it('names the service manager of the machine it runs on', () => {
    const mac = doctorSupervision(ctx, 'darwin')[0]!;
    expect(mac.detail).toContain('launchd');
    const linux = doctorSupervision(ctx, 'linux')[0]!;
    expect(linux.detail).toContain('systemd');
    expect(linux.detail).not.toContain('launchd');
    expect(linux.detail).toContain('Environment=PATH');
  });
});

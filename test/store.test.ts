import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Workbench } from '../src/verify/docker.js';

const IMAGE = 'factory-verify:0.1.0';
const haveImage = spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status === 0;

describe.skipIf(!haveImage)('a bench that runs hidden tests', () => {
  it('has its own package store, so nothing it writes reaches a later bench, and the volume is removed on stop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-store-'));
    writeFileSync(join(dir, 'a'), 'x');
    const hidden = new Workbench(IMAGE, dir, '300m', true);
    const later = new Workbench(IMAGE, dir, '300m');
    try {
      await hidden.exec('echo hidden > /pnpm-store/marker');
      const volume = hidden.privateStoreName!;
      expect(volume).toMatch(/^factory-store-/);
      expect((await later.exec('test -e /pnpm-store/marker && echo LEAK || echo clean')).stdout.trim()).toBe('clean');
      await hidden.stop();
      expect(spawnSync('docker', ['volume', 'inspect', volume], { stdio: 'ignore' }).status).not.toBe(0);
    } finally {
      await hidden.stop();
      await later.stop();
    }
  }, 120_000);
});

describe.skipIf(!haveImage)('copying build output out of a container', () => {
  it('refuses an oversized output before anything reaches the host, and accepts one within the limits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-cp-'));
    writeFileSync(join(dir, 'a'), 'x');
    const bench = new Workbench(IMAGE, dir, '300m');
    try {
      await bench.exec('mkdir -p out && head -c 5000 /dev/zero > out/big.bin && echo hi > out/small.txt');
      const dest = join(dir, 'host-out');
      bench.copyLimits = { files: 10, bytes: 1000 };
      expect(await bench.copyOut('out', dest)).toBe(false);
      expect(bench.copyProblem).toMatch(/\d+ bytes \(the limit is 1000\)/);
      expect(existsSync(dest)).toBe(false); // nothing was written to the host
      bench.copyLimits = { files: 1, bytes: 1_000_000 };
      expect(await bench.copyOut('out', dest)).toBe(false);
      expect(bench.copyProblem).toMatch(/entries/);
      bench.copyLimits = { files: 100, bytes: 1_000_000 };
      expect(await bench.copyOut('out', dest)).toBe(true);
      expect(existsSync(join(dest, 'small.txt'))).toBe(true);
    } finally {
      await bench.stop();
    }
  }, 120_000);
});


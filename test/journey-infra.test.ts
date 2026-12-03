import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_ROOT } from '../src/config.js';

const IMAGE = 'factory-journey:0.2.0';
const haveImage = spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status === 0;

const SERVER = "import { createServer } from 'node:http';\ncreateServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<html><body><h1>Hello</h1></body></html>'); }).listen(8080, '127.0.0.1');\n";
// Starts the app, then kills Chromium 4 seconds in, while the runner is waiting for text that never comes.
const SCRIPT = `node /srv.mjs &
sleep 1
( sleep 4; for p in /proc/[0-9]*; do if tr '\\0' ' ' < "$p/cmdline" 2>/dev/null | grep -q "headless_shell\\|chrome-headless\\|chromium"; then kill -9 "\${p#/proc/}" 2>/dev/null; fi; done ) &
node /runner/journey.mjs /cases
`;

describe.skipIf(!haveImage)('the journey runner when the browser dies during an expectation', () => {
  it('errors the journey instead of reporting a failed assertion (so it can never look like a reproduced bug)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-journey-infra-'));
    mkdirSync(join(dir, 'cases'));
    writeFileSync(join(dir, 'srv.mjs'), SERVER);
    writeFileSync(join(dir, 'run.sh'), SCRIPT);
    writeFileSync(join(dir, 'cases', '001.json'), JSON.stringify({ name: 'waits', steps: [{ target: 'web', open: '/', expect: { visible: ['Never appears'] } }] }));
    const run = spawnSync(
      'docker',
      ['run', '--rm', '-v', `${join(FACTORY_ROOT, 'verification/runner/journey.mjs')}:/runner/journey.mjs:ro`, '-v', `${join(dir, 'cases')}:/cases:ro`, '-v', `${join(dir, 'srv.mjs')}:/srv.mjs:ro`, '-v', `${join(dir, 'run.sh')}:/run.sh:ro`, '-e', 'TARGET_web=http://127.0.0.1:8080', IMAGE, 'sh', '/run.sh'],
      { encoding: 'utf8', timeout: 90_000 },
    );
    const line = run.stdout.trim().split('\n').pop()!;
    const [r] = (JSON.parse(line) as { journeyResults: { passed: boolean; errored: boolean; failures: string[] }[] }).journeyResults;
    expect(r!.passed).toBe(false);
    expect(r!.errored).toBe(true);
    expect(r!.failures.join()).toMatch(/could not check the expectation/);
  }, 120_000);
});

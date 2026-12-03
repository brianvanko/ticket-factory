import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { doctorDockerHelper, type HelperProbe } from '../src/doctor.js';
import { run, slowDockerCommands } from '../src/util/exec.js';
import { classifyInfra, infraAdvice, withInfraRetries } from '../src/verify/infra.js';

/** Real strings Docker and BuildKit printed, trimmed to the line that matters. */
const INFRA: [string, string][] = [
  ['ERROR: failed to build: failed to solve: error getting credentials - err: signal: killed, out: ``', 'credentials'],
  ['error getting credentials - err: exit status 1, out: `The specified item could not be found in the keychain.`', 'credentials'],
  ['exec: "docker-credential-desktop": executable file not found in $PATH', 'credential helper'],
  ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 'daemon'],
  ['error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.47/info": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.', 'daemon'],
  ['failed to solve: failed to fetch anonymous token: Get "https://auth.docker.io/token?scope=repository%3Alibrary%2Fnode%3Apull": net/http: TLS handshake timeout', 'TLS'],
  ['toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading', 'rate limiting'],
  ['write /var/lib/docker/tmp/GetImageBlob123: no space left on device', 'disk'],
  ['failed to solve: node:22-slim: failed to resolve source metadata for docker.io/library/node:22-slim: failed to do request: Head "https://registry-1.docker.io/v2/library/node/manifests/22-slim": dial tcp: lookup registry-1.docker.io: no such host', 'registry'],
  ['failed to solve: python:3.12-slim: failed to resolve source metadata for docker.io/library/python:3.12-slim: context deadline exceeded', 'registry'],
  ['Error response from daemon: Get "https://registry-1.docker.io/v2/": context deadline exceeded (Client.Timeout exceeded while awaiting headers)', 'timed out'],
  ['Get "https://registry-1.docker.io/v2/": dial tcp 54.1.2.3:443: i/o timeout', 'timed out'],
  ['read tcp 192.168.65.3:51234->54.1.2.3:443: read: connection reset by peer', 'download'],
  ['error pulling image configuration: download failed after attempts=6: unexpected EOF', 'EOF'],
  ['Error response from daemon: error pulling image: Head "https://registry-1.docker.io/v2/library/mongo/manifests/7": EOF', 'EOF'],
  ['npm error code ECONNRESET\nnpm error network aborted\nnpm error network This is a problem related to network connectivity.', 'download'],
];

/** Failures that are the change's own, or that nobody can tell are not: these must stay failures. */
const NOT_INFRA: [string, string][] = [
  ['src/pricing.ts(12,5): error TS2322: Type string is not assignable to type number.', 'a type error'],
  ['npm error code ERESOLVE\nnpm error ERESOLVE could not resolve\nnpm error Found: react@18.3.1', 'a dependency conflict'],
  ['ModuleNotFoundError: No module named archive', 'a missing module'],
  ['ERROR: No matching distribution found for left-pad==99.0.0', 'a missing package'],
  ['failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1', 'the repo\'s own build step'],
  ['failed to solve: node:99-nope: failed to resolve source metadata for docker.io/library/node:99-nope: docker.io/library/node:99-nope: not found', 'an image that does not exist'],
  ['Error: connect ECONNREFUSED 127.0.0.1:4010', 'the app under test refused a connection'],
  ['SyntaxError: Unexpected token } in JSON at position 41', 'a syntax error'],
  ['', 'nothing at all'],
];

describe('telling a Docker problem from a defect in the change', () => {
  for (const [text, what] of INFRA) {
    it(`calls "${what}" an infrastructure fault`, () => {
      const v = classifyInfra(text);
      expect(v.infra, text).toBe(true);
      expect(v.reason).toBeTruthy();
    });
  }

  for (const [text, what] of NOT_INFRA) {
    it(`does not call ${what} an infrastructure fault`, () => {
      expect(classifyInfra(text).infra, text).toBe(false);
    });
  }

  it('does not let a network word hide a real error in the same output', () => {
    const text = 'src/app.ts(3,1): error TS2304: Cannot find name foo.\nnpm error network timeout while fetching a package once';
    expect(classifyInfra(text).infra).toBe(false);
  });

  it('marks a credential or daemon fault as global and a single timed-out pull as not', () => {
    expect(classifyInfra('error getting credentials - err: signal: killed').global).toBe(true);
    expect(classifyInfra('Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?').global).toBe(true);
    expect(classifyInfra('Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timeout').global).toBeUndefined();
  });

  it('counts a timeout of the plane\'s own wait as an infrastructure fault only when the daemon stopped answering', () => {
    expect(classifyInfra('not healthy after 600s', { timedOut: true, daemonResponds: true }).infra).toBe(false);
    expect(classifyInfra('not healthy after 600s', { timedOut: true }).infra).toBe(false);
    const down = classifyInfra('not healthy after 600s', { timedOut: true, daemonResponds: false });
    expect(down).toMatchObject({ infra: true, global: true });
  });

  it('words the advice for a pull request, naming the command to run again', () => {
    const t = infraAdvice('FAC-37', ['Docker could not read registry credentials', 'Docker could not read registry credentials']);
    expect(t).toContain('Docker problem, not because of the change');
    expect(t).toContain('`factory verify FAC-37`');
    expect(t.match(/Docker could not read registry credentials/g)).toHaveLength(1);
  });
});

describe('trying again after a Docker problem', () => {
  const credential = { code: 1, stderr: 'error getting credentials - err: signal: killed', stdout: '' };
  const judge = (r: { code: number; stderr: string; stdout: string }) => (r.code === 0 ? { infra: false } : classifyInfra(`${r.stderr}\n${r.stdout}`));

  it('retries a credential fault and returns the success when a later try works', async () => {
    const results = [credential, credential, { code: 0, stderr: '', stdout: 'sha256:abc' }];
    const slept: number[] = [];
    let n = 0;
    const out = await withInfraRetries(async () => results[n++]!, judge, { retries: 2, backoffMs: 20_000, sleep: async (ms) => void slept.push(ms) });
    expect(out.result.code).toBe(0);
    expect(out.tries).toBe(3);
    expect(slept).toEqual([20_000, 40_000]);
  });

  it('gives up after the configured number of retries and says it was a Docker problem', async () => {
    let n = 0;
    const out = await withInfraRetries(async () => (n++, credential), judge, { retries: 2, backoffMs: 0, sleep: async () => undefined });
    expect(n).toBe(3);
    expect(out.verdict.infra).toBe(true);
    expect(out.verdict.reason).toContain('credentials');
  });

  it('never retries a real build error', async () => {
    let n = 0;
    const real = { code: 1, stderr: 'src/a.ts(1,1): error TS2322: nope', stdout: '' };
    const out = await withInfraRetries(async () => (n++, real), judge, { retries: 2, backoffMs: 0, sleep: async () => undefined });
    expect(n).toBe(1);
    expect(out.verdict.infra).toBe(false);
  });

  it('does not retry at all when retries is 0', async () => {
    let n = 0;
    const out = await withInfraRetries(async () => (n++, credential), judge, { retries: 0, backoffMs: 0, sleep: async () => undefined });
    expect(n).toBe(1);
    expect(out.verdict.infra).toBe(true);
  });
});

describe('the credential helper check in the doctor', () => {
  const cfg = (body: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'dockercfg-'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify(body));
    return dir;
  };

  it('passes when no helper is configured (nothing to hang)', async () => {
    const dir = cfg({ auths: {} });
    const probe: HelperProbe = async () => {
      throw new Error('must not be asked');
    };
    const line = await doctorDockerHelper({ DOCKER_CONFIG: dir }, '/nowhere', probe);
    expect(line).toMatchObject({ check: 'docker credential helper', ok: true });
  });

  it('passes when the configured helper answers', async () => {
    const dir = cfg({ credsStore: 'desktop' });
    const asked: string[] = [];
    const probe: HelperProbe = async (cmd, args) => (asked.push(`${cmd} ${args.join(' ')}`), { code: 0, timedOut: false });
    const line = await doctorDockerHelper({ DOCKER_CONFIG: dir }, '/nowhere', probe);
    expect(line.ok).toBe(true);
    expect(asked).toEqual(['docker-credential-desktop list']);
  });

  it('reports a hung helper as a failure with the remedy, instead of passing', async () => {
    const dir = cfg({ credsStore: 'desktop' });
    const line = await doctorDockerHelper({ DOCKER_CONFIG: dir }, '/nowhere', async () => ({ code: 137, timedOut: true }), 10_000);
    expect(line.ok).toBe(false);
    expect(line.detail).toContain('hung');
    expect(line.detail).toContain('DOCKER_CONFIG');
    expect(line.detail).toContain('restart Docker Desktop');
  });

  it('does not hang itself on a helper that never answers: the real probe kills it after the timeout', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'fake-helper-'));
    const helper = join(bin, 'docker-credential-slowpoke');
    writeFileSync(helper, '#!/bin/sh\nsleep 30 &\nwait\n');
    chmodSync(helper, 0o755);
    const dir = cfg({ credsStore: 'slowpoke' });
    const started = Date.now();
    const line = await doctorDockerHelper({ DOCKER_CONFIG: dir, PATH: `${bin}:${process.env.PATH}` }, '/nowhere', async (cmd, args, timeoutMs) => {
      const r = await run(join(bin, cmd), args, { timeoutMs });
      return { code: r.code, timedOut: r.timedOut };
    }, 300);
    expect(line.ok).toBe(false);
    // The helper's own child keeps the pipes open after the kill; the check still comes back within about a second of the timeout.
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('noticing that Docker has stopped answering', () => {
  it('lists a fast Docker command that has been running a long time, and forgets it when it ends', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'fake-docker-'));
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nsleep 1\n');
    chmodSync(join(bin, 'docker'), 0o755);
    const pending = run('docker', ['info'], { env: { PATH: `${bin}:${process.env.PATH}` } });
    await new Promise((r) => setTimeout(r, 100));
    expect(slowDockerCommands(Date.now() + 400_000)).toContain('docker info');
    expect(slowDockerCommands(Date.now())).not.toContain('docker info');
    await pending;
    expect(slowDockerCommands(Date.now() + 400_000)).not.toContain('docker info');
  });

  it('does not count a build, which is expected to take a while', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'fake-docker-'));
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\nsleep 1\n');
    chmodSync(join(bin, 'docker'), 0o755);
    const pending = run('docker', ['build', '-q', '.'], { env: { PATH: `${bin}:${process.env.PATH}` } });
    await new Promise((r) => setTimeout(r, 100));
    expect(slowDockerCommands(Date.now() + 400_000)).not.toContain('docker build');
    await pending;
  });
});

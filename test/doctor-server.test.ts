import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dockerDaemonLine, secretFileProblems } from '../src/doctor.js';

// What a person sees on a new Linux server, found by running the first-boot steps in a clean Ubuntu container.

const SOCKET_MISSING =
  'failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory';
const SOCKET_DENIED = 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: dial unix /var/run/docker.sock: connect: permission denied';

describe('the Docker line when the daemon cannot be reached', () => {
  it('says the service is not running, and how to start it, on Linux', () => {
    const l = dockerDaemonLine({ code: 1, stdout: '', stderr: SOCKET_MISSING }, 'linux');
    expect(l.ok).toBe(false);
    expect(l.detail).toContain('Docker is installed, but its service is not running');
    expect(l.detail).toContain('systemctl enable --now docker');
    expect(l.detail).not.toContain('dial unix');
  });

  it('says to join the docker group when the socket exists but this user may not use it', () => {
    const l = dockerDaemonLine({ code: 1, stdout: '', stderr: SOCKET_DENIED }, 'linux');
    expect(l.detail).toContain('this user cannot use Docker');
    expect(l.detail).toContain('usermod -aG docker');
  });

  it('says Docker is not installed when the program is missing', () => {
    const l = dockerDaemonLine({ code: -1, stdout: '', stderr: 'spawn docker ENOENT' }, 'linux');
    expect(l.detail).toContain('Docker is not installed');
    expect(l.detail).toContain('docs.docker.com/engine/install');
  });

  it('points a Mac at Docker Desktop, and reports the version when it answers', () => {
    expect(dockerDaemonLine({ code: 1, stdout: '', stderr: SOCKET_MISSING }, 'darwin').detail).toContain('Docker Desktop');
    const up = dockerDaemonLine({ code: 0, stdout: '29.2.0 cpus=10 mem=8217317376\n', stderr: '' }, 'linux');
    expect(up.ok).toBe(true);
    expect(up.detail).toBe('29.2.0 cpus=10 mem=8217317376');
  });
});

describe('secret files that other users could read', () => {
  function folder(): string {
    const dir = mkdtempSync(join(tmpdir(), 'secrets-'));
    chmodSync(dir, 0o700);
    return dir;
  }

  it('names a file anyone can read, by name and mode and never by content', () => {
    const dir = folder();
    writeFileSync(join(dir, 'ANTHROPIC_API_KEY'), 'not-a-real-key-0000');
    writeFileSync(join(dir, 'GITHUB_TOKEN'), 'not-a-real-token-1111');
    chmodSync(join(dir, 'ANTHROPIC_API_KEY'), 0o600);
    chmodSync(join(dir, 'GITHUB_TOKEN'), 0o644);
    const problems = secretFileProblems(dir);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('GITHUB_TOKEN');
    expect(problems[0]).toContain('644');
    expect(problems[0]).toContain('chmod 600');
    expect(problems.join('\n')).not.toContain('not-a-real');
  });

  it('flags a folder that other users can open, and ignores files that are not secrets', () => {
    const dir = folder();
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, 'README'), 'not a secret');
    chmodSync(join(dir, 'README'), 0o644);
    const problems = secretFileProblems(dir);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('folder');
    expect(problems[0]).toContain('chmod 700');
  });

  it('is quiet about private files, a missing folder and a folder with nothing in it', () => {
    const dir = folder();
    writeFileSync(join(dir, 'GITHUB_TOKEN'), 'x');
    chmodSync(join(dir, 'GITHUB_TOKEN'), 0o400);
    expect(secretFileProblems(dir)).toEqual([]);
    expect(secretFileProblems(join(dir, 'nope'))).toEqual([]);
    const empty = join(dir, 'empty');
    mkdirSync(empty, { mode: 0o700 });
    expect(secretFileProblems(empty)).toEqual([]);
  });
});

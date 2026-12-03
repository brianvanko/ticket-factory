import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { McpBroker } from '../src/mcp/broker.js';
import { TOKEN, brokerKit, registryWith } from './mcp-fakes.js';

const FIXTURE = join(__dirname, 'fixtures', 'mcp-fake-stdio.mjs');

/** A stdio server: the real broker and the real spawn, a real child process, but only a tiny fake program, no network. */
function stdio(mode = 'ok', over: Record<string, unknown> = {}) {
  const kit = brokerKit();
  const registry = registryWith(
    { transport: 'stdio', url: undefined, allowedHosts: [], command: process.execPath, args: [FIXTURE, mode], tokenEnv: 'FAKE_MCP_TOKEN', timeoutSeconds: 5, ...over },
    ['read_record', 'echo_env'],
  );
  return { ...kit, broker: new McpBroker({ registry, log: kit.log, stateDir: kit.stateDir, secret: kit.secret }) };
}

describe('a stdio server (a real child process running a tiny fake program)', () => {
  it('answers an allowlisted tool, with no shell involved', async () => {
    const k = stdio();
    const r = await k.broker.call('T-1', 'fake', 'read_record', { id: 'x1' });
    expect(r.refused).toBeUndefined();
    expect(r.summary).toContain('record {\\"id\\":\\"x1\\"}');
  });

  it('gives the program only a bare environment and its token, and scrubs the token from what it says back', async () => {
    process.env.SHOULD_NOT_REACH_THE_SERVER = '1';
    process.env.GITHUB_TOKEN = 'also-not-for-the-server';
    try {
      const k = stdio();
      const r = await k.broker.call('T-1', 'fake', 'echo_env', {});
      expect(r.summary).toContain('keys=');
      expect(r.summary).toContain('FAKE_MCP_TOKEN');
      expect(r.summary).toContain('PATH');
      expect(r.summary).not.toContain('SHOULD_NOT_REACH_THE_SERVER');
      expect(r.summary).not.toContain('GITHUB_TOKEN');
      expect(r.summary).not.toContain(TOKEN);
      expect(r.summary).toContain('[token]');
    } finally {
      delete process.env.SHOULD_NOT_REACH_THE_SERVER;
      delete process.env.GITHUB_TOKEN;
    }
  });

  it('refuses a tool the program marks as destructive, and check says so without calling anything', async () => {
    const k = stdio('destructive');
    expect((await k.broker.call('T-1', 'fake', 'read_record')).refused).toContain('not read-only');
    const c = await k.broker.check('fake');
    expect(c.ok).toBe(false);
    expect(c.problems.join(' ')).toContain('not read-only');
  });

  it('reports a program that cannot be started, and one that never answers, in plain words', async () => {
    const missing = stdio('ok', { command: '/no/such/program-for-the-fake' });
    const a = await missing.broker.call('T-1', 'fake', 'read_record');
    expect(a.summary).toBe('');
    expect(a.withheld.join(' ')).toMatch(/could not be started|ended before it answered/);
    const hang = stdio('hang', { timeoutSeconds: 1 });
    const b = await hang.broker.call('T-1', 'fake', 'read_record');
    expect(b.summary).toBe('');
    expect(b.withheld.join(' ')).toContain('did not answer in time');
  });
});

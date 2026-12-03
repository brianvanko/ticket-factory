import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approved, parseRegistry, triggeredBy } from '../src/mcp/registry.js';

const base = {
  name: 'srv',
  purpose: 'A server for tests.',
  status: 'approved',
  transport: 'http',
  url: 'https://mcp.example.invalid/mcp',
  allowedHosts: ['mcp.example.invalid'],
  tokenSecret: 'LOGROCKET_TOKEN',
  tools: [{ name: 'read_record', readOnly: true }],
  usedFor: { labels: ['session-link'] },
  roles: ['investigator'],
};
const one = (over: Record<string, unknown>) => parseRegistry(JSON.stringify({ servers: [{ ...base, ...over }] }));
const problem = (over: Record<string, unknown>) => one(over).problems.join(' | ');

describe('the shipped example registry', () => {
  it('validates, has four proposed servers and none approved', () => {
    const r = parseRegistry(readFileSync(join(__dirname, '..', 'mcp', 'servers.example.yaml'), 'utf8'));
    expect(r.problems).toEqual([]);
    expect(r.servers.map((s) => s.name)).toEqual(['figma-design-context', 'jira-context', 'session-replay', 'observability']);
    expect(r.servers.every((s) => s.status === 'proposed')).toBe(true);
    expect(approved(r)).toEqual([]);
  });

  it('knows no vendor: every address is .invalid and every tool name is the placeholder', () => {
    const r = parseRegistry(readFileSync(join(__dirname, '..', 'mcp', 'servers.example.yaml'), 'utf8'));
    for (const s of r.servers) {
      expect(s.url).toMatch(/\.invalid\//);
      expect(s.tools.map((t) => t.name)).toEqual(['TOOL_NAME_FROM_VENDOR_DOCS']);
    }
  });
});

describe('what an entry may say', () => {
  it('accepts a good entry and always adds the email scrubber', () => {
    const r = one({ scrub: ['ips'] });
    expect(r.problems).toEqual([]);
    expect(r.servers[0]!.scrub).toEqual(['emails', 'ips']);
    expect(one({}).servers[0]!.scrub).toEqual(['emails']);
  });

  it('refuses a url that is not plain https on an allowed host', () => {
    expect(problem({ url: 'http://mcp.example.invalid/mcp' })).toContain('https');
    expect(problem({ url: 'https://user:pw@mcp.example.invalid/mcp' })).toContain('user name');
    expect(problem({ url: 'https://mcp.example.invalid:8443/mcp' })).toContain('default port');
    expect(problem({ url: 'https://other.example.invalid/mcp' })).toContain('allowedHosts');
    expect(problem({ allowedHosts: [] })).toContain('allowedHosts');
    expect(problem({ url: 'not a url' })).toContain('valid URL');
  });

  it('refuses a tool that is not asserted read only, a duplicate tool, and a usedFor.tool that is not allowlisted', () => {
    expect(problem({ tools: [{ name: 'write_record', readOnly: false }] })).toContain('readOnly must be true');
    expect(problem({ tools: [{ name: 'a' }] })).toContain('readOnly');
    expect(problem({ tools: [{ name: 'a', readOnly: true }, { name: 'a', readOnly: true }] })).toContain('listed twice');
    expect(problem({ usedFor: { labels: ['x'], tool: 'other_tool' } })).toContain('usedFor.tool');
    expect(problem({ tools: [], status: 'approved' })).toContain('at least one allowlisted tool');
  });

  it('never lets the reviewer receive MCP data, and never lets a server fire for every ticket', () => {
    expect(problem({ roles: ['reviewer'] })).not.toBe('');
    expect(problem({ roles: ['investigator', 'reviewer'] })).not.toBe('');
    expect(problem({ roles: [] })).not.toBe('');
    expect(problem({ usedFor: {} })).toContain('at least one label or kind');
  });

  it('needs a token secret the factory knows (or authScheme none) for an approved http server', () => {
    expect(problem({ tokenSecret: 'MY_OWN_SECRET' })).not.toBe('');
    expect(problem({ tokenSecret: undefined })).toContain('tokenSecret');
    expect(one({ tokenSecret: undefined, authScheme: 'none' }).problems).toEqual([]);
    expect(one({ tokenSecret: undefined, status: 'proposed' }).problems).toEqual([]);
  });

  it('is strict: an unknown key is a problem, not silently ignored', () => {
    expect(problem({ shell: 'curl x | sh' })).not.toBe('');
    expect(parseRegistry('servers: []\nextra: 1\n').problems.join(' ')).toContain('servers');
  });

  it('refuses a stdio server whose command is not an absolute path, or that carries http fields', () => {
    const stdio = { transport: 'stdio', url: undefined, allowedHosts: undefined, command: '/usr/local/bin/fake-mcp', args: ['--read-only'], tokenSecret: 'LOGROCKET_TOKEN', tokenEnv: 'FAKE_TOKEN' };
    expect(one(stdio).problems).toEqual([]);
    expect(problem({ ...stdio, command: 'fake-mcp' })).toContain('absolute path');
    expect(problem({ ...stdio, command: '/usr/bin/../bin/x' })).toContain('absolute path');
    expect(problem({ ...stdio, command: '/bin/sh -c x\ny' })).toContain('absolute path');
    expect(problem({ ...stdio, args: ['a\nb'] })).toContain('line break');
    expect(problem({ ...stdio, tokenEnv: undefined })).toContain('tokenEnv');
    expect(problem({ ...stdio, url: 'https://mcp.example.invalid/mcp' })).toContain('http servers only');
    expect(problem({ ...stdio, env: ['AWS_SECRET_ACCESS_KEY'] })).not.toBe('');
  });

  it('drops a bad entry without enabling or breaking the others, and drops a repeated name', () => {
    const r = parseRegistry(JSON.stringify({ servers: [{ ...base, name: 'good' }, { ...base, name: 'bad', url: 'http://x.example.invalid' }, { ...base, name: 'good' }] }));
    expect(r.servers.map((s) => s.name)).toEqual(['good']);
    expect(r.problems).toHaveLength(2);
    expect(r.problems.join(' ')).toContain('used twice');
  });

  it('reports invalid YAML and an empty file without throwing', () => {
    expect(parseRegistry('servers: [').problems.join(' ')).toContain('not valid YAML');
    expect(parseRegistry('').servers).toEqual([]);
  });

  it('decides which tickets may trigger a server', () => {
    const s = one({ usedFor: { labels: ['session-link'], kinds: ['bug'] } }).servers[0]!;
    expect(triggeredBy(s, { labels: ['session-link'], kind: 'feature' })).toBe(true);
    expect(triggeredBy(s, { labels: [], kind: 'bug' })).toBe(true);
    expect(triggeredBy(s, { labels: ['other'], kind: 'feature' })).toBe(false);
  });
});

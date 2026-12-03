import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REPO_NAME, ServiceMapSchema, loadContext } from '../src/config.js';
import { readDefaults } from '../src/defaults.js';
import { addToServiceMap, detectRepo, repoNameFromRemote } from '../src/onboard.js';
import { initWorkspace } from '../src/workspace.js';
import { toAdf, validateTicket } from '../src/intake/jira-create.js';

const tmp = (p: string): string => mkdtempSync(join(tmpdir(), p));
const savedDefaults = process.env.FACTORY_DEFAULTS;
afterEach(() => {
  if (savedDefaults === undefined) delete process.env.FACTORY_DEFAULTS;
  else process.env.FACTORY_DEFAULTS = savedDefaults;
});

describe('repository names', () => {
  it('accepts the names the live workspaces use and refuses ones that are not safe in a path or a service name', () => {
    for (const ok of ['api', 'web', 'my_repo', 'acme-storefront', 'My.Repo', 'a1']) expect(REPO_NAME.test(ok), ok).toBe(true);
    for (const bad of ['../x', 'a/b', 'my répo', 'a b', '-x', '.x', '', 'x:y']) expect(REPO_NAME.test(bad), bad).toBe(false);
  });

  it('the service map refuses a repository key that is not a safe name', () => {
    const entry = { path: './x', service: 'x', commands: { install: 'true', l0: 'true', l1: 'true', testFiles: 'true' } };
    expect(() => ServiceMapSchema.parse({ repos: { '../x': entry } })).toThrow(/repository name/);
    expect(() => ServiceMapSchema.parse({ repos: { api: entry } })).not.toThrow();
  });

  it('--name is refused when it is not a safe name, and a folder name that is not safe is cleaned', () => {
    const dir = tmp('names-repo-');
    writeFileSync(join(dir, 'package.json'), '{"name":"d"}');
    expect(() => detectRepo(dir, '../x')).toThrow(/not a safe repository name/);
    expect(() => detectRepo(dir, 'my répo')).toThrow(/not a safe repository name/);
    expect(detectRepo(dir, 'good-name').name).toBe('good-name');
    const odd = join(tmp('names-odd-'), 'my répo');
    mkdirSync(odd);
    writeFileSync(join(odd, 'package.json'), '{"name":"d"}');
    expect(detectRepo(odd).name).toMatch(REPO_NAME);
  });
});

describe('errors name the file and the layer', () => {
  it('a corrupt defaults file names the file', () => {
    const d = tmp('names-def-');
    const f = join(d, 'defaults.yaml');
    writeFileSync(f, 'budgets: [unclosed\n');
    expect(() => readDefaults(f)).toThrow(new RegExp(f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  it('a bad value in the defaults file says it is the defaults layer', () => {
    const d = tmp('names-lay-');
    const f = join(d, 'defaults.yaml');
    writeFileSync(f, 'budgets:\n  perTicketUsd: lots\n');
    process.env.FACTORY_DEFAULTS = f;
    const ws = initWorkspace(join(d, 'ws'));
    expect(() => loadContext({ workspace: ws })).toThrow(/defaults/i);
    expect(() => loadContext({ workspace: ws })).toThrow(/perTicketUsd/);
  });

  it('a bad workspace config names the workspace file', () => {
    const d = tmp('names-ws-');
    const ws = initWorkspace(join(d, 'ws'));
    writeFileSync(join(ws, 'factory.config.yaml'), 'budgets: [unclosed\n');
    expect(() => loadContext({ workspace: ws })).toThrow(/factory\.config\.yaml/);
  });

  it('a bad service map names the file', () => {
    const d = tmp('names-map-');
    const ws = initWorkspace(join(d, 'ws'));
    writeFileSync(join(ws, 'service-map.yaml'), 'repos: [unclosed\n');
    expect(() => loadContext({ workspace: ws })).toThrow(/service-map\.yaml/);
  });
});

describe('writing the service map', () => {
  const entry = { path: './r', service: 'r', consumes: [], commands: {} };
  it('handles repos: null and repos: [] instead of failing with a yaml error', () => {
    for (const body of ['repos:\n', 'repos: []\n', 'repos: null\n', '# only a comment\n']) {
      const f = join(tmp('names-add-'), 'service-map.yaml');
      writeFileSync(f, body);
      addToServiceMap(f, 'r', entry);
      expect(readFileSync(f, 'utf8')).toMatch(/repos:\s*\n\s+r:/);
    }
  });
});

describe('the GitHub remote', () => {
  it('is read from every common form', () => {
    for (const remote of ['https://github.com/o/r', 'https://github.com/o/r.git', 'https://github.com/o/r/', 'https://github.com/o/r.git/', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r.git']) {
      expect(repoNameFromRemote(remote), remote).toBe('o/r');
    }
    expect(repoNameFromRemote('https://example.org/o/r')).toBeUndefined();
  });
});

describe('detecting the ecosystem', () => {
  it('says it found several when a Python repo also has a package.json, and prefers the one with real build and test markers', () => {
    const dir = tmp('names-eco-');
    writeFileSync(join(dir, 'package.json'), '{"name":"tooling","devDependencies":{"prettier":"3"}}');
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname="app"\n[tool.pytest.ini_options]\n');
    mkdirSync(join(dir, 'tests'));
    writeFileSync(join(dir, 'tests', 'test_a.py'), 'def test_a():\n    assert True\n');
    const d = detectRepo(dir);
    expect(d.ecosystem).toBe('python');
    expect(d.notes.join(' ')).toMatch(/several|both/i);
  });

  it('keeps node for a repository whose package.json has a test script', () => {
    const dir = tmp('names-node-');
    writeFileSync(join(dir, 'package.json'), '{"name":"app","scripts":{"test":"vitest run","build":"tsc"}}');
    writeFileSync(join(dir, 'pyproject.toml'), '[project]\nname="helper"\n');
    expect(detectRepo(dir).ecosystem).toBe('node');
  });

  it('reports an unreadable package.json instead of treating it as empty', () => {
    const dir = tmp('names-badpkg-');
    writeFileSync(join(dir, 'package.json'), '{ not json');
    const d = detectRepo(dir);
    expect(d.notes.join(' ')).toMatch(/package\.json.*(cannot be read|not valid)/i);
  });
});

describe('factory ticket new', () => {
  it('refuses a ticket with no title or no description, with a clear message', () => {
    expect(() => validateTicket({ description: 'd' })).toThrow(/title/);
    expect(() => validateTicket({ title: 't' })).toThrow(/description/);
    expect(() => validateTicket({ title: '  ', description: 'd' })).toThrow(/title/);
    expect(() => validateTicket({ title: 't', description: 'd' })).not.toThrow();
  });

  it('splits paragraphs written with Windows line endings', () => {
    const doc = toAdf('one\r\n\r\ntwo') as { content: unknown[] };
    expect(doc.content).toHaveLength(2);
  });
});

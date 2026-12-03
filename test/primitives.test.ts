import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkDocFacts, extractRefs, scanDocFacts } from '../src/primitives/factcheck.js';
import { buildSkeleton, pythonImports, pythonRoutes, renderSkeleton, resolveModule, routeKey, tablesIn } from '../src/primitives/skeleton.js';
import { makeRepo, sh, writeFiles } from './helpers.js';

const ROUTER = `"""Items API."""
from fastapi import APIRouter
from repositories.items import ItemRepository

router = APIRouter(prefix="/items", tags=["items"])


@router.get("")
async def list_items():
    return []


@router.get("/{item_id}")
async def get_item(item_id: int):
    return ItemRepository().get(item_id)


@router.delete("/{item_id}")
def delete_item(item_id: int):
    return {}
`;

const FILES: Record<string, string> = {
  'api/__init__.py': '',
  'api/routers/__init__.py': '',
  'api/routers/items.py': ROUTER,
  'repositories/__init__.py': '',
  'repositories/items.py': 'class ItemRepository:\n    def get(self, item_id):\n        return None\n\n    def archive_item(self, item_id):\n        return True\n',
  'scripts/seed.py': '"""Seed demo items.\n\nLonger text."""\nif __name__ == "__main__":\n    pass\n',
  'schema.sql': 'CREATE TABLE IF NOT EXISTS items (\n  id SERIAL PRIMARY KEY,\n  name TEXT NOT NULL,\n  owner_id INTEGER,\n  CONSTRAINT fk FOREIGN KEY (owner_id) REFERENCES owners(id)\n);\nCREATE TABLE owners (id INT, title VARCHAR(10));\n',
  'tests/test_items.py': 'from api.routers.items import router\n\n\ndef test_a():\n    assert router\n\n\ndef test_b():\n    assert 1\n',
  'dashboard/src/app/items/page.tsx': 'export default function Page() { return null }\n',
  'README.md': '# demo\n',
};

describe('reading source text', () => {
  it('finds a router prefix, methods, paths and handlers', () => {
    const routes = pythonRoutes('api/routers/items.py', ROUTER);
    expect(routes.map((r) => `${r.method} ${r.path} ${r.handler}`)).toEqual(['GET /items list_items', 'GET /items/{item_id} get_item', 'DELETE /items/{item_id} delete_item']);
    expect(routes[1]!.line).toBe(13);
  });

  it('resolves imports to repo files and drops outside modules', () => {
    const files = new Set(['api/routers/items.py', 'repositories/items.py', 'repositories/__init__.py', 'api/__init__.py']);
    expect(pythonImports('from repositories.items import ItemRepository\nimport os, json\nfrom . import x\n')).toContain('repositories.items');
    expect(resolveModule('repositories.items', files, 'api/routers/items.py')).toBe('repositories/items.py');
    expect(resolveModule('os', files, 'a.py')).toBeNull();
    expect(resolveModule('.items', files, 'repositories/other.py')).toBe('repositories/items.py');
  });

  it('reads tables and their columns, leaving out constraints', () => {
    const t = tablesIn('schema.sql', FILES['schema.sql']!);
    expect(t.map((x) => x.name)).toEqual(['items', 'owners']);
    expect(t[0]!.columns).toEqual(['id', 'name', 'owner_id']);
    expect(t[1]!.columns).toEqual(['id', 'title']);
  });

  it('compares routes without regard to the name of a path parameter', () => {
    expect(routeKey('get', '/items/{item_id}/')).toBe(routeKey('GET', '/items/{id}'));
  });
});

describe('the skeleton of a repo', () => {
  it('lists routes, tables, scripts, pages, imports and which tests cover what', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-skel-'));
    makeRepo(dir, FILES);
    const sk = await buildSkeleton(dir);
    expect(sk.routes).toHaveLength(3);
    expect(sk.tables.map((t) => t.name)).toEqual(['items', 'owners']);
    expect(sk.scripts).toEqual([{ file: 'scripts/seed.py', summary: 'Seed demo items.' }]);
    expect(sk.pages).toEqual(['dashboard/src/app/items/page.tsx']);
    expect(sk.modules.find((m) => m.file === 'api/routers/items.py')!.imports).toContain('repositories/items.py');
    expect(sk.tests).toEqual([{ file: 'tests/test_items.py', tests: 2, covers: ['api/routers/items.py'] }]);
    const text = renderSkeleton(sk);
    expect(text).toContain('GET /items/{item_id}');
    expect(text).toContain('items (schema.sql:1): id, name, owner_id');
    expect(text.length).toBeLessThan(5000);
  });

  it('cuts its text to the limit it is given', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-skel-'));
    makeRepo(dir, FILES);
    expect(renderSkeleton(await buildSkeleton(dir), 200)).toContain('cut at 200 characters');
  });
});

describe('checking what a document claims', () => {
  it('picks references out of prose and skips fenced code', () => {
    const refs = extractRefs('See `api/routers/items.py:13` and GET /items.\n```\nrun `fake/path.py`\n```\nLink [x](../README.md).\n');
    expect(refs.map((r) => `${r.kind}:${r.line}:${r.text}`)).toEqual(['code:1:api/routers/items.py:13', 'prose-route:1:GET /items', 'link:5:../README.md']);
  });

  const setup = async () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-facts-'));
    makeRepo(dir, FILES);
    return dir;
  };

  it('accepts references that exist and rejects the ones that do not', async () => {
    const dir = await setup();
    writeFiles(dir, {
      'docs/primitives/items.md': [
        '# Items',
        'Served by `api/routers/items.py:13` (`GET /items/{item_id}`) through `ItemRepository`.',
        'Calls `archive_item()` and the folder `repositories/`.',
        'See [the schema](../../schema.sql).',
        '',
        'Wrong ones: `api/routers/gone.py`, `api/routers/items.py:999`, `POST /items/bulk`, `no_such_function()`,',
        'and [a missing page](./nope.md).',
      ].join('\n'),
    });
    const res = await checkDocFacts(dir, ['docs/primitives/items.md']);
    expect(res.problems.map((p) => `${p.kind}:${p.line}:${p.ref}`)).toEqual([
      'path:6:api/routers/gone.py',
      'line:6:api/routers/items.py:999',
      'route:6:POST /items/bulk',
      'symbol:6:no_such_function()',
      'link:7:./nope.md',
    ]);
    expect(res.checked).toBeGreaterThanOrEqual(10);
  });

  it('does not flag a blank line at the end of a range written as two references', async () => {
    const dir = await setup();
    writeFiles(dir, { 'docs/adr/0003.md': 'The method (`repositories/items.py:2`-`repositories/items.py:4`). Elsewhere `repositories/items.py:4`.\n' });
    const res = await checkDocFacts(dir, ['docs/adr/0003.md']);
    // the second, standalone pointer is on the same document line, so it is covered by the same range
    expect(res.problems).toEqual([]);
    writeFiles(dir, { 'docs/adr/0004.md': 'Elsewhere `repositories/items.py:4`.\n' });
    expect((await checkDocFacts(dir, ['docs/adr/0004.md'])).problems.map((p) => p.ref)).toEqual(['repositories/items.py:4']);
  });

  it('flags a pointer to a blank line, since the number is off', async () => {
    const dir = await setup();
    writeFiles(dir, { 'docs/adr/0002.md': 'Defined at `repositories/items.py:4` and `repositories/items.py:1-2`, and a blank one at `scripts/seed.py:3`.\n' });
    // repositories/items.py line 4 is blank; lines 1-2 are code; scripts/seed.py line 3 is code
    const res = await checkDocFacts(dir, ['docs/adr/0002.md']);
    const blank = res.problems.filter((p) => p.detail.includes('is blank'));
    expect(blank.map((p) => p.ref)).toEqual(['repositories/items.py:4']);
  });

  it('ignores external links, anchors and wildcard paths', async () => {
    const dir = await setup();
    writeFiles(dir, { 'docs/adr/0001.md': '[web](https://example.com) [a](#top) `docs/*.md` `a b.py`\n' });
    expect((await checkDocFacts(dir, ['docs/adr/0001.md'])).problems).toEqual([]);
  });

  it('turns problems into flags, only for documents the change touched under the documentation folders', async () => {
    const dir = await setup();
    const base = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    mkdirSync(join(dir, 'docs/primitives'), { recursive: true });
    writeFileSync(join(dir, 'docs/primitives/a.md'), 'Uses `repositories/gone.py`.\n');
    writeFileSync(join(dir, 'NOTES.md'), 'Mentions `also/gone.py`.\n');
    sh(dir, 'git', ['add', '-A']);
    sh(dir, 'git', ['commit', '-q', '-m', 'docs']);
    const head = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
    const flags = await scanDocFacts(dir, 'demo', base, head);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ kind: 'doc-fact-unverified', repo: 'demo', file: 'docs/primitives/a.md' });
    expect(flags[0]!.detail).toContain('repositories/gone.py');
    expect(await scanDocFacts(dir, 'demo', base, base)).toEqual([]);
  });
});

describe('the primitive-map brief', () => {
  it('adds the skeleton only for a ticket labelled playbook:primitive-map', async () => {
    const { primitiveSection } = await import('../src/primitives/section.js');
    const ws = mkdtempSync(join(tmpdir(), 'factory-ws-'));
    makeRepo(join(ws, 'repos', 'demo'), FILES);
    expect(await primitiveSection(ws, ['demo'], { labels: [] })).toBe('');
    expect(await primitiveSection(ws, ['demo'], { labels: ['playbook:bug-fix'] })).toBe('');
    const text = await primitiveSection(ws, ['demo'], { labels: ['playbook:primitive-map'] });
    expect(text).toContain('## Repository skeleton');
    expect(text).toContain('GET /items/{item_id}');
    expect(text).toContain('/workspace/repos/demo');
  });

  it('says so, and carries on, when a repo cannot be read', async () => {
    const { primitiveSection } = await import('../src/primitives/section.js');
    const ws = mkdtempSync(join(tmpdir(), 'factory-ws-'));
    const text = await primitiveSection(ws, ['missing'], { labels: ['playbook:primitive-map'] });
    expect(text).toContain('could not be built');
  });
});

import { captureCommands, skippedNote, splitIgnored } from '../src/sandbox/capture.js';

describe('which ignored files a patch may add', () => {
  const globs = ['docs/primitives/**', 'docs/adr/**'];

  it('adds only ignored files under an allowed path and reports the rest', () => {
    const r = splitIgnored('docs/primitives/a.md\ndocs/adr/0001-x.md\ndocs/notes.md\n.env\n.venv/lib/x.py\n__pycache__/m.pyc\n', globs);
    expect(r.add).toEqual(['docs/primitives/a.md', 'docs/adr/0001-x.md']);
    expect(r.skipped).toEqual(['docs/notes.md', '.env', '.venv/lib/x.py', '__pycache__/m.pyc']);
  });

  it('never adds a path that could escape the repo or be read as an option, even if it matches', () => {
    const r = splitIgnored('docs/primitives/../../etc/passwd\n/abs/docs/primitives/x.md\n-docs/primitives/x.md\n', ['**']);
    expect(r.add).toEqual([]);
    expect(r.skipped).toHaveLength(3);
  });

  it('stops adding at a limit rather than forcing in a whole folder of generated files', () => {
    const many = Array.from({ length: 300 }, (_, i) => `docs/primitives/f${i}.md`).join('\n');
    const r = splitIgnored(many, globs);
    expect(r.add).toHaveLength(200);
    expect(r.skipped).toHaveLength(100);
  });

  it('writes a note a person can act on, and nothing when nothing was left out', () => {
    expect(skippedNote([], globs)).toBe('');
    const note = skippedNote(['docs/x.md', '.env'], globs);
    expect(note).toContain('2 file(s)');
    expect(note).toContain('patch.includeIgnored');
    expect(note).toContain('docs/primitives/**');
  });
});

describe('the commands that capture an agent\'s work', () => {
  const sha = 'a'.repeat(40);
  const cmds = captureCommands('/workspace/repos/x', sha);

  it('rebuilds the temporary index in every command: each runs in its own container with an empty /tmp', () => {
    for (const c of [cmds.list, cmds.patch([]), cmds.patch(['docs/primitives/a.md'])]) {
      expect(c).toContain(`git read-tree ${sha}`);
      expect(c.indexOf('read-tree')).toBeLessThan(c.indexOf('add -A'));
    }
  });

  it('adds the allowed ignored files after add -A and before the diff, quoting every path', () => {
    const c = cmds.patch(['docs/primitives/a.md', "docs/primitives/it's.md"]);
    expect(c.indexOf('add -A')).toBeLessThan(c.indexOf('add -f'));
    expect(c.indexOf('add -f')).toBeLessThan(c.indexOf('diff --cached'));
    expect(c).toContain("'docs/primitives/a.md' 'docs/primitives/it'\\''s.md'");
    // The diff now also turns off external diff programs and text conversion (an agent can write those settings), hence the two flags.
    expect(c).toContain(`diff --cached --no-ext-diff --no-textconv --binary --no-color ${sha}`);
  });

  it('does not add anything when nothing is allowed, and lists ignored new files without changing the index further', () => {
    expect(cmds.patch([])).not.toContain('add -f');
    expect(cmds.list.endsWith('ls-files --others --ignored --exclude-standard')).toBe(true);
  });
});

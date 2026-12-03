import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkMap, loadMap, ownersOf, parseMap } from '../src/primitives/map.js';
import { buildRecap, deriveAreas, recapDiagram, renderRecap, validateMermaid } from '../src/primitives/recap.js';
import { makeRepo, sh } from './helpers.js';

const MAP = `version: 1
groups:
  - id: api
    name: API
  - id: data
    name: Data
primitives:
  - id: items-api
    name: Items API
    group: api
    summary: The HTTP interface for items.
    code:
      - api/routers/items.py
  - id: item-storage
    name: Item storage
    group: data
    summary: Reads and writes items.
    code:
      - repositories/
    adrs:
      - docs/adr/0001-storage.md
  - id: seeding
    name: Seeding
    group: data
    summary: Demo data scripts.
    code:
      - scripts/
invariants:
  - id: soft-delete
    name: Items are soft deleted
    summary: Deleting an item marks it archived; the row stays.
    code:
      - repositories/items.py
`;

const BASE: Record<string, string> = {
  'api/__init__.py': '',
  'api/routers/__init__.py': '',
  'api/routers/items.py': 'from fastapi import APIRouter\nfrom repositories.items import ItemRepository\n\nrouter = APIRouter(prefix="/items")\n\n\n@router.get("")\ndef list_items():\n    return ItemRepository()\n',
  'repositories/__init__.py': '',
  'repositories/items.py': 'class ItemRepository:\n    def archive(self, i):\n        return True\n',
  'scripts/seed.py': '"""Seed."""\nif __name__ == "__main__":\n    pass\n',
  'config/settings.py': 'X = 1\n',
  'docs/adr/0001-storage.md': '# Storage\n',
  'docs/primitives/primitives.yaml': MAP,
};

/** A repo at BASE, then one commit with `changes`. Returns both checkouts' paths and shas (one checkout holds both commits). */
function scenario(changes: Record<string, string>, base: Record<string, string> = BASE) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-recap-'));
  const baseSha = makeRepo(dir, base);
  for (const [f, text] of Object.entries(changes)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  sh(dir, 'git', ['add', '-A']);
  sh(dir, 'git', ['commit', '-q', '--allow-empty', '-m', 'change']);
  const headSha = sh(dir, 'git', ['rev-parse', 'HEAD']).trim();
  // The plane has a checkout at each commit; here two clones stand in for them.
  const at = (sha: string) => {
    const c = mkdtempSync(join(tmpdir(), 'factory-recap-co-'));
    sh(c, 'git', ['clone', '-q', dir, '.']);
    sh(c, 'git', ['checkout', '-q', sha]);
    return c;
  };
  return { baseDir: at(baseSha), candDir: at(headSha), baseSha, headSha };
}

const recapOf = async (changes: Record<string, string>, base?: Record<string, string>) => {
  const s = scenario(changes, base);
  return (await buildRecap(s.baseDir, s.candDir, 'demo', s.baseSha, s.headSha))!;
};

describe('the primitive map', () => {
  it('parses, and gives each file to the primitive with the longest matching path', () => {
    const { map, problems } = parseMap(MAP);
    expect(problems).toEqual([]);
    expect(ownersOf(map!, 'repositories/items.py').map((p) => p.id)).toEqual(['item-storage']);
    expect(ownersOf(map!, 'api/routers/items.py').map((p) => p.id)).toEqual(['items-api']);
    expect(ownersOf(map!, 'config/settings.py')).toEqual([]);
    const nested = parseMap(MAP.replace('      - scripts/', '      - scripts/\n  - id: seed-one\n    name: One\n    group: data\n    summary: x\n    code:\n      - scripts/seed.py')).map!;
    expect(ownersOf(nested, 'scripts/seed.py').map((p) => p.id)).toEqual(['seed-one']);
  });

  it('reports a file that is not valid and what is wrong with it', () => {
    expect(parseMap('version: 2\n').problems[0]).toContain('primitives.yaml');
    expect(parseMap('primitives: [').problems[0]).toContain('not valid YAML');
    expect(parseMap(MAP.replace('id: items-api', 'id: Items API')).problems.join(' ')).toContain('lowercase');
  });

  it('checks that the paths, pages and ADRs it names exist and its ids and groups hold together', async () => {
    const s = scenario({});
    const loaded = loadMap(s.candDir);
    expect(await checkMap(s.candDir, loaded.map!)).toEqual([]);
    const bad = parseMap(MAP.replace('repositories/', 'repositories/gone/').replace('0001-storage', '0009-none').replace('group: data\n    summary: Demo', 'group: nowhere\n    summary: Demo')).map!;
    const problems = await checkMap(s.candDir, bad);
    expect(problems).toEqual(expect.arrayContaining([expect.stringContaining('repositories/gone/'), expect.stringContaining('0009-none'), expect.stringContaining('nowhere')]));
  });
});

describe('the recap of a change', () => {
  it('composes: edits to files a primitive already has, no new route, table, script or file', async () => {
    const r = await recapOf({ 'repositories/items.py': BASE['repositories/items.py'] + '\n    def count(self):\n        return 0\n' });
    expect(r.classification).toBe('composes');
    expect(r.risk).toBe('low');
    expect(r.touched.map((t) => `${t.id}:${t.impact}`)).toEqual(['item-storage:composes']);
    expect(r.invariants.map((i) => i.id)).toEqual(['soft-delete']);
    expect(r.touched[0]!.adrs).toEqual(['docs/adr/0001-storage.md']);
  });

  it('extends: a new route, with the route named as the reason', async () => {
    const r = await recapOf({ 'api/routers/items.py': BASE['api/routers/items.py'] + '\n\n@router.delete("/{item_id}")\ndef delete_item(item_id: int):\n    return {}\n' });
    expect(r.classification).toBe('extends');
    expect(r.risk).toBe('medium');
    expect(r.touched[0]).toMatchObject({ id: 'items-api', impact: 'extends' });
    expect(r.touched[0]!.reasons.join(' ')).toContain('adds route DELETE /items/{}');
  });

  it('extends: a new table, a new script, or a new non-test file', async () => {
    expect((await recapOf({ 'repositories/schema.py': 'SQL = "CREATE TABLE tags (id INT, name TEXT)"\n' })).touched[0]).toMatchObject({ id: 'item-storage', impact: 'extends' });
    expect((await recapOf({ 'scripts/nightly.py': 'if __name__ == "__main__":\n    pass\n' })).touched[0]).toMatchObject({ id: 'seeding', impact: 'extends' });
    expect((await recapOf({ 'repositories/new_helper.py': 'def f():\n    return 1\n' })).touched[0]).toMatchObject({ id: 'item-storage', impact: 'extends' });
  });

  it('does not count a new test file as extending a primitive', async () => {
    const r = await recapOf({ 'repositories/test_items.py': 'def test_a():\n    assert True\n' });
    expect(r.touched.map((t) => `${t.id}:${t.impact}`)).toEqual(['item-storage:composes']);
  });

  it('adds: a primitive added inside the primitives list', async () => {
    const withTags = MAP.replace('invariants:', `  - id: tags\n    name: Tags\n    group: data\n    summary: Item tags.\n    code:\n      - config/\ninvariants:`);
    const r = await recapOf({ 'docs/primitives/primitives.yaml': withTags });
    expect(r.added).toEqual(['tags']);
    expect(r.classification).toBe('adds');
    expect(r.risk).toBe('high');
    expect(renderRecap(r)).toContain('Adds to the map:** `tags`');
  });

  it('introduces the map, rather than adding every primitive, when the repo had none at the base', async () => {
    const { 'docs/primitives/primitives.yaml': _gone, ...noMap } = BASE;
    const s = scenario({ 'docs/primitives/primitives.yaml': MAP }, noMap);
    const r = (await buildRecap(s.baseDir, s.candDir, 'demo', s.baseSha, s.headSha))!;
    expect(r.introduced).toEqual({ primitives: 3, groups: 2 });
    expect(r.classification).toBe('none');
    expect(r.risk).toBe('low');
    expect(r.added).toEqual([]);
    const text = renderRecap(r);
    expect(text).toContain('<b>adds the primitive map</b> (low risk)');
    expect(text).toContain('introduces the primitive map for this repo: 3 primitives in 2 groups');
    expect(text).toContain('How the primitives depend on each other');
    expect(text).not.toContain('No primitive in the map owns');
  });

  it('touches nothing for a documentation-only change', async () => {
    const r = await recapOf({ 'docs/primitives/items.md': '# items\n' });
    expect(r.classification).toBe('none');
    expect(r.risk).toBe('low');
    expect(r.touched).toEqual([]);
  });

  it('lists changed files that no primitive owns', async () => {
    const r = await recapOf({ 'config/settings.py': 'X = 2\n' });
    expect(r.unmapped).toEqual(['config/settings.py']);
    expect(r.classification).toBe('none');
  });

  it('reports a map it cannot read', async () => {
    const broken = await recapOf({ 'docs/primitives/primitives.yaml': 'version: 1\nprimitives: nope\n' });
    expect(broken.mapProblems.length).toBeGreaterThan(0);
  });

  describe('a repo with no map', () => {
    const { 'docs/primitives/primitives.yaml': _gone, ...noMap } = BASE;

    it('still gets a recap, from areas derived from the folder layout, and says there is no map', async () => {
      const r = await recapOf({ 'repositories/items.py': BASE['repositories/items.py'] + '\n# edit\n' }, noMap);
      expect(r.derived).toBe(true);
      expect(r.classification).toBe('composes');
      expect(r.touched.map((t) => t.id)).toEqual(['repositories']);
      expect(r.touched[0]!.name).toBe('repositories');
      expect(r.invariants).toEqual([]);
      const text = renderRecap(r);
      expect(text).toContain('No reviewed primitive map yet');
      expect(text).toContain('computed from the diff and the folder layout');
      expect(text).not.toContain('primitives.yaml');
      expect(text).toContain('playbook:primitive-map');
      expect(text).toContain('| `repositories` | repositories | composes | 1 |');
    });

    it('classifies a new route as extends in the area it is in, and draws the areas that import each other', async () => {
      const r = await recapOf({ 'api/routers/items.py': BASE['api/routers/items.py'] + '\n\n@router.delete("/{item_id}")\ndef delete_item(item_id: int):\n    return {}\n' }, noMap);
      expect(r.classification).toBe('extends');
      expect(r.touched[0]).toMatchObject({ name: 'api', impact: 'extends' });
      expect(r.mermaid).toContain('p_api');
      expect(r.mermaid).toContain('p_api --> p_repositories');
      expect(validateMermaid(r.mermaid)).toBeNull();
    });

    it('counts test files neither as touching an area nor as files no area owns', async () => {
      const r = await recapOf({ 'tests/test_items.py': 'def test_a():\n    assert True\n' }, noMap);
      expect(r.touched).toEqual([]);
      expect(r.unmapped).toEqual([]);
      expect(r.classification).toBe('none');
    });
  });

  it('draws the touched primitives and what they depend on, highlighted, and the drawing passes its own check', async () => {
    const r = await recapOf({ 'repositories/items.py': BASE['repositories/items.py'] + '\n# edit\n' });
    expect(r.mermaid).toContain('flowchart LR');
    expect(r.mermaid).toContain('p_item_storage["Item storage"]');
    expect(r.mermaid).toContain('p_items_api --> p_item_storage');
    expect(r.mermaid).toContain('class p_item_storage touched');
    expect(validateMermaid(r.mermaid)).toBeNull();
  });
});

describe('the diagram and the block', () => {
  it('refuses a diagram with something Mermaid may not accept', () => {
    expect(validateMermaid('graph TD\n  a')).toContain('flowchart LR');
    expect(validateMermaid('flowchart LR\n  p_a["x;y"]')).toContain('character');
    expect(validateMermaid('flowchart LR\n  p_a["fine"]\n  p_a --> p_b\n  classDef touched fill:#fff,stroke:#000\n  class p_a touched')).toBeNull();
  });

  it('cleans a name before it goes into a label', () => {
    const map = parseMap(MAP.replace('name: Items API', 'name: Items; "API" <b>`x`')).map!;
    const d = recapDiagram(map, new Set(['items-api']), new Map());
    expect(validateMermaid(d)).toBeNull();
    expect(d).not.toMatch(/[;<>`]/);
  });

  it('renders a block GitHub can show: markers, blank line after the summary and around the fence', async () => {
    const r = await recapOf({ 'repositories/items.py': BASE['repositories/items.py'] + '\n# edit\n' });
    const text = renderRecap(r);
    expect(text.startsWith('<!-- system-recap:start -->')).toBe(true);
    expect(text.endsWith('<!-- system-recap:end -->')).toBe(true);
    expect(text).toContain('<summary>Where this sits in the system: <b>composes existing primitives</b> (low risk)</summary>\n\n');
    // One primitive touched: a diagram of one box says nothing, so there is none.
    expect(text).not.toContain('mermaid');
    expect(text.endsWith('</details>\n\n<!-- system-recap:end -->')).toBe(true);
    expect(text).toContain('| `item-storage` | data | composes | 1 |');
    expect(text).toContain('Items are soft deleted');
    expect(text).toContain('`docs/adr/0001-storage.md`');
  });
});

describe('the diagram is drawn only when it shows something', () => {
  it('draws it, with a blank line after the summary and around the fence, when two primitives are touched', async () => {
    const r = await recapOf({ 'repositories/items.py': BASE['repositories/items.py'] + '\n# edit\n', 'api/routers/items.py': BASE['api/routers/items.py'] + '\n# edit\n' });
    expect(r.touched.length).toBeGreaterThanOrEqual(2);
    const text = renderRecap(r);
    expect(text).toContain('\n\n```mermaid\nflowchart LR');
    expect(text).toContain('```\n\n</details>');
  });
});

describe('areas derived from the folder layout', () => {
  const files = (dir: string, n: number) => Array.from({ length: n }, (_, i) => `${dir}/f${i}.py`);

  it('makes a top-level folder one area and the root files one area, leaving out tests and generated docs', () => {
    const map = deriveAreas(['README.md', 'setup.py', 'api/a.py', 'api/b.py', 'utils/u.py', 'tests/test_a.py', 'docs/adr/0001.md', 'docs/primitives/x.md']);
    expect(map.primitives.map((p) => p.name)).toEqual(['(repo root)', 'api', 'utils']);
    expect(map.primitives.find((p) => p.name === 'api')!.code).toEqual(['api/']);
    expect(map.primitives.find((p) => p.name === '(repo root)')!.code).toEqual(['README.md', 'setup.py']);
  });

  it('splits a folder with many files by its subfolders, up to three levels, so one big folder is not one blob', () => {
    const map = deriveAreas([...files('scripts/maintenance', 30), ...files('scripts/import', 30), ...files('scripts/import/parsers', 30), 'api/a.py'], { bigFolder: 40 });
    expect(map.primitives.map((p) => p.name)).toEqual(['api', 'scripts/import', 'scripts/import/parsers', 'scripts/maintenance']);
    // a subfolder that is not itself big stays inside its parent area
    const small = deriveAreas([...files('scripts/maintenance', 30), ...files('scripts/import', 30), ...files('scripts/import/parsers', 5)], { bigFolder: 40 });
    expect(small.primitives.map((p) => p.name)).toEqual(['scripts/import', 'scripts/maintenance']);
    const deep = deriveAreas([...files('a/b/c/d', 60)], { bigFolder: 40, maxDepth: 3 });
    expect(deep.primitives.map((p) => p.name)).toEqual(['a/b/c']);
  });

  it('gives every area a valid, unique id and a group, even for odd folder names', () => {
    const map = deriveAreas(['1-numbers/a.py', 'My Folder/b.py', 'my-folder/c.py', '.github/x.yml']);
    const ids = map.primitives.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const p of map.primitives) {
      expect(p.id).toMatch(/^[a-z][a-z0-9-]{0,48}$/);
      expect(map.groups.map((g) => g.id)).toContain(p.group);
    }
  });
});

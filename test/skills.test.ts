import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listPlaybooks } from '../src/agents/playbooks.js';
import {
  MAX_DESCRIPTION,
  SKILLS_MOUNT,
  checkSkill,
  generatedSkills,
  loadSkills,
  playbookRouter,
  prepareSkills,
  readSkillDir,
  renderSkillMd,
  selectSkills,
  skillsBriefLine,
  verifyLock,
  writeLock,
  writeSkills,
  type Skill,
  type SkillDirs,
} from '../src/agents/skills.js';
import { readOnlyMountArgs } from '../src/sandbox/launcher.js';
import { FACTORY_ROOT } from '../src/config.js';
import { makeWorld } from './helpers.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'factory-skills-'));
const md = (name: string, extra = '', body = 'Do the careful thing.\n'): string => `---\nname: ${name}\ndescription: Use when something needs care.\n${extra}---\n${body}`;
function skillDir(parent: string, name: string, files: Record<string, string>): string {
  const dir = join(parent, name);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  return dir;
}
const SETTINGS = { enabled: true, vendored: [] as string[], workspace: true, maxSkills: 16 };

describe('a skill is refused unless it is plain, small, instructions-only text', () => {
  it('accepts a normal skill and lists the frontmatter fields it will not deliver', () => {
    const dir = skillDir(tmp(), 'careful', { 'SKILL.md': md('careful', 'allowed-tools: Bash\nmodel: opus\n'), 'references/more.md': '# more\n' });
    const s = readSkillDir(dir, 'careful', 'workspace');
    expect(typeof s).toBe('object');
    expect((s as Skill).ignored).toEqual(['allowed-tools', 'model']);
    expect((s as Skill).references.map((r) => r.file)).toEqual(['references/more.md']);
  });

  it('refuses a symbolic link, an executable file, a file that is not markdown and a hidden or nested folder', () => {
    const p = tmp();
    const link = skillDir(p, 'link', { 'SKILL.md': md('link') });
    symlinkSync('/etc/hosts', join(link, 'x.md'));
    expect(readSkillDir(link, 'link', 'workspace')).toMatch(/symbolic link/);

    const exec = skillDir(p, 'exec', { 'SKILL.md': md('exec'), 'extra.md': 'x' });
    chmodSync(join(exec, 'extra.md'), 0o755);
    expect(readSkillDir(exec, 'exec', 'workspace')).toMatch(/executable/);

    const script = skillDir(p, 'script', { 'SKILL.md': md('script'), 'run.sh': 'echo hi' });
    expect(readSkillDir(script, 'script', 'workspace')).toMatch(/not a \.md file/);

    const hidden = skillDir(p, 'hidden', { 'SKILL.md': md('hidden'), '.secret.md': 'x' });
    expect(readSkillDir(hidden, 'hidden', 'workspace')).toMatch(/hidden/);

    const nested = skillDir(p, 'nested', { 'SKILL.md': md('nested'), 'other/deep.md': 'x' });
    expect(readSkillDir(nested, 'nested', 'workspace')).toMatch(/only a references folder/);
  });

  it('refuses a file over 64 KB, more than 12 files and more than 256 KB in all', () => {
    expect(checkSkill('big', 'workspace', [{ path: 'SKILL.md', text: md('big', '', 'x'.repeat(65 * 1024)) }])).toMatch(/over 65536 bytes/);
    const many = [{ path: 'SKILL.md', text: md('many') }, ...Array.from({ length: 12 }, (_, i) => ({ path: `references/${i}.md`, text: 'x' }))];
    expect(checkSkill('many', 'workspace', many)).toMatch(/13 files/);
    const heavy = [{ path: 'SKILL.md', text: md('heavy') }, ...Array.from({ length: 5 }, (_, i) => ({ path: `references/${i}.md`, text: 'y'.repeat(60 * 1024) }))];
    expect(checkSkill('heavy', 'workspace', heavy)).toMatch(/limit is 262144/);
  });

  it('refuses a name that is not the folder name, a bad folder name and a missing or long description', () => {
    expect(checkSkill('one', 'workspace', [{ path: 'SKILL.md', text: md('two') }])).toMatch(/not the folder name/);
    expect(checkSkill('..', 'workspace', [{ path: 'SKILL.md', text: md('..') }])).toMatch(/not a valid skill name/);
    expect(checkSkill('Up', 'workspace', [{ path: 'SKILL.md', text: md('Up') }])).toMatch(/not a valid skill name/);
    expect(checkSkill('nodesc', 'workspace', [{ path: 'SKILL.md', text: '---\nname: nodesc\n---\nbody\n' }])).toMatch(/no description/);
    const long = `---\nname: long\ndescription: ${'a'.repeat(MAX_DESCRIPTION + 1)}\n---\nbody\n`;
    expect(checkSkill('long', 'workspace', [{ path: 'SKILL.md', text: long }])).toMatch(/limit is 300/);
    expect(checkSkill('nofront', 'workspace', [{ path: 'SKILL.md', text: 'just text' }])).toMatch(/frontmatter/);
  });

  it('refuses the syntax that runs a command when a skill loads, inline or as a block, in any file', () => {
    const inline = 'Today is !' + '`date` ok';
    const block = '```' + '!\nls\n```';
    expect(checkSkill('a', 'workspace', [{ path: 'SKILL.md', text: md('a', '', inline) }])).toMatch(/would run when the skill loads/);
    expect(checkSkill('b', 'workspace', [{ path: 'SKILL.md', text: md('b', '', block) }])).toMatch(/would run when the skill loads/);
    expect(checkSkill('c', 'workspace', [{ path: 'SKILL.md', text: md('c') }, { path: 'references/x.md', text: inline }])).toMatch(/references\/x\.md/);
    // A backtick command that is not preceded by "!" is ordinary text.
    expect(typeof checkSkill('d', 'workspace', [{ path: 'SKILL.md', text: md('d', '', 'Run `pnpm test` first! Then stop.\n') }])).toBe('object');
  });

  it('refuses text that looks like a credential, built here from pieces so this file holds none', () => {
    const fake = ['sk', 'ant', 'api03', 'A'.repeat(40)].join('-');
    expect(checkSkill('e', 'workspace', [{ path: 'SKILL.md', text: md('e', '', `token ${fake}\n`) }])).toMatch(/credential/);
  });

  it('refuses a skill for the reviewer, or any role that is not investigator or coder', () => {
    expect(checkSkill('r', 'workspace', [{ path: 'SKILL.md', text: md('r', 'roles: [reviewer]\n') }])).toMatch(/reviewer/);
    expect(typeof checkSkill('ok', 'workspace', [{ path: 'SKILL.md', text: md('ok', 'roles: [coder]\n') }])).toBe('object');
  });

  it('keeps only the name and a quoted description in the delivered file, and the body as it was', () => {
    const s = checkSkill('x', 'workspace', [{ path: 'SKILL.md', text: md('x', 'allowed-tools: Bash(rm *)\nhooks: {}\nmodel: opus\n', 'Body line.\n') }]) as Skill;
    const out = renderSkillMd(s);
    expect(out).not.toMatch(/allowed-tools|hooks|model/);
    expect(out).toContain('Body line.');
    expect(out.startsWith('---\nname: x\ndescription: "')).toBe(true);
  });
});

describe('the lock on vendored files, with two sources', () => {
  const origin = (repo: string) => ({ repo, commit: 'a'.repeat(40), date: '2026-01-01', license: 'MIT' });
  function vendorTree(): string {
    const root = tmp();
    skillDir(join(root, 'vendor', 'one'), 'alpha', { 'SKILL.md': md('alpha'), 'references/r.md': 'r\n' });
    skillDir(join(root, 'vendor', 'two'), 'beta', { 'SKILL.md': md('beta') });
    writeFileSync(join(root, 'vendor', 'one', 'SOURCE.md'), 'where from\n');
    return root;
  }

  it('is intact right after it is written, and ignores SOURCE.md', () => {
    const root = vendorTree();
    const lock = writeLock(root, { one: origin('u1'), two: origin('u2') });
    expect(Object.keys(lock.files).sort()).toEqual(['vendor/one/alpha/SKILL.md', 'vendor/one/alpha/references/r.md', 'vendor/two/beta/SKILL.md']);
    expect(verifyLock(root).ok).toBe(true);
  });

  it('names the skill when a file changed, went missing or was added', () => {
    const root = vendorTree();
    writeLock(root, { one: origin('u1'), two: origin('u2') });
    writeFileSync(join(root, 'vendor', 'one', 'alpha', 'SKILL.md'), `${md('alpha')}tampered\n`);
    writeFileSync(join(root, 'vendor', 'two', 'beta', 'extra.md'), 'new\n');
    const v = verifyLock(root);
    expect(v.ok).toBe(false);
    expect(v.problems.join('\n')).toMatch(/alpha\/SKILL\.md changed/);
    expect(v.problems.join('\n')).toMatch(/beta\/extra\.md is not in the lock/);
    expect([...v.bad].sort()).toEqual(['one/alpha', 'two/beta']);
  });

  it('is a problem when vendored files exist and there is no lock, and writing refuses a folder with no origin', () => {
    const root = vendorTree();
    expect(verifyLock(root).problems[0]).toMatch(/no skills\.lock\.json/);
    expect(() => writeLock(root, { one: origin('u1') })).toThrow(/vendor\/two has no origin/);
  });

  it('does not deliver a skill whose vendored file changed, and still delivers the other source', () => {
    const root = vendorTree();
    writeLock(root, { one: origin('u1'), two: origin('u2') });
    writeFileSync(join(root, 'vendor', 'one', 'alpha', 'SKILL.md'), `${md('alpha')}tampered\n`);
    const set = loadSkills({ engine: root, workspace: join(root, 'none'), root: FACTORY_ROOT, workspaceRoot: join(root, 'none') });
    expect(set.problems.some((p) => p.name === 'alpha')).toBe(true);
    expect(set.skills.some((s) => s.name === 'alpha')).toBe(false);
    expect(set.skills.some((s) => s.name === 'beta')).toBe(true);
  });

  it('refuses the second of two vendored skills with the same name', () => {
    const root = tmp();
    skillDir(join(root, 'vendor', 'one'), 'same', { 'SKILL.md': md('same') });
    skillDir(join(root, 'vendor', 'two'), 'same', { 'SKILL.md': md('same') });
    writeLock(root, { one: origin('u1'), two: origin('u2') });
    const set = loadSkills({ engine: root, workspace: join(root, 'none'), root: FACTORY_ROOT, workspaceRoot: join(root, 'none') });
    expect(set.problems.some((p) => p.name === 'same' && /another vendor folder/.test(p.reason))).toBe(true);
    expect(set.skills.filter((s) => s.name === 'same')).toHaveLength(1);
  });
});

describe("the repo's own skills", () => {
  const dirs: SkillDirs = { engine: join(FACTORY_ROOT, 'skills'), workspace: join(tmp(), 'skills'), root: FACTORY_ROOT };

  it('all load, the vendored files match the lock, and both sources are pinned with a licence', () => {
    const set = loadSkills(dirs);
    expect(set.problems).toEqual([]);
    expect(set.lock.ok).toBe(true);
    const lock = JSON.parse(readFileSync(join(FACTORY_ROOT, 'skills', 'skills.lock.json'), 'utf8')) as { sources: Record<string, { commit: string; license: string }> };
    expect(Object.keys(lock.sources).sort()).toEqual(['mattpocock', 'pstack']);
    for (const s of Object.values(lock.sources)) {
      expect(s.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(s.license).toMatch(/^MIT/);
    }
  });

  it('vendors no script, no executable and no file that is not markdown', () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    for (const f of walk(join(FACTORY_ROOT, 'skills', 'vendor'))) {
      expect(f).toMatch(/\.md$/);
      expect(statSync(f).mode & 0o111).toBe(0);
    }
  });

  it('keeps Pocock\'s tdd, code-review and every interview skill out, and pstack\'s tdd in', () => {
    const names = new Set(loadSkills(dirs).skills.map((s) => s.name));
    for (const out of ['code-review', 'grilling', 'grill-me', 'grill-with-docs', 'wait-what', 'to-questionnaire', 'poteto-mode']) expect(names.has(out)).toBe(false);
    expect(names.has('tdd')).toBe(true);
    const tdd = loadSkills(dirs).skills.find((s) => s.name === 'tdd')!;
    expect(tdd.body).not.toMatch(/confirm them with the user/);
  });

  it('carries no email address anywhere', () => {
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    for (const f of walk(join(FACTORY_ROOT, 'skills'))) expect(readFileSync(f, 'utf8')).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.[a-z]{2,}/);
  });
});

describe('selection: who gets which skill', () => {
  const dirs: SkillDirs = { engine: join(FACTORY_ROOT, 'skills'), workspace: join(tmp(), 'skills'), root: FACTORY_ROOT };
  const set = loadSkills(dirs);

  it('gives the reviewer, and any other role, nothing', () => {
    for (const role of ['reviewer', 'discoverer', 'explorer', 'nobody']) expect(selectSkills(set, role, SETTINGS).chosen).toEqual([]);
  });

  it('gives each role only the skills that list it', () => {
    const inv = selectSkills(set, 'investigator', SETTINGS).chosen;
    const cod = selectSkills(set, 'coder', SETTINGS).chosen;
    expect(inv.every((s) => s.roles.includes('investigator'))).toBe(true);
    expect(cod.every((s) => s.roles.includes('coder'))).toBe(true);
    expect(inv.map((s) => s.name)).toContain('factory-plan-json');
    expect(cod.map((s) => s.name)).not.toContain('factory-plan-json');
    expect(cod.map((s) => s.name)).toContain('typescript-best-practices');
    expect(inv.map((s) => s.name)).not.toContain('typescript-best-practices');
  });

  it('narrows the vendored skills to a list, and caps the number delivered', () => {
    const only = selectSkills(set, 'coder', { ...SETTINGS, vendored: ['diagnosing-bugs'] }).chosen.filter((s) => s.source === 'vendored');
    expect(only.map((s) => s.name)).toEqual(['diagnosing-bugs']);
    const capped = selectSkills(set, 'coder', { ...SETTINGS, maxSkills: 3 });
    expect(capped.chosen).toHaveLength(3);
    expect(capped.dropped.length).toBeGreaterThan(0);
  });

  it('puts generated skills first when it has to drop some, so the factory\'s own rules are never the ones cut', () => {
    const capped = selectSkills(set, 'coder', { ...SETTINGS, maxSkills: 2 }).chosen;
    expect(capped.every((s) => s.source === 'generated')).toBe(true);
  });

  it('leaves out the owner\'s workspace skills when asked', () => {
    const ws = tmp();
    skillDir(join(ws, 'skills'), 'house-style', { 'SKILL.md': md('house-style') });
    const withWs = loadSkills({ ...dirs, workspace: join(ws, 'skills'), workspaceRoot: ws });
    expect(selectSkills(withWs, 'coder', SETTINGS).chosen.map((s) => s.name)).toContain('house-style');
    expect(selectSkills(withWs, 'coder', { ...SETTINGS, workspace: false }).chosen.map((s) => s.name)).not.toContain('house-style');
  });
});

describe('skills generated from the briefs, so they cannot drift', () => {
  it('quote the real text of the briefs and the multi-phase playbook', () => {
    const { skills, problems } = generatedSkills(FACTORY_ROOT);
    expect(problems).toEqual([]);
    const plan = skills.find((s) => s.name === 'factory-plan-json')!;
    const brief = readFileSync(join(FACTORY_ROOT, 'src', 'agents', 'briefs', 'investigator.md'), 'utf8');
    const line = 'Write /workspace/out/plan.json with exactly this shape:';
    expect(brief).toContain(line);
    expect(plan.body).toContain(line);
    const evidence = skills.find((s) => s.name === 'factory-evidence-rules')!;
    expect(evidence.body).toContain('Your claims are not evidence.');
    const coder = skills.find((s) => s.name === 'factory-coder-notes')!;
    expect(coder.body).toContain('/workspace/out/evidence.json');
  });

  it('report a section that has gone missing from a brief instead of delivering a hollow skill', () => {
    const root = tmp();
    mkdirSync(join(root, 'src', 'agents', 'briefs'), { recursive: true });
    mkdirSync(join(root, 'playbooks'), { recursive: true });
    for (const f of ['investigator.md', 'coder.md', 'common.md']) writeFileSync(join(root, 'src', 'agents', 'briefs', f), 'nothing useful here\n');
    const { skills, problems } = generatedSkills(root);
    expect(problems.length).toBeGreaterThan(0);
    expect(skills.find((s) => s.name === 'factory-plan-json')).toBeUndefined();
  });
});

describe('factory-playbooks, the router built from playbooks/', () => {
  const pb = (name: string, status: string, roles: string, extra = ''): string => `---\nname: ${name}\nstatus: ${status}\nroles: ${roles}\n${extra}---\n# Playbook: ${name}\n\nSteps for ${name}.\n`;
  function engine(files: Record<string, string>): string {
    const dir = tmp();
    for (const [f, t] of Object.entries(files)) writeFileSync(join(dir, `${f}.md`), t);
    return dir;
  }
  const router = (dir: string, role: 'investigator' | 'coder'): Skill => {
    const r = playbookRouter(role, listPlaybooks(join(dir, 'ws'), dir));
    expect(typeof r).toBe('object');
    return r as Skill;
  };

  it('lists exactly the active playbooks whose roles include the role, each with a reference file', () => {
    const dir = engine({
      'only-inv': pb('only-inv', 'active', '[investigator]'),
      'only-coder': pb('only-coder', 'active', '[coder]'),
      both: pb('both', 'active', '[investigator, coder]'),
    });
    const inv = router(dir, 'investigator');
    expect(inv.references.map((r) => r.file).sort()).toEqual(['references/both.md', 'references/only-inv.md']);
    expect(inv.body).toContain('references/only-inv.md');
    expect(inv.body).not.toContain('references/only-coder.md');
    const cod = router(dir, 'coder');
    expect(cod.references.map((r) => r.file).sort()).toEqual(['references/both.md', 'references/only-coder.md']);
  });

  it('lists a reference-only playbook as not runnable and gives it no file', () => {
    const dir = engine({ live: pb('live', 'active', '[investigator]'), idea: pb('idea', 'reference', '[investigator]', 'needs: a browser farm\n') });
    const r = router(dir, 'investigator');
    expect(r.references.map((x) => x.file)).toEqual(['references/live.md']);
    expect(r.body).toMatch(/NOT runnable/);
    expect(r.body).toContain('idea');
    expect(r.body).toContain('a browser farm');
    const runnableTable = r.body.split(/NOT runnable/i)[0]!;
    expect(runnableTable).not.toContain('references/idea.md');
  });

  it('changes when a playbook file is added to the workspace, with no hand edit', () => {
    const dir = engine({ base: pb('base', 'active', '[coder]') });
    const ws = tmp();
    const before = playbookRouter('coder', listPlaybooks(ws, dir)) as Skill;
    mkdirSync(join(ws, 'playbooks'), { recursive: true });
    writeFileSync(join(ws, 'playbooks', 'house-rules.md'), pb('house-rules', 'active', '[coder]'));
    const after = playbookRouter('coder', listPlaybooks(ws, dir)) as Skill;
    expect(before.body).not.toContain('house-rules');
    expect(after.body).toContain('house-rules');
    expect(after.references.map((r) => r.file)).toContain('references/house-rules.md');
    expect(after.references).toHaveLength(before.references.length + 1);
  });

  it('matches the real playbooks/ folder for both roles', () => {
    const all = listPlaybooks(join(tmp(), 'ws'));
    for (const role of ['investigator', 'coder'] as const) {
      const want = all.filter((p) => p.status === 'active' && (p.roles.length === 0 || p.roles.includes(role))).map((p) => `references/${p.name}.md`).sort();
      const r = playbookRouter(role, all) as Skill;
      expect(r.references.map((x) => x.file).sort()).toEqual(want);
    }
  });

  it('says the playbook in the brief stays the primary procedure', () => {
    const r = router(engine({ a: pb('a', 'active', '[coder]') }), 'coder');
    expect(r.body).toMatch(/primary procedure/);
  });
});

describe('delivery to the sandbox', () => {
  const world = () => {
    const w = makeWorld();
    w.ctx.config.agent.skills = { ...SETTINGS };
    return w;
  };

  it('does nothing at all when skills are off (the default)', () => {
    const w = makeWorld();
    expect(w.ctx.config.agent.skills.enabled).toBe(false);
    const run = tmp();
    const d = prepareSkills(w.ctx, 'coder', run);
    expect(d).toEqual({ mounts: [], line: '', names: [], dropped: [] });
    expect(readdirSync(run)).toEqual([]);
  });

  it('writes a read-only-mounted copy for the coder and the investigator, with an audit file and a brief line', () => {
    const w = world();
    for (const role of ['investigator', 'coder']) {
      const run = tmp();
      const d = prepareSkills(w.ctx, role, run);
      expect(d.mounts).toEqual([{ host: join(run, 'skills'), container: SKILLS_MOUNT }]);
      expect(SKILLS_MOUNT).toBe('/workspace/.claude/skills');
      expect(d.line).toContain('/workspace/.claude/skills');
      expect(d.line).toMatch(/this brief and your playbook come first/);
      for (const n of d.names) expect(statSync(join(run, 'skills', n, 'SKILL.md')).mode & 0o222).toBe(0o200);
      const audit = JSON.parse(readFileSync(join(run, 'skills.json'), 'utf8')) as { role: string; skills: { name: string; sha256: string }[] };
      expect(audit.role).toBe(role);
      expect(audit.skills.map((s) => s.name)).toEqual(d.names);
    }
  });

  it('gives the reviewer no mount and no line, even with skills on', () => {
    const w = world();
    const run = tmp();
    expect(prepareSkills(w.ctx, 'reviewer', run)).toEqual({ mounts: [], line: '', names: [], dropped: [] });
    expect(readdirSync(run)).toEqual([]);
  });

  it('writes no frontmatter field the agent could act on, and no file that is not markdown', () => {
    const w = world();
    const run = tmp();
    const d = prepareSkills(w.ctx, 'coder', run);
    const walk = (p: string): string[] => readdirSync(p, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(p, e.name)) : [join(p, e.name)]));
    for (const f of walk(join(run, 'skills'))) {
      expect(f).toMatch(/\.md$/);
      if (f.endsWith('SKILL.md')) expect(readFileSync(f, 'utf8').split('---')[1]).not.toMatch(/allowed-tools|hooks|model|disable-model-invocation|paths/);
    }
    expect(d.names.length).toBeGreaterThan(0);
  });

  it('builds the brief line from the chosen skills, and nothing for none', () => {
    expect(skillsBriefLine([])).toBe('');
    const s = checkSkill('x', 'workspace', [{ path: 'SKILL.md', text: md('x') }]) as Skill;
    expect(skillsBriefLine([s])).toContain('`x`');
    expect(skillsBriefLine([s])).toMatch(/never widens what you may change/);
  });

  it('writes a skill\'s extra files at the path the skill links to', () => {
    const out = tmp();
    const s = checkSkill('x', 'workspace', [{ path: 'SKILL.md', text: md('x') }, { path: 'SIDE.md', text: 's' }, { path: 'references/r.md', text: 'r' }]) as Skill;
    expect(writeSkills(out, [s]).sort()).toEqual(['x/SIDE.md', 'x/SKILL.md', 'x/references/r.md']);
  });
});

describe('the launcher mounts skills read-only and nowhere else', () => {
  it('adds a :ro bind mount under /workspace', () => {
    expect(readOnlyMountArgs([{ host: '/tmp/run/skills', container: SKILLS_MOUNT }])).toEqual(['-v', '/tmp/run/skills:/workspace/.claude/skills:ro']);
    expect(readOnlyMountArgs([])).toEqual([]);
  });

  it('refuses a mount outside /workspace, a path with .., and a path that could add a mount option', () => {
    for (const container of ['/etc/skills', '/workspace', '/workspace/../etc', '/workspace/a:rw', '/workspace/a,b', '/workspace/a b']) {
      expect(() => readOnlyMountArgs([{ host: '/tmp/x', container }])).toThrow(/refusing a read-only mount/);
    }
    expect(() => readOnlyMountArgs([{ host: '/tmp/x:rw', container: SKILLS_MOUNT }])).toThrow(/refusing/);
  });
});

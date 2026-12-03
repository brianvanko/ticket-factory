import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FACTORY_ROOT, type Context } from '../config.js';
import { findSecrets } from '../sandbox/secret-screen.js';
import { listPlaybooks } from './playbooks.js';

/**
 * Agent Skills for the sandbox agents: folders with a SKILL.md (the agentskills.io format Claude Code reads from .claude/skills).
 * They are INSTRUCTIONS, reviewed by a person and pinned: no scripts and no executable files, ever. Claude Code gives a local skill
 * real powers (an `allowed-tools` grant, hooks, a model override, and `!` commands that run when the skill loads), so every skill is
 * validated, and what reaches an agent is a rewritten copy that keeps only the name and the description.
 *
 * Sources, in order, a later one replacing an earlier one of the same name:
 *   factory    `<engine>/skills/<name>/`                      written for this project
 *   vendored   `<engine>/skills/vendor/pstack/<name>/`        copied from pstack, pinned by `skills.lock.json`
 *   generated  built in code from the briefs and playbooks   so a skill can never drift from the rule it quotes
 *   workspace  `<workspace>/skills/<name>/`                   the owner's own
 *
 * Only the investigator and the coder get skills. The reviewer gets none, so its view of a change stays independent.
 */

export type SkillRole = 'investigator' | 'coder';
export type SkillSource = 'factory' | 'vendored' | 'generated' | 'workspace';

export const SKILL_ROLES: SkillRole[] = ['investigator', 'coder'];
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_FILES = 12;
export const MAX_SKILL_BYTES = 256 * 1024;
export const MAX_DESCRIPTION = 300;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface Skill {
  name: string;
  description: string;
  roles: SkillRole[];
  source: SkillSource;
  /** The text after the frontmatter, exactly as written. */
  body: string;
  /** Every file besides SKILL.md, by path inside the skill (`references/x.md`, or a `.md` beside SKILL.md that it links to). */
  references: { file: string; text: string }[];
  bytes: number;
  /** Frontmatter fields that were present and are not delivered (`allowed-tools`, `hooks` and so on). */
  ignored: string[];
}

export interface SkillProblem {
  name: string;
  source: SkillSource;
  reason: string;
}

export interface SkillSet {
  skills: Skill[];
  problems: SkillProblem[];
  lock: { ok: boolean; problems: string[] };
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/** The frontmatter of a SKILL.md as plain strings, and the body after it. Null when the file does not open with a frontmatter block. */
export function parseSkillFile(text: string): { meta: Record<string, string>; body: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]!] = kv[2]!.trim();
  }
  return { meta, body: m[2]! };
}

/** A frontmatter scalar: a double-quoted string (YAML escapes are the JSON ones for what skills use), a single-quoted one, or plain text. */
export function scalar(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

/**
 * Text that would make Claude Code run a command when the skill loads: `!` followed by a backtick command at the start of a word, or a
 * fenced block opened with three backticks and `!`. A skill that contains it is rejected.
 */
export const INJECTION = /(^|[\s(>])!`[^`\n]+`|^\s*```!/m;

function rolesOf(raw: string | undefined): SkillRole[] | string {
  if (raw === undefined) return [...SKILL_ROLES];
  const items = raw.replace(/[[\]]/g, '').split(',').map((s) => scalar(s)).filter(Boolean);
  if (items.length === 0) return 'roles is empty';
  const bad = items.filter((r) => !SKILL_ROLES.includes(r as SkillRole));
  if (bad.length > 0) return `roles may only be investigator or coder (not ${bad.join(', ')}); the reviewer gets no skills`;
  return [...new Set(items)] as SkillRole[];
}

/** Checks one skill's text. Returns the skill, or why it is refused. `ignored` lists the frontmatter fields that will not be delivered. */
export function checkSkill(
  name: string,
  source: SkillSource,
  files: { path: string; text: string }[],
  defaults: { roles?: SkillRole[]; maxFiles?: number } = {},
): Skill | string {
  if (!NAME.test(name)) return `the folder name "${name}" is not a valid skill name (lowercase letters, digits and hyphens)`;
  const maxFiles = defaults.maxFiles ?? MAX_FILES;
  if (files.length > maxFiles) return `${files.length} files; the limit is ${maxFiles}`;
  const total = files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
  if (total > MAX_SKILL_BYTES) return `${total} bytes in all; the limit is ${MAX_SKILL_BYTES}`;
  for (const f of files) {
    if (Buffer.byteLength(f.text) > MAX_FILE_BYTES) return `${f.path} is over ${MAX_FILE_BYTES} bytes`;
    if (INJECTION.test(f.text)) return `${f.path} contains a command that would run when the skill loads (a backtick command after "!")`;
    if (findSecrets(f.text).length > 0) return `${f.path} contains what looks like a credential`;
  }
  const main = files.find((f) => f.path === 'SKILL.md');
  if (!main) return 'no SKILL.md';
  const parsed = parseSkillFile(main.text);
  if (!parsed) return 'SKILL.md does not open with a frontmatter block';
  if (!parsed.meta.name) return 'the frontmatter has no name';
  if (scalar(parsed.meta.name) !== name) return `the frontmatter name "${scalar(parsed.meta.name)}" is not the folder name "${name}"`;
  const description = scalar(parsed.meta.description ?? '');
  if (!description) return 'the frontmatter has no description';
  if (description.length > MAX_DESCRIPTION) return `the description is ${description.length} characters; the limit is ${MAX_DESCRIPTION}`;
  if (/[\r\n\0]/.test(description)) return 'the description must be one line';
  const roles = parsed.meta.roles === undefined && defaults.roles ? defaults.roles : rolesOf(parsed.meta.roles);
  if (typeof roles === 'string') return roles;
  const ignored = Object.keys(parsed.meta).filter((k) => !['name', 'description', 'roles'].includes(k));
  const references = files.filter((f) => f.path !== 'SKILL.md').map((f) => ({ file: f.path, text: f.text }));
  return { name, description, roles, source, body: parsed.body, references, bytes: total, ignored };
}

/** Reads one skill folder from disk, refusing anything that is not a plain .md file in the two places a skill may keep files. */
export function readSkillDir(dir: string, name: string, source: SkillSource, defaults: { roles?: SkillRole[] } = {}): Skill | string {
  const files: { path: string; text: string }[] = [];
  const stack: string[] = [''];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(join(dir, rel));
    } catch {
      return `cannot read ${rel || 'the folder'}`;
    }
    for (const e of entries.sort()) {
      const path = rel ? `${rel}/${e}` : e;
      if (e.includes('..') || e.startsWith('.')) return `${path}: a hidden or relative name`;
      const st = lstatSync(join(dir, path));
      if (st.isSymbolicLink()) return `${path} is a symbolic link`;
      if (st.isDirectory()) {
        if (path !== 'references') return `${path}: only a references folder is allowed`;
        stack.push(path);
        continue;
      }
      if (!st.isFile()) return `${path} is not a regular file`;
      if ((st.mode & 0o111) !== 0) return `${path} is executable`;
      if (!/\.md$/.test(e)) return `${path} is not a .md file (skills are instructions only: no scripts, no data files)`;
      if (st.size > MAX_FILE_BYTES) return `${path} is over ${MAX_FILE_BYTES} bytes`;
      files.push({ path, text: readFileSync(join(dir, path), 'utf8') });
    }
  }
  return checkSkill(name, source, files, defaults);
}

/* ------------------------------------------------------------------ the lock on the vendored files */

export interface SkillOrigin {
  repo: string;
  commit: string;
  date: string;
  license: string;
}

/** One origin per folder under `skills/vendor/` (pstack, mattpocock), and the hash of every file in them. */
export interface SkillLock {
  sources: Record<string, SkillOrigin>;
  files: Record<string, string>;
}

/** The vendor folders that exist, sorted, so both sources are loaded and locked the same way. */
export const vendorFolders = (skillsDir: string): string[] =>
  existsSync(join(skillsDir, 'vendor'))
    ? readdirSync(join(skillsDir, 'vendor'), { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort()
    : [];

const isProvenance = (file: string): boolean => /^vendor\/[^/]+\/SOURCE\.md$/.test(file);

const listAll = (dir: string, prefix = ''): string[] =>
  existsSync(join(dir, prefix))
    ? readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listAll(dir, `${prefix}${e.name}/`) : [`${prefix}${e.name}`]))
    : [];

/** Every vendored file against the lock: a change, an extra file or a missing one is a problem, so a change is always a reviewed one. */
export function verifyLock(skillsDir: string): { ok: boolean; problems: string[]; bad: Set<string> } {
  const problems: string[] = [];
  const bad = new Set<string>();
  const lockFile = join(skillsDir, 'skills.lock.json');
  const vendorDir = join(skillsDir, 'vendor');
  const present = listAll(vendorDir).map((f) => `vendor/${f}`).filter((f) => !isProvenance(f));
  if (!existsSync(lockFile)) {
    if (present.length > 0) problems.push('there are vendored skills and no skills.lock.json');
    return { ok: problems.length === 0, problems, bad };
  }
  let lock: SkillLock;
  try {
    lock = JSON.parse(readFileSync(lockFile, 'utf8')) as SkillLock;
  } catch {
    return { ok: false, problems: ['skills.lock.json is not valid JSON'], bad };
  }
  // "<vendor folder>/<skill>", because two sources may each carry a skill of the same name.
  const skillOf = (file: string): string => `${file.split('/')[1] ?? ''}/${file.split('/')[2] ?? ''}`;
  for (const [file, hash] of Object.entries(lock.files ?? {})) {
    const abs = join(skillsDir, file);
    if (!existsSync(abs)) {
      problems.push(`${file} is in the lock and missing`);
      bad.add(skillOf(file));
    } else if (sha256(readFileSync(abs)) !== hash) {
      problems.push(`${file} changed without the lock being updated`);
      bad.add(skillOf(file));
    }
  }
  for (const file of present) {
    if (!(file in (lock.files ?? {}))) {
      problems.push(`${file} is not in the lock`);
      bad.add(skillOf(file));
    }
  }
  return { ok: problems.length === 0, problems, bad };
}

/**
 * Records the hash of every vendored file. Run only after a person has read the change (`factory skills lock`): the lock is what makes a
 * change to a vendored file visible in review. SOURCE.md is provenance, not a skill file, and is not hashed.
 */
export function writeLock(skillsDir: string, sources: SkillLock['sources']): SkillLock {
  const files: Record<string, string> = {};
  for (const f of listAll(join(skillsDir, 'vendor')).sort()) {
    if (isProvenance(`vendor/${f}`)) continue;
    files[`vendor/${f}`] = sha256(readFileSync(join(skillsDir, 'vendor', f)));
  }
  for (const v of vendorFolders(skillsDir)) if (!sources[v]) throw new Error(`vendor/${v} has no origin: give it one in skills.lock.json first`);
  const lock: SkillLock = { sources, files };
  writeFileSync(join(skillsDir, 'skills.lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  return lock;
}

/* ------------------------------------------------------------------ skills generated from the briefs and playbooks */

/** The text from the line that starts with `start` up to, not including, the line that starts with `end` (or the end of the text). */
export function section(text: string, start: string, end?: string): string | null {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith(start));
  if (i < 0) return null;
  let j = lines.length;
  if (end !== undefined) {
    const k = lines.findIndex((l, n) => n > i && l.startsWith(end));
    if (k < 0) return null;
    j = k;
  }
  return lines.slice(i, j).join('\n').trim();
}

/** Up to and including the first fenced block after `start`. */
function throughFirstFence(text: string, start: string): string | null {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith(start));
  if (i < 0) return null;
  let open = false;
  for (let n = i; n < lines.length; n++) {
    if (lines[n]!.startsWith('```')) {
      if (open) return lines.slice(i, n + 1).join('\n').trim();
      open = true;
    }
  }
  return null;
}

/**
 * Skills built from the text the agents already follow, at load time, so they cannot drift from it. A section that cannot be found
 * (a brief was reworded) makes the skill a reported problem instead of a stale copy.
 */
export function generatedSkills(root: string, workspaceDir?: string): { skills: Skill[]; problems: SkillProblem[] } {
  const skills: Skill[] = [];
  const problems: SkillProblem[] = [];
  const read = (f: string): string => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
  const investigator = read('src/agents/briefs/investigator.md');
  const coder = read('src/agents/briefs/coder.md');
  const common = read('src/agents/briefs/common.md');
  const campaign = read('playbooks/multi-phase-plan.md');
  const add = (name: string, description: string, roles: SkillRole[], parts: (string | null)[], missing: string): void => {
    if (parts.some((p) => !p)) {
      problems.push({ name, source: 'generated', reason: missing });
      return;
    }
    const body = `# ${name}\n\nQuoted from the factory's own briefs and playbooks, so it is always what they say. If this and your brief ever differ, the brief is right.\n\n${parts.join('\n\n')}\n`;
    const r = checkSkill(name, 'generated', [{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nroles: [${roles.join(', ')}]\n---\n${body}` }]);
    if (typeof r === 'string') problems.push({ name, source: 'generated', reason: r });
    else skills.push(r);
  };
  add(
    'factory-plan-json',
    'Use when you write /workspace/out/plan.json: the exact plan shape, the requirements list, and the campaign shape for a multi-step change. Quoted from the brief, so it cannot drift.',
    ['investigator'],
    [
      section(investigator, 'Write /workspace/out/plan.json with exactly this shape:', 'If the work cannot be done safely'),
      throughFirstFence(campaign, 'Write plan.json with `repos: []` and a `campaign` object'),
    ],
    'a section of the investigator brief or of the multi-phase-plan playbook was not found',
  );
  add(
    'factory-coder-notes',
    'Use when you write /workspace/out/evidence.json at the end of a coding run: the exact shape of the notes, including proofs per requirement, criteria and design. Quoted from the brief.',
    ['coder'],
    [section(coder, 'When done, write /workspace/out/evidence.json:')],
    'the "When done" section of the coder brief was not found',
  );
  add(
    'factory-evidence-rules',
    'Use before you say anything is done: your claims are not evidence, the verification plane re-runs everything itself, and what it counts and ignores.',
    ['investigator', 'coder'],
    [
      section(common, '- Your claims are not evidence.', '- Write only inside /workspace.'),
      'What the plane counts: its own runs of the repo\'s checks, of journeys and of hidden cases, on the exact commits. A test you added counts only if the plane sees it fail on the base commit and pass on yours. What it ignores: what you say you ran, what you say passed, and anything you saw in a browser. List only commands you really ran, with their real exit codes, and put what you could not check in `notProvenYet`.',
    ],
    'the evidence rule of the common brief was not found',
  );
  for (const role of SKILL_ROLES) {
    const r = playbookRouter(role, listPlaybooks(workspaceDir ?? join(root, '.no-workspace'), join(root, 'playbooks')));
    if (typeof r === 'string') problems.push({ name: 'factory-playbooks', source: 'generated', reason: `${role}: ${r}` });
    else skills.push(r);
  }
  return { skills, problems };
}

/** The first heading of a playbook, without the "Playbook:" prefix: what it is for, in a few words. */
const titleOf = (body: string, fallback: string): string => (/^#\s+(?:Playbook:\s*)?(.+)$/m.exec(body)?.[1] ?? fallback).trim().slice(0, 120);

/**
 * A router for one role, in the manner of pstack's poteto-mode: a short SKILL.md that says when to open a second playbook, with one
 * reference file per playbook that fits the role. Generated from `playbooks/` (and the workspace's own) every time, so a new playbook
 * file changes the router with no hand edit. A playbook marked `status: reference` is listed as NOT runnable and gets no file. The one
 * playbook the ticket's label or kind chose stays in the brief as the primary procedure; the router never replaces it.
 */
export function playbookRouter(role: SkillRole, playbooks: ReturnType<typeof listPlaybooks>): Skill | string {
  const fits = playbooks.filter((p) => p.roles.length === 0 || p.roles.includes(role));
  const runnable = fits.filter((p) => p.status === 'active').sort((a, b) => a.name.localeCompare(b.name));
  const reference = fits.filter((p) => p.status === 'reference').sort((a, b) => a.name.localeCompare(b.name));
  if (runnable.length === 0) return 'no runnable playbook for this role';
  const rows = runnable.map((p) => `| \`${p.name}\` | ${titleOf(p.body, p.name).replace(/\|/g, '/')} | references/${p.name}.md |`);
  const body = [
    '# factory-playbooks',
    '',
    "Your brief already carries ONE playbook, chosen by the ticket's label or kind. It is your primary procedure and the source of truth for the rules: this router never replaces it and never widens what you may change.",
    '',
    'Use this when the work turns out to be a different kind from the one the ticket named (a bug fix that is really a performance problem, a change that needs a plan of several steps, a dependency that must be raised). Match the part of the work to a playbook below and open its file under references/ for the steps. Open one only when the task matches; do not read them all.',
    '',
    `## Playbooks you can follow (${role})`,
    '',
    '| playbook | for | file |',
    '| --- | --- | --- |',
    ...rows,
    '',
    ...(reference.length > 0
      ? [
          '## Written down but NOT runnable',
          '',
          'The factory cannot do this work yet. Do not improvise it: say so plainly in your output (an investigator writes `needsInfo`; a coder lists it in `notProvenYet`).',
          '',
          ...reference.map((p) => `- \`${p.name}\`: ${p.needs ? p.needs.replace(/\s+/g, ' ').slice(0, 200) : 'not runnable yet'}`),
          '',
        ]
      : []),
  ].join('\n');
  const description = `Use when the work turns out to be a different kind from the playbook in your brief: a router to the other ${role} playbooks (${runnable.map((p) => p.name).join(', ')}), opened one at a time. Generated from playbooks/.`.slice(0, MAX_DESCRIPTION);
  const files = [
    { path: 'SKILL.md', text: `---\nname: factory-playbooks\ndescription: ${JSON.stringify(description)}\nroles: [${role}]\n---\n${body}\n` },
    ...runnable.map((p) => ({ path: `references/${p.name}.md`, text: `${p.body}\n` })),
  ];
  return checkSkill('factory-playbooks', 'generated', files, { maxFiles: 40 });
}

/* ------------------------------------------------------------------ loading, choosing and delivering */

export interface SkillDirs {
  engine: string;
  /** The owner's own skills folder, `<workspace>/skills`. */
  workspace: string;
  /** The workspace folder itself, for the playbooks it adds or replaces. */
  workspaceRoot?: string;
  /** The engine root, for the generated skills. */
  root: string;
}

export const dirsFor = (ctx: Pick<Context, 'paths'>): SkillDirs => ({ engine: join(FACTORY_ROOT, 'skills'), workspace: join(ctx.paths.workspace, 'skills'), workspaceRoot: ctx.paths.workspace, root: FACTORY_ROOT });

function loadFolder(parent: string, source: SkillSource, set: Map<string, Skill>, problems: SkillProblem[], roleDefaults: Record<string, SkillRole[]> = {}, skip: Set<string> = new Set()): void {
  if (!existsSync(parent)) return;
  for (const e of readdirSync(parent, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() || e.name === 'vendor' || e.name.startsWith('.')) continue;
    if (skip.has(e.name)) {
      problems.push({ name: e.name, source, reason: 'a vendored file changed without skills.lock.json being updated (see `factory skills`)' });
      continue;
    }
    const r = readSkillDir(join(parent, e.name), e.name, source, { roles: roleDefaults[e.name] });
    if (typeof r === 'string') problems.push({ name: e.name, source, reason: r });
    else set.set(r.name, r);
  }
}

/** Every skill from every source, validated. A skill that fails is listed in `problems` and is never delivered. */
export function loadSkills(dirs: SkillDirs): SkillSet {
  const set = new Map<string, Skill>();
  const problems: SkillProblem[] = [];
  const lock = verifyLock(dirs.engine);
  let roles: Record<string, SkillRole[]> = {};
  try {
    roles = JSON.parse(readFileSync(join(dirs.engine, 'skills.roles.json'), 'utf8')) as Record<string, SkillRole[]>;
  } catch {
    /* every vendored skill then defaults to both roles */
  }
  loadFolder(dirs.engine, 'factory', set, problems);
  // A skill name is unique across sources: when pstack and mattpocock both carry `tdd`, the second one loaded would silently replace the
  // first, so a clash is reported and the first (alphabetical vendor folder) wins. The vendored set avoids clashes on purpose.
  for (const v of vendorFolders(dirs.engine)) {
    const bad = new Set([...lock.bad].filter((b) => b.startsWith(`${v}/`)).map((b) => b.slice(v.length + 1)));
    const before = new Set(set.keys());
    const sub = new Map<string, Skill>();
    loadFolder(join(dirs.engine, 'vendor', v), 'vendored', sub, problems, roles, bad);
    for (const [name, s] of sub) {
      if (before.has(name) && set.get(name)?.source === 'vendored') problems.push({ name, source: 'vendored', reason: `vendor/${v} carries a skill named ${name} that another vendor folder already provides` });
      else set.set(name, s);
    }
  }
  const generated = generatedSkills(dirs.root, dirs.workspaceRoot);
  // The router exists once per role under one name, so those are kept apart by role.
  for (const s of generated.skills) set.set(s.name === 'factory-playbooks' ? `${s.name}:${s.roles.join(',')}` : s.name, s);
  problems.push(...generated.problems);
  loadFolder(dirs.workspace, 'workspace', set, problems);
  return { skills: [...set.values()], problems, lock: { ok: lock.ok, problems: lock.problems } };
}

/** The skills one agent may be offered. The reviewer, and every role but the investigator and the coder, gets none. */
export function selectSkills(set: SkillSet, role: string, cfg: Context['config']['agent']['skills']): { chosen: Skill[]; dropped: string[] } {
  if (role !== 'investigator' && role !== 'coder') return { chosen: [], dropped: [] };
  const fits = set.skills.filter((s) => s.roles.includes(role) && (s.source !== 'vendored' || cfg.vendored.length === 0 || cfg.vendored.includes(s.name)) && (s.source !== 'workspace' || cfg.workspace));
  const rank = (s: Skill): number => ({ generated: 0, factory: 1, workspace: 2, vendored: 3 })[s.source];
  const ordered = [...fits].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return { chosen: ordered.slice(0, cfg.maxSkills), dropped: ordered.slice(cfg.maxSkills).map((s) => s.name) };
}

/** The copy an agent gets: frontmatter reduced to the name and the description (every other field, including `allowed-tools` and `hooks`, is dropped), the body as written. */
export function renderSkillMd(skill: Skill): string {
  return `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n${skill.body.startsWith('\n') ? skill.body.slice(1) : skill.body}`;
}

/** Writes the chosen skills under `dir`: `<name>/SKILL.md` and `<name>/references/*.md`, readable by everyone and writable by no one but the owner. */
export function writeSkills(dir: string, skills: Skill[]): string[] {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const s of skills) {
    mkdirSync(join(dir, s.name), { recursive: true });
    const main = join(dir, s.name, 'SKILL.md');
    writeFileSync(main, renderSkillMd(s));
    chmodSync(main, 0o644);
    written.push(relative(dir, main));
    for (const r of s.references) {
      const f = join(dir, s.name, r.file);
      mkdirSync(join(f, '..'), { recursive: true });
      writeFileSync(f, r.text);
      chmodSync(f, 0o644);
      written.push(relative(dir, f));
    }
  }
  return written;
}

/** Where Claude Code looks for project skills when it starts in /workspace. */
export const SKILLS_MOUNT = '/workspace/.claude/skills';

/** The one line the brief gets. Built here from the chosen skills, never copied by hand. Empty when there are none. */
export function skillsBriefLine(skills: Skill[]): string {
  if (skills.length === 0) return '';
  return `## Skills\n\nThese skills are available to you (read-only, at ${SKILLS_MOUNT}): ${skills.map((s) => `\`${s.name}\``).join(', ')}. Use one when its description fits. A skill is guidance: this brief and your playbook come first, and a skill never widens what you may change.`;
}

export interface Delivery {
  mounts: { host: string; container: string }[];
  line: string;
  names: string[];
  dropped: string[];
}

/** Everything the runner needs for one role: the mount, the brief line and the names. Nothing when skills are off or none apply. */
export function prepareSkills(ctx: Context, role: string, runDir: string, dirs: SkillDirs = dirsFor(ctx)): Delivery {
  const none: Delivery = { mounts: [], line: '', names: [], dropped: [] };
  if (!ctx.config.agent.skills.enabled) return none;
  const { chosen, dropped } = selectSkills(loadSkills(dirs), role, ctx.config.agent.skills);
  if (chosen.length === 0) return none;
  const host = join(runDir, 'skills');
  writeSkills(host, chosen);
  writeFileSync(join(runDir, 'skills.json'), JSON.stringify({ role, skills: chosen.map((s) => ({ name: s.name, source: s.source, bytes: s.bytes, sha256: sha256(renderSkillMd(s)) })), dropped }, null, 2));
  return { mounts: [{ host, container: SKILLS_MOUNT }], line: skillsBriefLine(chosen), names: chosen.map((s) => s.name), dropped };
}

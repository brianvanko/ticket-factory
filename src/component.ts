import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Context } from './config.js';
import { addToServiceMap, detectRepo, gitFacts, serviceMapEntry } from './onboard.js';
import { must } from './util/exec.js';

/**
 * The owner's spec for a component that does not exist yet. The owner decides what it is for, its interface and its
 * structure, and writes the tests that decide whether it works. The factory makes an empty repo, adds it to the workspace and
 * files one feature ticket. The coder fills in the code; the plane holds it to the owner's hidden acceptance tests.
 */
export const ComponentSpecSchema = z
  .object({
    /** The feature ticket's id, for example COMP-1. */
    id: z.string().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/, 'the id must look like COMP-1'),
    name: z.string().regex(/^[a-z][a-z0-9-]*$/, 'the name must be lowercase letters, digits and dashes'),
    ecosystem: z.enum(['node', 'python', 'go', 'rust']),
    purpose: z.string().min(1),
    /** The public surface: functions, routes or commands, with their inputs and outputs. */
    interface: z.string().min(1),
    /** Layout and design choices the owner has made. The coder is told to follow them. */
    structure: z.string().optional(),
    /** Where to create the repo, relative to the workspace. Default: next to it, named after the component. */
    dir: z.string().optional(),
    github: z.string().regex(/^[^/\s]+\/[^/\s]+$/).optional(),
    acceptance: z
      .object({
        /** A folder of journey JSON files, for a component that has a stack. Relative to the spec file. */
        cases: z.string().optional(),
        /** A folder of test files laid over the new repo's own layout. Relative to the spec file. */
        tests: z.string().optional(),
      })
      .refine((a) => a.cases || a.tests, 'give acceptance cases, acceptance tests, or both: a feature without them cannot pass the gate'),
  })
  .strict();
export type ComponentSpec = z.infer<typeof ComponentSpecSchema>;

const SCAFFOLD: Record<ComponentSpec['ecosystem'], (name: string) => Record<string, string>> = {
  node: (name) => ({ 'package.json': `${JSON.stringify({ name, version: '0.0.0', private: true, scripts: { test: 'node --test' } }, null, 2)}\n`, '.gitignore': 'node_modules\n' }),
  python: () => ({ 'requirements.txt': 'pytest\n', 'tests/.gitkeep': '', '.gitignore': '__pycache__/\n.venv/\n*.pyc\n' }),
  go: (name) => ({ 'go.mod': `module example.com/${name}\n\ngo 1.22\n`, '.gitignore': '' }),
  rust: (name) => ({ 'Cargo.toml': `[package]\nname = "${name}"\nversion = "0.0.0"\nedition = "2021"\n`, 'src/lib.rs': '', '.gitignore': 'target\n' }),
};

export interface ComponentResult {
  repoDir: string;
  ticketFile: string;
  acceptanceDir: string;
  notes: string[];
}

export async function createComponent(ctx: Context, specFile: string): Promise<ComponentResult> {
  const specPath = resolve(specFile);
  const spec = ComponentSpecSchema.parse(parse(readFileSync(specPath, 'utf8')));
  if (ctx.serviceMap.repos[spec.name]) throw new Error(`${spec.name} is already in the service map`);
  const ws = ctx.paths.workspace;
  const repoDir = resolve(ws, spec.dir ?? `../${spec.name}`);
  if (existsSync(repoDir) && readdirSync(repoDir).length > 0) throw new Error(`${repoDir} already exists and is not empty`);
  const ticketFile = join(ws, 'tickets', `${spec.id}.json`);
  if (existsSync(ticketFile)) throw new Error(`ticket ${spec.id} already exists`);
  const acceptanceDir = join(ws, 'acceptance', spec.id);
  if (existsSync(acceptanceDir)) throw new Error(`${acceptanceDir} already exists`);
  const here = dirname(specPath);
  const casesDir = spec.acceptance.cases ? resolve(here, spec.acceptance.cases) : undefined;
  const testsDir = spec.acceptance.tests ? resolve(here, spec.acceptance.tests) : undefined;
  if (casesDir && !(existsSync(casesDir) && readdirSync(casesDir).some((f) => f.endsWith('.json')))) throw new Error(`no journey .json files in ${casesDir}`);
  if (testsDir && !(existsSync(testsDir) && readdirSync(testsDir).length > 0)) throw new Error(`no test files in ${testsDir}`);

  // The empty repo: a manifest so the factory can tell the ecosystem, a README that carries the spec, one commit. No CI file:
  // CI is protected from agents, so the owner adds it.
  const files: Record<string, string> = {
    ...SCAFFOLD[spec.ecosystem](spec.name),
    'README.md': `# ${spec.name}\n\n${spec.purpose}\n\n## Interface\n\n${spec.interface}\n${spec.structure ? `\n## Structure (decided by the owner)\n\n${spec.structure}\n` : ''}`,
  };
  mkdirSync(repoDir, { recursive: true });
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(repoDir, f)), { recursive: true });
    writeFileSync(join(repoDir, f), c);
  }
  await must('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  await must('git', ['add', '-A'], { cwd: repoDir });
  await must('git', ['-c', 'user.name=factory', '-c', 'user.email=factory@localhost', 'commit', '-q', '-m', `Scaffold ${spec.name} (factory component new)`], { cwd: repoDir });

  const d = detectRepo(repoDir, spec.name);
  Object.assign(d, await gitFacts(repoDir), spec.github ? { github: spec.github } : {});
  addToServiceMap(join(ws, 'service-map.yaml'), spec.name, serviceMapEntry(d, repoDir, ws));

  mkdirSync(acceptanceDir, { recursive: true });
  if (casesDir) {
    readdirSync(casesDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .forEach((f, i) => cpSync(join(casesDir, f), join(acceptanceDir, `${String(i + 1).padStart(3, '0')}-${basename(f)}`)));
  }
  if (testsDir) cpSync(testsDir, join(acceptanceDir, 'overlay', spec.name), { recursive: true });

  mkdirSync(dirname(ticketFile), { recursive: true });
  writeFileSync(
    ticketFile,
    JSON.stringify(
      {
        id: spec.id,
        title: `New component: ${spec.name}`,
        description: [
          `Build the new component \`${spec.name}\` (${spec.ecosystem}) in its repo, which has only a manifest and a README so far.`,
          '',
          '## Purpose',
          spec.purpose,
          '',
          '## Interface (decided by the owner; build exactly this)',
          spec.interface,
          spec.structure ? `\n## Structure (decided by the owner; follow it)\n${spec.structure}` : '',
          '',
          'Write your own tests for what you build. The owner has also written acceptance tests that you cannot see; they test the interface above, so build to it and do not guess at anything else. Do not add CI files, deploy files or dependencies you do not need.',
        ]
          .filter((l) => l !== '')
          .join('\n'),
        kind: 'feature',
        labels: ['factory', 'new-component', 'playbook:component'],
      },
      null,
      2,
    ),
  );
  const notes = [
    `Created ${repoDir} with one commit, and added ${spec.name} to the service map.`,
    `Ticket ${spec.id} is at ${ticketFile}; the owner's acceptance material is at ${acceptanceDir} (agents never see it).`,
    `The repo has no CI and no stack yet. Add CI yourself if you want it, and run \`factory discover ${spec.name}\` after the first change merges to give it journeys.`,
    `Run it with: factory queue add ${spec.id}`,
  ];
  return { repoDir, ticketFile, acceptanceDir, notes };
}

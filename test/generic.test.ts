import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The engine is generic: it names no project it works on. Everything about a project lives in that project's workspace, and the one
 * page that names the projects the factory has been run on is docs/pilots.md. This test fails when a project's name appears in code,
 * the playbooks, the skills, the CI workflows, or the main docs, so pointing the factory at a different project never means
 * cleaning up after the last one.
 */
const root = join(__dirname, '..');
// Project names to refuse come from the owner, not from this repository: FACTORY_DENY_NAMES (comma-separated regular expressions)
// or one regular expression per line in ~/.factory/deny-names.txt. With neither set, the list is empty and this test checks nothing.
const DENY: RegExp[] = [
  ...(process.env.FACTORY_DENY_NAMES ?? "").split(",").filter(Boolean),
  ...(existsSync(join(homedir(), ".factory", "deny-names.txt")) ? readFileSync(join(homedir(), ".factory", "deny-names.txt"), "utf8").split("\n").filter(Boolean) : []),
].map((p) => new RegExp(p, "i"));
// The repository's own address is not a project it works on.
const ALLOW_LINE = [/brianvanko\/factory/];

const CODE_DIRS = ['src', 'docker', 'skills', 'playbooks', '.github', 'mcp'];
const DOC_FILES = ['README.md', 'AGENTS.md', 'docs/runbook.md', 'docs/glossary.md', 'docs/cloud.md', 'docs/capabilities.md', 'docs/architecture.md', 'docs/setup.md', 'docs/evidence-and-sandbox.md', 'docs/reference.md'];
const TEXT = new Set(['.ts', '.js', '.mjs', '.cjs', '.md', '.yaml', '.yml', '.json', '.sh', '.txt', '']);

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...files(p));
    else if (TEXT.has(extname(name)) && st.size < 400_000) out.push(p);
  }
  return out;
}

function offenders(paths: string[]): string[] {
  const hits: string[] = [];
  for (const p of paths) {
    readFileSync(p, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (ALLOW_LINE.some((a) => a.test(line))) return;
        const bad = DENY.find((d) => d.test(line));
        if (bad) hits.push(`${p.slice(root.length + 1)}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
  }
  return hits;
}

describe('the engine stays generic', () => {
  it('names no project in code, playbooks, skills, workflows or the MCP catalogue', () => {
    const paths = CODE_DIRS.flatMap((d) => {
      try {
        return files(join(root, d));
      } catch {
        return [];
      }
    });
    expect(offenders(paths)).toEqual([]);
  });

  it('names no project in the main docs (docs/pilots.md is the one page that may)', () => {
    expect(offenders(DOC_FILES.map((f) => join(root, f)))).toEqual([]);
  });

  it('keeps the exception small: the pilots page exists and says so', () => {
    const page = readFileSync(join(root, 'docs/pilots.md'), 'utf8');
    expect(page).toContain('one');
    expect(page.toLowerCase()).toContain('workspace');
  });
});

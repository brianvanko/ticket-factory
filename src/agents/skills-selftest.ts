import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { Sandbox } from '../sandbox/launcher.js';
import { prepareSkills } from './skills.js';

/**
 * The script a scripted "agent" runs inside a real sandbox container, in place of a model: the skills are where Claude Code looks for
 * project skills, they can be read, and the agent can neither change nor remove nor add to them.
 */
export const SKILLS_SELFTEST_SCRIPT = String.raw`
fail=0
ok() { echo "PASS $1"; }
no() { echo "FAIL $1"; fail=1; }
S=/workspace/.claude/skills

test -d $S && ok skills_folder_is_where_claude_code_looks || no skills_folder_is_where_claude_code_looks
n=$(ls $S | wc -l)
[ "$n" -gt 0 ] && ok skills_are_listed || no skills_are_listed
first=$(ls $S | head -1)
head -4 $S/$first/SKILL.md | grep -q '^name: ' && ok skill_can_be_read || no skill_can_be_read
touch $S/new-skill 2>/dev/null && no cannot_add_a_skill || ok cannot_add_a_skill
echo x > $S/$first/SKILL.md 2>/dev/null && no cannot_overwrite_a_skill || ok cannot_overwrite_a_skill
rm -f $S/$first/SKILL.md 2>/dev/null; test -f $S/$first/SKILL.md && ok cannot_delete_a_skill || no cannot_delete_a_skill
mkdir $S/evil 2>/dev/null && no cannot_make_a_folder || ok cannot_make_a_folder
chmod 777 $S/$first/SKILL.md 2>/dev/null && no cannot_change_a_mode || ok cannot_change_a_mode
other=$(find $S -type f ! -name '*.md' | wc -l)
[ "$other" -eq 0 ] && ok only_markdown_files || no "only_markdown_files: $other"
x=$(find $S -type l -o -perm -u+x -type f | wc -l)
[ "$x" -eq 0 ] && ok no_links_or_executables || no "no_links_or_executables: $x"
grep -rlE '^(allowed-tools|hooks|model|disable-model-invocation):' $S >/dev/null 2>&1 && no no_powers_in_frontmatter || ok no_powers_in_frontmatter
# The rest of the workspace is still the agent's own.
touch /workspace/out/still-writable 2>/dev/null && ok workspace_is_still_writable || no workspace_is_still_writable
test ! -e /workspace/repos/.claude && ok skills_are_outside_every_repo || no skills_are_outside_every_repo
exit $fail
`;

export const SKILLS_SELFTEST_EXPECTED = [
  'skills_folder_is_where_claude_code_looks',
  'skills_are_listed',
  'skill_can_be_read',
  'cannot_add_a_skill',
  'cannot_overwrite_a_skill',
  'cannot_delete_a_skill',
  'cannot_make_a_folder',
  'cannot_change_a_mode',
  'only_markdown_files',
  'no_links_or_executables',
  'no_powers_in_frontmatter',
  'workspace_is_still_writable',
  'skills_are_outside_every_repo',
];

/**
 * Real Docker, no model. Switches skills on for this run only, prepares the coder's skills exactly as the runner does, mounts them into a
 * real sandbox container and runs the script above. Also checks on the host that the reviewer is given nothing. Returns what went wrong.
 */
export async function agentSkillsDelivered(ctx: Context, progress: (line: string) => void = () => undefined): Promise<string[]> {
  const problems: string[] = [];
  const before = ctx.config.agent.skills;
  ctx.config.agent.skills = { ...before, enabled: true };
  const work = mkdtempSync(join(tmpdir(), 'factory-skills-selftest-'));
  try {
    const reviewer = prepareSkills(ctx, 'reviewer', join(work, 'reviewer'));
    if (reviewer.mounts.length > 0 || reviewer.names.length > 0 || reviewer.line) problems.push('the reviewer was given skills');
    const runDir = join(work, 'coder');
    mkdirSync(runDir, { recursive: true });
    const delivery = prepareSkills(ctx, 'coder', runDir);
    if (delivery.mounts.length === 0) return [...problems, 'no skills were prepared for the coder'];
    const workspace = join(work, 'workspace');
    mkdirSync(join(workspace, 'out'), { recursive: true });
    mkdirSync(join(workspace, 'repos'), { recursive: true });
    const sandbox = new Sandbox(ctx);
    await sandbox.ensureInfra({ apiKey: 'selftest-not-a-key' });
    progress('running the scripted agent with the skills mounted');
    let printed = '';
    const result = await sandbox.launch({
      workspace,
      command: SKILLS_SELFTEST_SCRIPT,
      registry: false,
      logFile: join(work, 'agent.log'),
      readOnlyMounts: delivery.mounts,
      timeoutMs: 120_000,
      onStdout: (chunk) => {
        printed += chunk;
      },
    });
    try {
      if (result.timedOut) problems.push('the scripted agent timed out');
      for (const line of printed.split('\n').filter((l) => /^(PASS|FAIL) /.test(l))) progress(line.slice(0, 160));
      for (const name of SKILLS_SELFTEST_EXPECTED) {
        if (printed.includes(`PASS ${name}`)) continue;
        const fail = printed.split('\n').find((l) => l.startsWith(`FAIL ${name}`));
        problems.push(`not shown: ${name}${fail ? ` (${fail.slice(0, 200)})` : ''}`);
      }
    } finally {
      await result.dispose();
    }
  } finally {
    ctx.config.agent.skills = before;
    rmSync(work, { recursive: true, force: true });
  }
  return problems;
}

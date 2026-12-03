import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../config.js';
import { Sandbox } from '../sandbox/launcher.js';
import { run } from '../util/exec.js';
import { revParse } from '../util/git.js';
import { BROWSE_PREFIX, installBrowseCli, openAgentBrowser } from './browser.js';

/**
 * The script a scripted "agent" runs inside a real sandbox container, in place of a model. Each line prints PASS or FAIL for one
 * property of the browser: that it works against the stack, that an address off the stack is refused, that the agent container
 * has no route to the internet or to the stack except through the sidecar, and that the token is required.
 */
export const BROWSER_SELFTEST_SCRIPT = String.raw`
fail=0
ok() { echo "PASS $1"; }
no() { echo "FAIL $1"; fail=1; }
node_fetch_fails() { node -e "fetch('$1',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(1),()=>process.exit(0))"; }

browse open / >/tmp/o1 2>&1 && ok open || no "open: $(cat /tmp/o1)"
browse snapshot >/tmp/s1 2>&1 && grep -q "Ada Lovelace" /tmp/s1 && ok snapshot_shows_the_page || no "snapshot_shows_the_page: $(head -c 300 /tmp/s1)"
browse open /orders/1 >/tmp/o2 2>&1 && browse snapshot >/tmp/s2 2>&1 && grep -q "Order 1" /tmp/s2 && ok second_page || no second_page
browse screenshot page >/tmp/shot 2>&1 && test -s /workspace/out/browse/page.jpg && ok screenshot_saved || no "screenshot_saved: $(cat /tmp/shot)"
browse console >/dev/null 2>&1 && ok console || no console

# Refused by the sidecar's own rule (the reason names it), not merely by a failed connection.
browse open http://example.com/ >/tmp/r1 2>&1; grep -q "path on the stack" /tmp/r1 && ok off_origin_open_refused || no "off_origin_open_refused: $(head -c 200 /tmp/r1)"
browse open //example.com/ >/tmp/r2 2>&1; grep -q "path on the stack" /tmp/r2 && ok protocol_relative_open_refused || no "protocol_relative_open_refused: $(head -c 200 /tmp/r2)"
browse open '/\example.com' >/tmp/r3 2>&1; grep -q "not allowed" /tmp/r3 && ok backslash_open_refused || no "backslash_open_refused: $(head -c 200 /tmp/r3)"
browse eval 'alert(1)' >/dev/null 2>&1 && no no_eval_command || ok no_eval_command

node_fetch_fails http://example.com/ && ok agent_has_no_route_to_the_internet || no agent_has_no_route_to_the_internet
node_fetch_fails http://web:3000/ && ok agent_cannot_reach_the_stack_directly || no agent_cannot_reach_the_stack_directly
node -e "fetch(process.env.BROWSE_URL+'/open',{method:'POST',body:'{}',signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.status===401?0:1),()=>process.exit(1))" && ok sidecar_wants_a_token || no sidecar_wants_a_token
BROWSE_TOKEN=wrong browse snapshot >/dev/null 2>&1 && no wrong_token_refused || ok wrong_token_refused

browse close >/dev/null 2>&1 && ok close || no close
exit $fail
`;

export const BROWSER_SELFTEST_EXPECTED = [
  'open',
  'snapshot_shows_the_page',
  'second_page',
  'screenshot_saved',
  'console',
  'off_origin_open_refused',
  'protocol_relative_open_refused',
  'backslash_open_refused',
  'no_eval_command',
  'agent_has_no_route_to_the_internet',
  'agent_cannot_reach_the_stack_directly',
  'sidecar_wants_a_token',
  'wrong_token_refused',
  'close',
];

/** Names of containers and networks this feature made, from Docker. */
async function leftovers(): Promise<string[]> {
  const ps = (await run('docker', ['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${BROWSE_PREFIX}`])).stdout.split('\n').filter(Boolean);
  const nets = (await run('docker', ['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${BROWSE_PREFIX}net-`])).stdout.split('\n').filter(Boolean);
  return [...ps, ...nets];
}

/**
 * Real Docker, no model. Starts the browser for the fixture stack, runs the script above inside a real agent sandbox container with
 * the network and environment the runner would give an agent, checks the sidecar's own isolation, and checks teardown left nothing.
 * Returns what went wrong, or an empty list.
 */
export async function agentBrowserContained(ctx: Context, progress: (line: string) => void = () => undefined): Promise<string[]> {
  const problems: string[] = [];
  const known = await leftovers();
  ctx.config.agent.browser = { enabled: true, timeoutMinutes: 20, minDockerMemoryGb: 2 };
  const repos: { name: string; source: string; sha: string }[] = [];
  for (const [name, r] of Object.entries(ctx.serviceMap.repos)) {
    const sha = await revParse(r.path, 'HEAD');
    if (!sha) return [`could not read the base commit of ${name}`];
    repos.push({ name, source: r.path, sha });
  }
  const work = mkdtempSync(join(tmpdir(), 'factory-browse-selftest-'));
  const logDir = join(work, 'logs');
  try {
    progress('starting the base stack and the browser sidecar');
    const opened = await openAgentBrowser(ctx, { ticket: 'SELFTEST-BROWSE', repos, logDir });
    if (!opened.ok) return [`the browser did not start: ${opened.reason}`];
    const { handle } = opened;
    try {
      // The sidecar has no route out either: its networks are the stack's and the one it shares with the agent, both internal.
      const sidecar = (await run('docker', ['ps', '--format', '{{.Names}}', '--filter', `name=${BROWSE_PREFIX}`])).stdout.split('\n').find((n) => n && !n.includes('-net-'));
      if (!sidecar) problems.push('the sidecar is not running');
      else {
        const nets = JSON.parse((await run('docker', ['inspect', '--format', '{{json .NetworkSettings.Networks}}', sidecar])).stdout || '{}') as Record<string, unknown>;
        for (const net of Object.keys(nets)) {
          const internal = (await run('docker', ['network', 'inspect', '--format', '{{.Internal}}', net])).stdout.trim();
          if (internal !== 'true') problems.push(`the sidecar is on a network that is not internal: ${net}`);
        }
        const published = (await run('docker', ['port', sidecar])).stdout.trim();
        if (published) problems.push(`the sidecar publishes a port: ${published}`);
        const out = await run('docker', ['exec', sidecar, 'node', '-e', "fetch('http://example.com/',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(1),()=>process.exit(0))"]);
        if (out.code !== 0) problems.push('the sidecar reached the internet');
      }

      const workspace = join(work, 'workspace');
      mkdirSync(join(workspace, 'out'), { recursive: true });
      installBrowseCli(workspace, ctx.paths.root);
      const sandbox = new Sandbox(ctx);
      await sandbox.ensureInfra({ apiKey: 'selftest-not-a-key' });
      progress('running the scripted agent in the sandbox');
      let printed = '';
      const result = await sandbox.launch({
        workspace,
        command: BROWSER_SELFTEST_SCRIPT,
        registry: false,
        logFile: join(logDir, 'agent.log'),
        networks: handle.networks,
        env: handle.env,
        timeoutMs: 180_000,
        onStdout: (chunk) => {
          printed += chunk;
        },
      });
      try {
        if (result.timedOut) problems.push('the scripted agent timed out');
        for (const line of printed.split('\n').filter((l) => /^(PASS|FAIL) /.test(l))) progress(line.slice(0, 160));
        for (const name of BROWSER_SELFTEST_EXPECTED) {
          if (printed.includes(`PASS ${name}`)) continue;
          const fail = printed.split('\n').find((l) => l.startsWith(`FAIL ${name}`));
          problems.push(`not shown: ${name}${fail ? ` (${fail.slice(0, 200)})` : ''}`);
        }
      } finally {
        await result.dispose();
      }
    } finally {
      await handle.close();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const after = (await leftovers()).filter((n) => !known.includes(n));
  if (after.length > 0) problems.push(`left behind after teardown: ${after.join(', ')}`);
  return problems;
}

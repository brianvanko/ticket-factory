import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CampaignSchema } from '../src/campaign/model.js';
import { rehearseStep } from '../src/campaign/rehearse.js';
import { makeWorld } from './helpers.js';

/** A stand-in `docker` on PATH: it records every call and answers by mode (the plane's docker calls use a sanitized environment). */
function fakeDocker(mode: string): { calls: () => string[]; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  const script = `#!/bin/sh
dir="$(dirname "$0")"
echo "$*" >> "$dir/calls.log"
mode="$(cat "$dir/mode")"
case "$1" in
  image) exit 0 ;;
  network) [ "$mode" = "cut-fails" ] && { echo "denied" >&2; exit 1; }; exit 0 ;;
  run) echo abc123; exit 0 ;;
  exec)
    case "$*" in
      *"echo install"*) [ "$mode" = "install-fails" ] && exit 1; exit 0 ;;
      *"echo rehearse"*)
        [ "$mode" = "rehearsal-fails" ] && { echo "row count differs for someone@example.invalid" >&2; echo "constraint orders_fk violated" >&2; exit 3; }
        exit 0 ;;
    esac ;;
esac
exit 0
`;
  writeFileSync(join(dir, 'docker'), script);
  chmodSync(join(dir, 'docker'), 0o755);
  writeFileSync(join(dir, 'mode'), mode);
  return { dir, calls: () => { try { return readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } } };
}

let oldPath: string | undefined;
beforeEach(() => { oldPath = process.env.PATH; });
afterEach(() => { process.env.PATH = oldPath; });

const setup = (mode: string) => {
  const f = fakeDocker(mode);
  process.env.PATH = `${f.dir}:${oldPath}`;
  const { ctx } = makeWorld();
  ctx.serviceMap.repos.api!.commands.install = 'echo install';
  ctx.serviceMap.repos.api!.commands.rehearse = 'echo rehearse';
  const campaign = CampaignSchema.parse({ id: 'MIG-1', title: 't', goal: 'g', repos: ['api'], steps: [{ title: 'Backfill', task: 'A person runs it and checks.', irreversible: true, rehearse: true }] });
  return { f, ctx, campaign };
};

describe('rehearsing a campaign step', () => {
  it('installs with the network, takes the container off every network, then runs the owner\'s command with no route out', async () => {
    const { f, ctx, campaign } = setup('ok');
    const r = await rehearseStep(ctx, campaign, 0);
    expect(r).toMatchObject({ ok: true, detail: 'passed on the synthetic seed' });
    const calls = f.calls();
    const install = calls.findIndex((c) => c.startsWith('exec') && c.includes('echo install'));
    const cut = calls.findIndex((c) => c.startsWith('network disconnect bridge'));
    const rehearse = calls.findIndex((c) => c.startsWith('exec') && c.includes('echo rehearse'));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(cut).toBeGreaterThan(install);
    expect(rehearse).toBeGreaterThan(cut);
    expect(calls[rehearse]).toContain('FACTORY_REHEARSAL=1');
    // The container is always removed afterwards.
    expect(calls.some((c) => c.startsWith('rm'))).toBe(true);
  });

  it('records a failing rehearsal with the last lines it printed, and no email address', async () => {
    const { ctx, campaign } = setup('rehearsal-fails');
    const r = await rehearseStep(ctx, campaign, 0);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('exit 3');
    expect(r.detail).toContain('constraint orders_fk violated');
    expect(r.detail).not.toContain('someone@example.invalid');
  });

  it('does not run the rehearsal when the container cannot be taken off the network', async () => {
    const { f, ctx, campaign } = setup('cut-fails');
    const r = await rehearseStep(ctx, campaign, 0);
    expect(r).toMatchObject({ ok: false });
    expect(r.detail).toContain('could not be taken off the network');
    expect(f.calls().some((c) => c.startsWith('exec') && c.includes('echo rehearse'))).toBe(false);
  });

  it('does not run the rehearsal when the install fails', async () => {
    const { f, ctx, campaign } = setup('install-fails');
    const r = await rehearseStep(ctx, campaign, 0);
    expect(r.detail).toContain('install command failed');
    expect(f.calls().some((c) => c.startsWith('exec') && c.includes('echo rehearse'))).toBe(false);
  });
});

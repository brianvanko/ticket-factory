import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const bin = join(__dirname, '..', 'bin', 'factory');

/** `factory init` printed "FAIL missing GITHUB_TOKEN" even when a token was available from a secrets folder or the keychain. */
describe('factory init reads the same credential sources as every other command', () => {
  it('does not report a token as missing when it is in the secrets folder', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'init-cred-')));
    mkdirSync(join(home, '.factory'));
    writeFileSync(join(home, '.factory', 'defaults.yaml'), 'adapters:\n  codehost: github\n');
    const secrets = join(home, 'secrets');
    mkdirSync(secrets);
    writeFileSync(join(secrets, 'GITHUB_TOKEN'), 'fake-token-for-test');
    writeFileSync(join(secrets, 'ANTHROPIC_API_KEY'), 'fake-key-for-test');
    const repo = join(home, 'proj');
    mkdirSync(repo);
    execFileSync('git', ['-C', repo, 'init', '-q']);
    writeFileSync(join(repo, 'package.json'), '{"name":"d","scripts":{"test":"node --test"}}\n');
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`, HOME: home, FACTORY_HOME: join(home, '.factory'), FACTORY_NO_KEYCHAIN: '1', FACTORY_SECRETS_DIR: secrets };
    delete env.FACTORY_WORKSPACE;
    delete env.GITHUB_TOKEN;
    delete env.ANTHROPIC_API_KEY;
    const r = spawnSync('sh', [bin, 'init', '--no-check'], { cwd: repo, env, encoding: 'utf8', timeout: 90_000 });
    const out = `${r.stdout}${r.stderr}`;
    expect(out).toMatch(/code host: github/);
    expect(out).not.toMatch(/missing[^\n]*GITHUB_TOKEN/);
    expect(out).not.toContain('fake-token-for-test');
  });
});

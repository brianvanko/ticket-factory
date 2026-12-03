import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileSecrets, KNOWN_SECRETS, SsmSecrets, configuredSources, loadSecrets, whereSecrets, type Keychain } from '../src/secrets.js';

const noKeychain: Keychain = { get: () => undefined, set: () => undefined, remove: () => false, has: () => false };

describe('secrets on a machine that is not a Mac', () => {
  it('reads a secret from a file named after it, dropping the trailing newline', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sec-'));
    writeFileSync(join(dir, 'GITHUB_TOKEN'), 'ghp_fake\n');
    writeFileSync(join(dir, 'NOT_A_FACTORY_NAME'), 'x');
    const src = new FileSecrets(dir);
    expect(src.get('GITHUB_TOKEN')).toBe('ghp_fake');
    expect(src.get('NOT_A_FACTORY_NAME')).toBeUndefined();
    expect(src.get('JIRA_API_TOKEN')).toBeUndefined();
  });

  it('refuses a file that holds more than one line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sec-'));
    writeFileSync(join(dir, 'ANTHROPIC_API_KEY'), 'a\nb\n');
    expect(new FileSecrets(dir).get('ANTHROPIC_API_KEY')).toBeUndefined();
  });

  it('reads Parameter Store through the aws CLI, by name, with decryption, never by a name that is not known', () => {
    const calls: string[][] = [];
    // Changed from one `get-parameter` call per name: a misconfigured aws made up to 10 sequential 20 s calls per command (bug hunt, finding 8).
    const src = new SsmSecrets('/factory/prod/', 'us-east-1', (cmd, args) => {
      calls.push([cmd, ...args]);
      return JSON.stringify({ Parameters: [{ Name: '/factory/prod/ANTHROPIC_API_KEY', Value: 'secret-value\n' }], InvalidParameters: [] });
    });
    expect(src.get('ANTHROPIC_API_KEY')).toBe('secret-value');
    expect(src.get('SOMETHING_ELSE')).toBeUndefined();
    expect(src.get('JIRA_EMAIL')).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 3)).toEqual(['aws', 'ssm', 'get-parameters']);
    expect(calls[0]).toContain('/factory/prod/ANTHROPIC_API_KEY');
    expect(calls[0]).toContain('--with-decryption');
    expect(calls[0]!.slice(-2)).toEqual(['--region', 'us-east-1']);
    // The value is never on the command line.
    expect(calls.flat().some((a) => a.includes('secret-value'))).toBe(false);
  });

  it('treats a failed or empty lookup as not set', () => {
    expect(new SsmSecrets('/f', undefined, () => undefined).get('GITHUB_TOKEN')).toBeUndefined();
    expect(new SsmSecrets('/f', undefined, () => JSON.stringify({ Parameters: [{ Name: '/f/GITHUB_TOKEN', Value: 'None' }] })).get('GITHUB_TOKEN')).toBeUndefined();
    expect(new SsmSecrets('/f', undefined, () => '\n').get('GITHUB_TOKEN')).toBeUndefined();
  });

  it('configures the sources from the environment', () => {
    expect(configuredSources({}, () => false)).toEqual([]);
    expect(configuredSources({}, (p) => p === '/run/secrets').map((s) => s.label)).toEqual(['files in /run/secrets']);
    const both = configuredSources({ FACTORY_SECRETS_DIR: '/x', FACTORY_SECRETS_SSM_PATH: '/factory/prod' }, () => true, () => 'v');
    expect(both.map((s) => s.label)).toEqual(['files in /x', 'AWS SSM /factory/prod']);
  });

  it('fills only what the environment lacks, and the environment wins', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sec-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'GITHUB_TOKEN'), 'from-file');
    writeFileSync(join(dir, 'JIRA_API_TOKEN'), 'jira-from-file');
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: 'from-env' };
    const ssm = new SsmSecrets('/f', undefined, () => JSON.stringify({ Parameters: [{ Name: '/f/ANTHROPIC_API_KEY', Value: 'from-ssm' }] }));
    const filled = loadSecrets(env, noKeychain, [new FileSecrets(dir), ssm]);
    expect(env.GITHUB_TOKEN).toBe('from-env');
    expect(env.JIRA_API_TOKEN).toBe('jira-from-file');
    expect(env.ANTHROPIC_API_KEY).toBe('from-ssm');
    expect(filled.sort()).toEqual(['ANTHROPIC_API_KEY', 'JIRA_API_TOKEN']);
  });

  it('says where each secret comes from without showing a value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sec-'));
    writeFileSync(join(dir, 'JIRA_EMAIL'), 'x');
    const where = whereSecrets({ GITHUB_TOKEN: 'v' }, noKeychain, [new FileSecrets(dir)]);
    expect(where.GITHUB_TOKEN).toBe('in the environment');
    expect(where.JIRA_EMAIL).toBe(`files in ${dir}`);
    expect(where.ANTHROPIC_API_KEY).toBe('-');
    expect(Object.keys(where)).toEqual([...KNOWN_SECRETS]);
    expect(JSON.stringify(where)).not.toContain('"v"');
  });
});

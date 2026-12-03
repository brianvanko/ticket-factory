import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileSecrets, SsmSecrets, loadSecrets, whereSecrets, type Keychain } from '../src/secrets.js';

const keychainWith = (values: Record<string, string>): Keychain => ({
  get: (n) => values[n],
  set: () => undefined,
  remove: () => false,
  has: (n) => n in values,
});
const folder = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), 'sec-prov-'));
  for (const [k, v] of Object.entries(files)) writeFileSync(join(dir, k), v);
  return dir;
};

describe('where a secret really comes from', () => {
  it('reports the keychain for a value loadSecrets took from it, not "the environment"', () => {
    const env: NodeJS.ProcessEnv = {};
    const loaded: Record<string, string> = {};
    const kc = keychainWith({ GITHUB_TOKEN: 'kc-value' });
    loadSecrets(env, kc, [], loaded);
    expect(env.GITHUB_TOKEN).toBe('kc-value');
    expect(whereSecrets(env, kc, [], loaded).GITHUB_TOKEN).toBe('in the keychain');
  });

  it('reports the secrets folder for a value loadSecrets took from it', () => {
    const env: NodeJS.ProcessEnv = {};
    const loaded: Record<string, string> = {};
    const src = new FileSecrets(folder({ JIRA_API_TOKEN: 'file-value' }));
    loadSecrets(env, keychainWith({}), [src], loaded);
    expect(whereSecrets(env, keychainWith({}), [src], loaded).JIRA_API_TOKEN).toBe(src.label);
  });

  it('says when the keychain shadows a mounted file, so a stale value is visible', () => {
    const env: NodeJS.ProcessEnv = {};
    const loaded: Record<string, string> = {};
    const kc = keychainWith({ GITHUB_TOKEN: 'old' });
    const src = new FileSecrets(folder({ GITHUB_TOKEN: 'new' }));
    loadSecrets(env, kc, [src], loaded);
    expect(env.GITHUB_TOKEN).toBe('old');
    expect(whereSecrets(env, kc, [src], loaded).GITHUB_TOKEN).toBe(`in the keychain (shadows ${src.label})`);
  });

  it('says when an environment variable shadows the keychain', () => {
    const env: NodeJS.ProcessEnv = { GITHUB_TOKEN: 'from-env' };
    const kc = keychainWith({ GITHUB_TOKEN: 'in-kc' });
    expect(whereSecrets(env, kc, [], {}).GITHUB_TOKEN).toBe('in the environment (shadows the keychain)');
  });

  it('never prints a value', () => {
    const env: NodeJS.ProcessEnv = {};
    const loaded: Record<string, string> = {};
    const kc = keychainWith({ GITHUB_TOKEN: 'super-secret-value' });
    loadSecrets(env, kc, [], loaded);
    expect(JSON.stringify(whereSecrets(env, kc, [], loaded))).not.toContain('super-secret-value');
  });
});

describe('an empty keychain value', () => {
  it('does not block the later sources', () => {
    const env: NodeJS.ProcessEnv = {};
    const kc: Keychain = { get: () => '', set: () => undefined, remove: () => false, has: () => true };
    const src = new FileSecrets(folder({ GITHUB_TOKEN: 'from-file' }));
    loadSecrets(env, kc, [src], {});
    expect(env.GITHUB_TOKEN).toBe('from-file');
  });
});

describe('AWS Parameter Store', () => {
  const json = (names: Record<string, string>, path = '/f') => JSON.stringify({ Parameters: Object.entries(names).map(([n, v]) => ({ Name: `${path}/${n}`, Value: v })), InvalidParameters: [] });

  it('is asked once for all the names, not once per name', () => {
    const calls: string[][] = [];
    const src = new SsmSecrets('/f', 'us-east-1', (cmd, args) => {
      calls.push([cmd, ...args]);
      return json({ GITHUB_TOKEN: 'a', ANTHROPIC_API_KEY: 'b' });
    });
    const env: NodeJS.ProcessEnv = {};
    loadSecrets(env, keychainWith({}), [src], {});
    expect(env.GITHUB_TOKEN).toBe('a');
    expect(env.ANTHROPIC_API_KEY).toBe('b');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 3)).toEqual(['aws', 'ssm', 'get-parameters']);
    expect(calls[0]!.flat().some((a) => a.includes('a') && a === 'a')).toBe(false);
  });

  it('when the aws command fails it stops after one try and says so in one line', () => {
    let n = 0;
    const src = new SsmSecrets('/f', undefined, () => {
      n++;
      return undefined;
    });
    const env: NodeJS.ProcessEnv = {};
    loadSecrets(env, keychainWith({}), [src], {});
    expect(n).toBe(1);
    expect(src.problem).toMatch(/AWS SSM \/f.*could not be read/);
  });

  it('treats output it cannot read as a failure', () => {
    const src = new SsmSecrets('/f', undefined, () => 'not json');
    expect(src.get('GITHUB_TOKEN')).toBeUndefined();
    expect(src.problem).toBeDefined();
  });
});

import { describe, expect, it } from 'vitest';
import { AwsCredentialCache, NO_CREDENTIALS, parseIniSection, REFRESH_BEFORE_MS, resolveAwsAuth, type AwsAuth, type ResolveDeps } from '../src/sandbox/aws-credentials.js';

// Every value below is invented. The tests never read the machine's real AWS files or call AWS.
const deps = (over: Partial<ResolveDeps> & { files?: Record<string, string> } = {}): ResolveDeps => ({
  env: {},
  exec: async () => ({ code: 127, stdout: '' }),
  readFile: (p) => over.files?.[p] ?? null,
  home: '/home/test',
  ...over,
});

describe('finding AWS credentials', () => {
  it('prefers a Bedrock API key, then access keys in the environment', async () => {
    const both = await resolveAwsAuth(undefined, deps({ env: { AWS_BEARER_TOKEN_BEDROCK: 'bk', AWS_ACCESS_KEY_ID: 'AKID', AWS_SECRET_ACCESS_KEY: 's' } }));
    expect(both).toMatchObject({ kind: 'bearer', token: 'bk' });
    const keys = await resolveAwsAuth(undefined, deps({ env: { AWS_ACCESS_KEY_ID: 'AKID', AWS_SECRET_ACCESS_KEY: 's', AWS_SESSION_TOKEN: 't' } }));
    expect(keys).toMatchObject({ kind: 'sigv4', source: 'environment access keys', credentials: { accessKeyId: 'AKID', secretAccessKey: 's', sessionToken: 't' } });
  });

  it('uses the aws CLI when a profile is named, and keeps the expiry', async () => {
    const calls: string[][] = [];
    const exec: ResolveDeps['exec'] = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: JSON.stringify({ Version: 1, AccessKeyId: 'AKIDSSO', SecretAccessKey: 'ss', SessionToken: 'st', Expiration: '2026-12-02T12:00:00Z' }) };
    };
    const got = await resolveAwsAuth('work', deps({ exec }));
    expect(got).toMatchObject({ kind: 'sigv4', source: 'aws CLI profile work', expiresAt: Date.parse('2026-12-02T12:00:00Z') });
    expect(calls[0]).toEqual(['aws', 'configure', 'export-credentials', '--format', 'process', '--profile', 'work']);
    // AWS_PROFILE counts as naming a profile.
    const viaEnv = await resolveAwsAuth(undefined, deps({ exec, env: { AWS_PROFILE: 'other' } }));
    expect(viaEnv.source).toBe('aws CLI profile other');
  });

  it('falls back to the shared credentials file, default profile or the named one', async () => {
    const file = '/home/test/.aws/credentials';
    const text = '[default]\naws_access_key_id = AKDEF\naws_secret_access_key = sd\n\n[work]\naws_access_key_id = AKWORK\naws_secret_access_key = sw\naws_session_token = tw\n';
    const d = await resolveAwsAuth(undefined, deps({ files: { [file]: text } }));
    expect(d).toMatchObject({ source: 'shared credentials file (profile default)', credentials: { accessKeyId: 'AKDEF' } });
    const w = await resolveAwsAuth('work', deps({ files: { [file]: text } })); // the CLI is missing (code 127), so the file is read
    expect(w).toMatchObject({ source: 'shared credentials file (profile work)', credentials: { accessKeyId: 'AKWORK', sessionToken: 'tw' } });
    expect(parseIniSection(text, 'nope')).toEqual({});
  });

  it('with no profile and nothing else, asks the aws CLI for its default chain, which finds an instance role', async () => {
    const calls: string[][] = [];
    const exec: ResolveDeps['exec'] = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: JSON.stringify({ Version: 1, AccessKeyId: 'ASIAROLE', SecretAccessKey: 'sr', SessionToken: 'tr', Expiration: '2026-12-02T12:00:00Z' }) };
    };
    const got = await resolveAwsAuth(undefined, deps({ exec }));
    expect(got).toMatchObject({ kind: 'sigv4', source: 'aws CLI default credential chain (for example an instance role)', credentials: { accessKeyId: 'ASIAROLE' } });
    expect(calls).toEqual([['aws', 'configure', 'export-credentials', '--format', 'process']]);
    // The shared file still wins over the default chain.
    const file = '/home/test/.aws/credentials';
    const withFile = await resolveAwsAuth(undefined, deps({ exec, files: { [file]: '[default]\naws_access_key_id = AKDEF\naws_secret_access_key = sd\n' } }));
    expect(withFile.source).toBe('shared credentials file (profile default)');
  });

  it('says every way to fix it, and never prints a value', async () => {
    await expect(resolveAwsAuth(undefined, deps())).rejects.toThrow(NO_CREDENTIALS);
    const err = await resolveAwsAuth('work', deps({ env: { AWS_SECRET_ACCESS_KEY: 'topsecret' } })).catch((e: Error) => e);
    expect((err as Error).message).toContain('aws sso login --profile work');
    expect((err as Error).message).not.toContain('topsecret');
  });
});

describe('keeping credentials in memory only until shortly before they expire', () => {
  it('fetches again five minutes before expiry, and keeps one with no expiry for an hour', async () => {
    let t = 0;
    let n = 0;
    const withExpiry = new AwsCredentialCache(async (): Promise<AwsAuth> => ({ kind: 'sigv4', source: 'x', credentials: { accessKeyId: `K${++n}`, secretAccessKey: 's' }, expiresAt: 1_000_000 }), () => t);
    expect((await withExpiry.get()).kind).toBe('sigv4');
    t = 1_000_000 - REFRESH_BEFORE_MS - 1;
    await withExpiry.get();
    expect(n).toBe(1);
    t = 1_000_000 - REFRESH_BEFORE_MS + 1;
    await withExpiry.get();
    expect(n).toBe(2);

    let m = 0;
    let u = 0;
    const noExpiry = new AwsCredentialCache(async (): Promise<AwsAuth> => ({ kind: 'bearer', source: 'k', token: `T${++m}` }), () => u);
    await noExpiry.get();
    u = 59 * 60_000;
    await noExpiry.get();
    expect(m).toBe(1);
    u = 61 * 60_000;
    await noExpiry.get();
    expect(m).toBe(2);
  });
});

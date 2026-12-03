import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigSchema, loadContext } from '../src/config.js';
import { scrub } from '../src/memory/scrub.js';
import { writeProxyCredentials } from '../src/sandbox/aws-credentials.js';
import { planeEnv } from '../src/verify/env.js';
import { PLACEHOLDER_KEY, Sandbox } from '../src/sandbox/launcher.js';
import { bedrockAgentEnv, bedrockModelPins, roleModels } from '../src/sandbox/provider.js';

const state = () => mkdtempSync(join(tmpdir(), 'bedrock-state-'));
const ctxFor = (provider: 'anthropic' | 'bedrock') => {
  const base = loadContext({ state: state() });
  const ids = Object.fromEntries(roleModels(base.config).map((n) => [n, `us.anthropic.${n}`]));
  const config = ConfigSchema.parse({ ...base.config, models: { ...base.config.models, provider, bedrock: { region: 'us-east-1', modelIds: ids } } });
  return { ...base, config };
};

describe('the agent container environment under each provider', () => {
  it('Anthropic: exactly as before, no Bedrock variable', () => {
    const env = new Sandbox(ctxFor('anthropic')).agentEnv(false, 'T-1');
    expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/factory-model-proxy-[0-9a-f]{8}:8080$/);
    expect(env.ANTHROPIC_API_KEY).toMatch(/^factory-run\./);
    expect(Object.keys(env).filter((k) => /BEDROCK|^AWS_/.test(k))).toEqual([]);
  });

  it('Bedrock: the run token rides as the bearer token, the Anthropic key is only the placeholder, and no AWS credential is present', () => {
    const env = new Sandbox(ctxFor('bedrock')).agentEnv(false, 'T-1');
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    expect(env.CLAUDE_CODE_SKIP_BEDROCK_AUTH).toBe('1');
    expect(env.ANTHROPIC_BEDROCK_BASE_URL).toMatch(/^http:\/\/factory-model-proxy-[0-9a-f]{8}:8080$/);
    expect(env.AWS_BEARER_TOKEN_BEDROCK).toMatch(/^factory-run\./);
    expect(env.ANTHROPIC_API_KEY).toBe(PLACEHOLDER_KEY);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.AWS_REGION).toBe('us-east-1');
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE']) expect(env[k]).toBeUndefined();
  });

  it('pins all three model aliases to the role\'s Bedrock id, and pins nothing for Anthropic', () => {
    const ctx = ctxFor('bedrock');
    const pins = bedrockModelPins(ctx.config, ctx.config.models.coder);
    const id = `us.anthropic.${ctx.config.models.coder}`;
    expect(pins).toEqual({ ANTHROPIC_DEFAULT_OPUS_MODEL: id, ANTHROPIC_DEFAULT_SONNET_MODEL: id, ANTHROPIC_DEFAULT_HAIKU_MODEL: id });
    expect(bedrockAgentEnv(ctx.config, 'http://p:8080', ctx.config.models.coder)).toMatchObject(pins);
    expect(bedrockModelPins(ctxFor('anthropic').config, 'x')).toEqual({});
  });
});

describe('AWS credentials stay out of the verification plane and the stored logs', () => {
  it('the plane\'s environment is an allowlist, so no AWS variable reaches it', () => {
    const host = { PATH: '/usr/bin', AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 's', AWS_SESSION_TOKEN: 't', AWS_BEARER_TOKEN_BEDROCK: 'k', AWS_PROFILE: 'work', AWS_REGION: 'us-east-1' };
    expect(planeEnv({}, host)).toEqual({ PATH: '/usr/bin' });
  });

  it('the log scrubber hides a temporary key id as well as a long-term one', () => {
    expect(scrub('key ASIAABCDEFGHIJKLMNOP and AKIAABCDEFGHIJKLMNOP')).toBe('key [redacted:aws-key] and [redacted:aws-key]');
  });
});

describe('the credential file only the model proxy reads', () => {
  const auth = { kind: 'sigv4' as const, source: 'test', credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'tok' }, expiresAt: 1_900_000_000_000 };

  it('is written readable by the owner only, replaced only when it changed, and holds nothing else', () => {
    const dir = join(state(), 'proxy-aws');
    expect(writeProxyCredentials(dir, auth)).toBe(true);
    const file = join(dir, 'credentials.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'tok', expiresAt: 1_900_000_000_000 });
    expect(writeProxyCredentials(dir, auth)).toBe(false);
    expect(writeProxyCredentials(dir, { ...auth, credentials: { ...auth.credentials, sessionToken: 'tok2' } })).toBe(true);
  });

  it('is removed when the credentials are a Bedrock API key, which travels in the proxy\'s environment instead', () => {
    const dir = join(state(), 'proxy-aws');
    writeProxyCredentials(dir, auth);
    expect(writeProxyCredentials(dir, { kind: 'bearer', token: 'k', source: 'test' })).toBe(true);
    expect(existsSync(join(dir, 'credentials.json'))).toBe(false);
    expect(writeProxyCredentials(dir, { kind: 'bearer', token: 'k', source: 'test' })).toBe(false);
  });
});

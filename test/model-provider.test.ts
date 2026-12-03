import { describe, expect, it } from 'vitest';
import { ConfigSchema, loadContext } from '../src/config.js';
import { doctorModelProvider } from '../src/doctor.js';
import type { AwsAuth } from '../src/sandbox/aws-credentials.js';
import { bedrockHost, bedrockNameById, bedrockProblems, modelArgFor, providerOf, roleModels } from '../src/sandbox/provider.js';

const base = () => loadContext().config;
const withModels = (models: Record<string, unknown>) => ConfigSchema.parse({ ...base(), models: { ...base().models, ...models } });

describe('the model provider setting', () => {
  it('defaults to Anthropic and changes nothing for it', () => {
    const c = base();
    expect(providerOf(c)).toBe('anthropic');
    expect(bedrockProblems(c)).toEqual([]);
    expect(modelArgFor(c, c.models.coder)).toBe(c.models.coder);
  });

  it('refuses bedrock without a region', () => {
    expect(() => withModels({ provider: 'bedrock' })).toThrow(/set models\.bedrock\.region/);
    expect(() => withModels({ provider: 'bedrock', bedrock: { region: 'not a region' } })).toThrow(/AWS region/);
  });

  it('says one line per missing model id and uses the mapped id once set', () => {
    const c = withModels({ provider: 'bedrock', bedrock: { region: 'us-east-1' } });
    const names = roleModels(c);
    const problems = bedrockProblems(c);
    expect(problems).toHaveLength(names.length);
    expect(problems[0]).toMatch(/^set models\.bedrock\.modelIds\./);
    expect(() => modelArgFor(c, c.models.coder)).toThrow(/modelIds has no entry/);

    const ids = Object.fromEntries(names.map((n) => [n, `us.anthropic.${n}`]));
    const ready = withModels({ provider: 'bedrock', bedrock: { region: 'eu-west-1', modelIds: ids } });
    expect(bedrockProblems(ready)).toEqual([]);
    expect(modelArgFor(ready, ready.models.coder)).toBe(`us.anthropic.${ready.models.coder}`);
    expect(bedrockNameById(ready)[`us.anthropic.${ready.models.coder}`]).toBe(ready.models.coder);
    expect(bedrockHost('eu-west-1')).toBe('bedrock-runtime.eu-west-1.amazonaws.com');
  });
});

describe('doctor and the model provider', () => {
  const ctxWith = (models: Record<string, unknown>) => ({ ...loadContext(), config: withModels(models) });

  it('keeps the Anthropic key line as it was', async () => {
    const [line] = await doctorModelProvider(loadContext(), { ANTHROPIC_API_KEY: 'x' });
    expect(line).toMatchObject({ check: 'model API key', ok: true, detail: 'ANTHROPIC_API_KEY is set' });
  });

  const found = async (): Promise<AwsAuth> => ({ kind: 'sigv4', source: 'environment access keys', credentials: { accessKeyId: 'A', secretAccessKey: 'topsecret' } });

  it('names the region and each missing id for bedrock, and needs no Anthropic key', async () => {
    const lines = await doctorModelProvider(ctxWith({ provider: 'bedrock', bedrock: { region: 'us-east-1' } }), {}, found);
    expect(lines[0]).toMatchObject({ check: 'model provider', ok: false });
    expect(lines[0]!.detail).toContain('bedrock (us-east-1)');
    expect(lines[0]!.detail).toContain('set models.bedrock.modelIds.');
    const ids = Object.fromEntries(roleModels(base()).map((n) => [n, `us.anthropic.${n}`]));
    const ok = await doctorModelProvider(ctxWith({ provider: 'bedrock', bedrock: { region: 'us-east-1', modelIds: ids } }), {}, found);
    expect(ok[0]).toMatchObject({ ok: true });
    // The credential line names the source and never a value.
    expect(ok[1]).toMatchObject({ check: 'aws credentials', ok: true, detail: 'found in environment access keys' });
    expect(JSON.stringify(ok)).not.toContain('topsecret');
  });

  it('turns a missing credential into a one-line fix', async () => {
    const none = async (): Promise<AwsAuth> => {
      throw new Error('no AWS credentials found. Do one of: ...');
    };
    const lines = await doctorModelProvider(ctxWith({ provider: 'bedrock', bedrock: { region: 'us-east-1' } }), {}, none);
    expect(lines[1]).toMatchObject({ check: 'aws credentials', ok: false });
    expect(lines[1]!.detail).toMatch(/^no AWS credentials found/);
  });
});

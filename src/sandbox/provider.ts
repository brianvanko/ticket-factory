import type { FactoryConfig as Config } from '../config.js';

/**
 * Which service answers the agents' model calls. `anthropic` is the default and the only behaviour before this module existed:
 * the model proxy holds an Anthropic API key. `bedrock` makes the same proxy forward to Amazon Bedrock instead. The agent
 * container never holds a credential for either, and never learns which one is behind the proxy except through the
 * environment Claude Code needs to speak the Bedrock request shape.
 *
 * This module only decides and describes. Nothing here reads a credential or calls a service.
 */
export type Provider = 'anthropic' | 'bedrock';

// A context built by hand (a test double) may carry no models at all, and means the default: Anthropic.
export const providerOf = (config: Pick<Config, 'models'>): Provider => (config as { models?: { provider?: Provider } }).models?.provider ?? 'anthropic';

/** The model names the roles use, once each. */
export function roleModels(config: Pick<Config, 'models'>): string[] {
  const m = config.models;
  return [...new Set([m.investigator, m.coder, m.reviewer])];
}

/** The Bedrock runtime host for a region. */
export const bedrockHost = (region: string): string => `bedrock-runtime.${region}.amazonaws.com`;

/** The id Claude Code is told to use for one of our model names. Falls back to the name itself on the Anthropic path. */
export function modelArgFor(config: Pick<Config, 'models'>, name: string): string {
  if (providerOf(config) !== 'bedrock') return name;
  const id = config.models.bedrock.modelIds[name];
  if (!id) throw new Error(`models.bedrock.modelIds has no entry for ${name}: ${missingIdHint(name)}`);
  return id;
}

function missingIdHint(name: string): string {
  return `set it to the Bedrock model id or inference profile id for ${name}, for example us.anthropic.${name}; see the Amazon Bedrock page of the Claude Code docs for the exact ids in your account`;
}

/** One plain line per thing to fix before Bedrock can be used. Empty means the configuration is complete. */
export function bedrockProblems(config: Pick<Config, 'models'>): string[] {
  if (providerOf(config) !== 'bedrock') return [];
  const out: string[] = [];
  const b = config.models.bedrock;
  if (!b.region) out.push('set models.bedrock.region (for example us-east-1)');
  for (const name of roleModels(config)) {
    if (!b.modelIds[name]) out.push(`set models.bedrock.modelIds.${name}: ${missingIdHint(name)}`);
  }
  return out;
}

/**
 * What Claude Code needs in an agent container to speak the Bedrock request shape to the model proxy. The names are from the Claude
 * Code docs (https://code.claude.com/docs/en/amazon-bedrock and https://code.claude.com/docs/en/env-vars), and the request shape
 * was observed from the real Claude Code in the agent image against a local fake endpoint:
 *  - CLAUDE_CODE_USE_BEDROCK=1 selects Bedrock;
 *  - ANTHROPIC_BEDROCK_BASE_URL points at the proxy, which gets POST /model/<id>/invoke[-with-response-stream] and GET /inference-profiles;
 *  - AWS_BEARER_TOKEN_BEDROCK carries the run token as `Authorization: Bearer`, in place of a signature;
 *  - CLAUDE_CODE_SKIP_BEDROCK_AUTH=1 stops it looking for AWS credentials of its own (the container has none);
 *  - the three ANTHROPIC_DEFAULT_*_MODEL aliases are pinned to the role's model, so background calls (a small fast model
 *    unless pinned) use a model the proxy allows and the budget was planned for.
 * The run token itself is added by the launcher, which mints it.
 */
export function bedrockAgentEnv(config: Pick<Config, 'models'>, proxyUrl: string, ourModel?: string): Record<string, string> {
  const env: Record<string, string> = {
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
    ANTHROPIC_BEDROCK_BASE_URL: proxyUrl,
    AWS_REGION: config.models.bedrock.region ?? '',
  };
  if (ourModel) Object.assign(env, bedrockModelPins(config, ourModel));
  return env;
}

/** The three model aliases Claude Code resolves, all pinned to one model id. Empty for the Anthropic provider. */
export function bedrockModelPins(config: Pick<Config, 'models'>, ourModel: string): Record<string, string> {
  if (providerOf(config) !== 'bedrock') return {};
  const id = modelArgFor(config, ourModel);
  return { ANTHROPIC_DEFAULT_OPUS_MODEL: id, ANTHROPIC_DEFAULT_SONNET_MODEL: id, ANTHROPIC_DEFAULT_HAIKU_MODEL: id };
}

/**
 * The pricing table is keyed by our model names. When the proxy sees a Bedrock request it knows only the Bedrock id in the URL,
 * so it is given this map from id back to name. An id that is not here is priced as the most expensive model, as before.
 */
export function bedrockNameById(config: Pick<Config, 'models'>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, id] of Object.entries(config.models.bedrock.modelIds)) out[id] = name;
  return out;
}

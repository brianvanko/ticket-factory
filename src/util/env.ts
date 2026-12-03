/** An environment variable, or undefined when it is missing, empty or only spaces. An empty variable must never mean "the current folder". */
export function envOr(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

import type { McpServer } from './registry.js';

/**
 * A data source is something the engine may read for an agent: either an MCP server (a registry entry with transport `http` or
 * `stdio`) or a built-in adapter (a registry entry with transport `builtin`, whose code lives in the factory and calls a vendor's
 * normal read-only web API with a token, the way `src/design/figma.ts` does). Both are named in `<workspace>/mcp/servers.yaml`, both
 * go through the same broker, and so both get the same allowlist, scrubbing, size and call caps, approval mode and log rules.
 *
 * MCP is optional. Prefer a built-in adapter when the vendor's API is simple and read-only; use an MCP server when it saves real work.
 */

/** A built-in adapter has one read operation. The registry names it `read` so a call is recorded the same way as an MCP tool's. */
export const BUILTIN_TOOL = 'read';

export interface BuiltinContext {
  /** The token from `factory secrets`, when the entry names one. Never logged. */
  token: string | undefined;
  timeoutMs: number;
  /** The most bytes the adapter may return. */
  maxBytes: number;
}

export interface BuiltinAdapter {
  /** Reads one thing. It must only read, must use a host fixed in the adapter's own code, and returns plain text (or JSON text). */
  read(args: Record<string, unknown>, ctx: BuiltinContext): Promise<string>;
}

/** Adapters shipped with the factory, by id. None yet: an adapter is added here in code, reviewed, never configured in YAML. */
export const BUILTIN_ADAPTERS: Record<string, BuiltinAdapter> = {};

export const isBuiltin = (s: McpServer): boolean => s.transport === 'builtin';

/** The tool and argument name a request for this source turns into. The agent supplies only the ref. */
export function requestTarget(s: McpServer): { tool: string; argName: string } | undefined {
  if (s.transport === 'builtin') return { tool: BUILTIN_TOOL, argName: 'ref' };
  return s.requestTool;
}

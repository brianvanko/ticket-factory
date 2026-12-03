import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { KNOWN_SECRETS } from '../secrets.js';

/**
 * The catalogue of MCP servers the owner has allowed the factory to use: `<workspace>/mcp/servers.yaml`, reviewed like any other
 * file in the workspace repo. A server is only ever called by the ENGINE, on the host, and only when its status is `approved`.
 * Nothing in the sandbox can reach one: agents get a short scrubbed summary in their brief, never a tool.
 *
 * Nothing here knows a real vendor: no URL, tool name or response shape is built in. An entry says what to call and what to allow.
 */

export const ROLES = ['investigator', 'coder'] as const;
export type McpRole = (typeof ROLES)[number];
export const SCRUBBERS = ['emails', 'secrets', 'ips', 'phones', 'urlQuery'] as const;
export type ScrubName = (typeof SCRUBBERS)[number];

/** Only these may be passed through to a stdio server's environment, besides its token. */
export const STDIO_ENV_ALLOWED = ['LANG', 'LC_ALL', 'TZ'] as const;

const NAME = /^[a-z][a-z0-9-]{1,39}$/;
const TOOL = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const ToolSchema = z
  .object({
    name: z.string().regex(TOOL, 'a tool name is letters, digits, _ . - and starts with a letter'),
    /** A tool is only allowlisted if the owner asserts it only reads. The broker also checks the server's own annotations. */
    readOnly: z.literal(true, { errorMap: () => ({ message: 'readOnly must be true: only read-only tools may be allowlisted' }) }),
  })
  .strict();

export const UsedForSchema = z
  .object({
    /** Ticket labels that may trigger this server (for example `session-link`). */
    labels: z.array(z.string().min(1).max(60)).default([]),
    /** Ticket kinds that may trigger it. */
    kinds: z.array(z.enum(['bug', 'feature', 'chore'])).default([]),
    /** Hosts of links in the ticket that an adapter may read an id from (exact hostnames, https only). */
    hosts: z.array(z.string().regex(HOST)).default([]),
    /** The allowlisted tool an adapter calls by default. */
    tool: z.string().regex(TOOL).optional(),
  })
  .strict()
  .refine((u) => u.labels.length > 0 || u.kinds.length > 0, { message: 'usedFor needs at least one label or kind, so a server is never triggered by every ticket' });

const ServerBase = z
  .object({
    name: z.string().regex(NAME, 'a server name is lower case letters, digits and - (2 to 40 characters)'),
    purpose: z.string().min(5).max(240),
    status: z.enum(['proposed', 'approved', 'disabled']),
    /** `http` and `stdio` are MCP servers; `builtin` is an engine adapter (code in the factory, no server) named by `adapter`. */
    transport: z.enum(['http', 'stdio', 'builtin']),
    /** For `builtin`: the id of the engine adapter this entry configures (see src/mcp/sources.ts). */
    adapter: z.string().regex(NAME, 'an adapter id is lower case letters, digits and - (2 to 40 characters)').optional(),
    url: z.string().max(300).optional(),
    allowedHosts: z.array(z.string().regex(HOST)).default([]),
    command: z.string().max(300).optional(),
    args: z.array(z.string().max(200)).max(20).default([]),
    env: z.array(z.enum(STDIO_ENV_ALLOWED)).default([]),
    /** The name of the environment variable a stdio server expects its token in. */
    tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{2,40}$/).optional(),
    tokenSecret: z.enum(KNOWN_SECRETS).optional(),
    /** Header name for an http server's token. Bearer scheme unless `authScheme` is `none`. */
    authHeader: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,40}$/).default('Authorization'),
    authScheme: z.enum(['bearer', 'none']).default('bearer'),
    tools: z.array(ToolSchema).max(20).default([]),
    scrub: z.array(z.enum(SCRUBBERS)).default([]),
    maxCallsPerTicket: z.number().int().min(1).max(20).default(3),
    maxResultKb: z.number().int().min(1).max(256).default(24),
    timeoutSeconds: z.number().int().min(1).max(120).default(20),
    usedFor: UsedForSchema,
    roles: z.array(z.enum(ROLES)).min(1),
    /**
     * The data-request channel (see src/mcp/requests.ts). An agent may ASK the engine to look something up on this server; the engine
     * decides. All of these are optional and a server with none of them cannot be asked for by an agent at all.
     *
     * `agentMayRequest`: an agent may ask for this server on any ticket, not only on tickets `usedFor` names.
     * `requestTool`: the ONE allowlisted tool an agent's request is turned into, and the name of the argument that receives the ref the
     *   agent wrote (after strict checks). The agent never names a tool or any other argument.
     * `refPattern`: a regular expression the whole ref must match (for example a session id's shape).
     * `refHint`: one line telling an agent what a ref for this server looks like.
     * `approval`: `owner` (the default) asks the owner before the first call for each ref; `auto` does not.
     */
    agentMayRequest: z.boolean().default(false),
    requestTool: z.object({ tool: z.string().regex(TOOL), argName: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,40}$/) }).strict().optional(),
    refPattern: z.string().min(1).max(200).optional(),
    refHint: z.string().min(3).max(160).optional(),
    approval: z.enum(['auto', 'owner']).default('owner'),
  })
  .strict();

function check(s: z.infer<typeof ServerBase>, ctx: z.RefinementCtx): void {
  const bad = (path: string, message: string): void => ctx.addIssue({ code: 'custom', path: [path], message });
  if (s.refPattern !== undefined) {
    const why = refPatternProblem(s.refPattern);
    if (why) bad('refPattern', why);
  }
  if (s.transport === 'builtin') {
    // A built-in adapter is factory code that calls a vendor's normal read-only web API on the host. The same entry fields that
    // govern an MCP server govern it (status, roles, usedFor, scrub, call and size limits, approval); it has no tools of its own.
    if (!s.adapter) return bad('adapter', 'a built-in entry needs adapter, the id of the engine adapter it configures');
    if (s.url || s.allowedHosts.length > 0 || s.command || s.args.length > 0 || s.env.length > 0 || s.tokenEnv) bad('url', 'url, allowedHosts, command, args, env and tokenEnv are for MCP servers only');
    if (s.tools.length > 0 || s.requestTool || s.usedFor.tool) bad('tools', 'a built-in adapter has no MCP tools: tools, requestTool and usedFor.tool are for MCP servers only');
    return;
  }
  if (s.adapter) bad('adapter', 'adapter is for built-in entries only');
  if (s.transport === 'http') {
    if (!s.url) return bad('url', 'an http server needs a url');
    if (s.command || s.args.length > 0 || s.env.length > 0 || s.tokenEnv) bad('command', 'command, args, env and tokenEnv are for stdio servers only');
    let u: URL | undefined;
    try {
      u = new URL(s.url);
    } catch {
      return bad('url', 'the url is not a valid URL');
    }
    if (u.protocol !== 'https:') bad('url', 'the url must be https');
    if (u.username || u.password) bad('url', 'the url must not carry a user name or password');
    if (u.port) bad('url', 'the url must use the default port');
    if (s.allowedHosts.length === 0) bad('allowedHosts', 'list the exact hostnames this server may be called on');
    else if (!s.allowedHosts.includes(u.hostname.toLowerCase())) bad('url', 'the url host is not in allowedHosts');
    if (s.status === 'approved' && s.authScheme !== 'none' && !s.tokenSecret) bad('tokenSecret', 'an approved http server needs tokenSecret (a name `factory secrets` knows), or authScheme: none');
  } else {
    if (!s.command) return bad('command', 'a stdio server needs command, an absolute path to a pinned program');
    if (s.url || s.allowedHosts.length > 0) bad('url', 'url and allowedHosts are for http servers only');
    if (!s.command.startsWith('/') || /[\0\r\n]/.test(s.command) || s.command.split('/').includes('..')) bad('command', 'command must be an absolute path with no .. and no line breaks (it is never run through a shell)');
    if (s.args.some((a) => /[\0\r\n]/.test(a))) bad('args', 'an argument must not contain a null or a line break');
    if (s.tokenSecret && !s.tokenEnv) bad('tokenEnv', 'a stdio server with a tokenSecret needs tokenEnv, the variable name it reads its token from');
    if (s.tokenEnv && !s.tokenSecret) bad('tokenSecret', 'tokenEnv needs tokenSecret');
  }
  if (s.status === 'approved' && s.tools.length === 0) bad('tools', 'an approved server needs at least one allowlisted tool');
  const names = s.tools.map((t) => t.name);
  if (new Set(names).size !== names.length) bad('tools', 'a tool is listed twice');
  if (s.usedFor.tool && !names.includes(s.usedFor.tool)) bad('usedFor', 'usedFor.tool is not in tools');
  if (s.requestTool && !names.includes(s.requestTool.tool)) bad('requestTool', 'requestTool.tool is not in tools');
}

/** A pattern that is used on text an agent wrote must compile and must not be the kind that backtracks without end. */
export function refPatternProblem(pattern: string): string | undefined {
  try {
    new RegExp(`^(?:${pattern})$`);
  } catch {
    return 'refPattern is not a valid regular expression';
  }
  // A group that repeats and itself contains a repeat ((a+)+, (.*)*) is how a pattern is made to take forever.
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) return 'refPattern repeats a repeated group, which can take very long on some text; write it flatter';
  if (/\(\?<?[=!]/.test(pattern)) return 'refPattern may not use lookahead or lookbehind';
  return undefined;
}

/** Emails are always scrubbed: the owner's rule is no email addresses anywhere. A list that leaves them out gets them added. */
export const ServerSchema = ServerBase.superRefine(check).transform((s) => ({ ...s, scrub: [...new Set<ScrubName>(['emails', ...s.scrub])] }));
export type McpServer = z.infer<typeof ServerSchema>;

const FileSchema = z.object({ servers: z.array(z.unknown()).max(20) }).strict();

export interface Registry {
  /** False when the workspace has no mcp/servers.yaml. */
  exists: boolean;
  file: string;
  servers: McpServer[];
  /** Entries that did not validate, each with a plain reason. They are never used. */
  problems: string[];
}

export const registryFile = (workspace: string): string => join(workspace, 'mcp', 'servers.yaml');

/** Reads and validates a registry. Never throws: a bad entry is a problem and the entry is dropped, so one typo cannot enable another server. */
export function parseRegistry(text: string, file = 'servers.yaml'): Registry {
  const out: Registry = { exists: true, file, servers: [], problems: [] };
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    out.problems.push(`${file} is not valid YAML: ${String((e as Error).message).split('\n')[0]!.slice(0, 160)}`);
    return out;
  }
  if (raw === null || raw === undefined) return out;
  const top = FileSchema.safeParse(raw);
  if (!top.success) {
    out.problems.push(`${file}: expected a top-level "servers:" list and nothing else (${top.error.issues[0]?.message ?? 'invalid'})`);
    return out;
  }
  const seen = new Set<string>();
  top.data.servers.forEach((entry, i) => {
    const r = ServerSchema.safeParse(entry);
    const label = typeof (entry as { name?: unknown } | null)?.name === 'string' ? (entry as { name: string }).name.slice(0, 40) : `#${i + 1}`;
    if (!r.success) {
      const issue = r.error.issues[0]!;
      out.problems.push(`server ${label}: ${issue.path.join('.') || 'entry'}: ${issue.message}`);
      return;
    }
    if (seen.has(r.data.name)) {
      out.problems.push(`server ${label}: the name is used twice; the second entry was dropped`);
      return;
    }
    seen.add(r.data.name);
    out.servers.push(r.data);
  });
  return out;
}

export function loadRegistry(workspace: string): Registry {
  const file = registryFile(workspace);
  if (!existsSync(file)) return { exists: false, file, servers: [], problems: [] };
  return parseRegistry(readFileSync(file, 'utf8'), file);
}

export const approved = (r: Registry): McpServer[] => r.servers.filter((s) => s.status === 'approved');

/** Whether a ticket's labels or kind are ones the entry says may trigger it. */
export function triggeredBy(s: McpServer, ticket: { labels: string[]; kind: string }): boolean {
  return s.usedFor.labels.some((l) => ticket.labels.includes(l)) || s.usedFor.kinds.includes(ticket.kind as 'bug' | 'feature' | 'chore');
}

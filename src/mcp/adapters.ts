import type { McpBroker } from './broker.js';
import { approved, triggeredBy, type McpRole, type Registry } from './registry.js';

/**
 * THE EXTENSION POINT. An adapter is engine-side code that, for one ticket, asks one approved MCP server for something and returns
 * a section for the agents' briefs, the way `src/design/figma-step.ts` does for a Figma link. To add one:
 *
 *   1. add the server to `<workspace>/mcp/servers.yaml` and get it approved (see mcp/README.md);
 *   2. write an `McpAdapter` below (or in your own module) that finds what to ask about in the ticket and calls
 *      `broker.call(ticket, server, tool, args)`; the broker enforces the registry (approved, allowlisted tool, budget, scrubbing);
 *   3. add it to `ADAPTERS`.
 *
 * `ADAPTERS` is empty: no adapter runs by default, and the factory contacts no MCP server until the owner adds one and approves its entry.
 */

export interface AdapterTicket {
  id: string;
  title: string;
  description: string;
  labels: string[];
  kind: string;
}

export interface McpSection {
  server: string;
  title: string;
  /** Already scrubbed and framed as quoted data by the broker. */
  summary: string;
  /** Which agent briefs may receive it. The reviewer is never one of them. */
  roles: McpRole[];
}

export interface AdapterOutput {
  section: McpSection | null;
  /** Plain notes for the owner: what was asked and not shown, and why. */
  notes: string[];
}

export interface AdapterInput {
  ticket: AdapterTicket;
  /** The ticket text with the owner's answers, where links are looked for. */
  text: string;
  broker: McpBroker;
  registry: Registry;
}

export interface McpAdapter {
  name: string;
  run(input: AdapterInput): Promise<AdapterOutput>;
}

/** No adapter is enabled by default. */
export const ADAPTERS: McpAdapter[] = [];

export async function runAdapters(adapters: McpAdapter[], input: AdapterInput): Promise<{ sections: McpSection[]; notes: string[] }> {
  const sections: McpSection[] = [];
  const notes: string[] = [];
  for (const a of adapters) {
    try {
      const out = await a.run(input);
      if (out.section) sections.push(out.section);
      notes.push(...out.notes);
    } catch {
      notes.push(`The ${a.name} adapter failed unexpectedly; nothing from it was used.`);
    }
  }
  return { sections, notes };
}

const ID = /^[A-Za-z0-9_-]{6,80}$/;

/**
 * A TEMPLATE, not a feature: it is not in `ADAPTERS`, it knows no vendor, and it does nothing unless the registry entry it is built for
 * is approved and the ticket is one the entry says may trigger it. It shows the shape of an adapter:
 *
 *   - find a link in the ticket whose host is EXACTLY one of the entry's `usedFor.hosts` (https, no user name, no port);
 *   - take the last path segment as an id (letters, digits, _ and -, 6 to 80 characters);
 *   - call the entry's `usedFor.tool` (or its first allowlisted tool) with `{ [argName]: id }`;
 *   - hand the broker's scrubbed, quoted summary back as a section for the roles the entry lists.
 *
 * The argument name and the shape of the answer are the server's; look them up in the vendor's current documentation.
 */
export function sessionLinkTemplate(serverName: string, argName = 'id'): McpAdapter {
  return {
    name: `template:${serverName}`,
    async run({ ticket, text, broker, registry }) {
      const entry = approved(registry).find((s) => s.name === serverName);
      if (!entry || !triggeredBy(entry, ticket) || entry.usedFor.hosts.length === 0) return { section: null, notes: [] };
      let id: string | undefined;
      for (const raw of text.match(/https:\/\/[^\s)>\]"'<]+/g) ?? []) {
        let u: URL;
        try {
          u = new URL(raw.replace(/[.,;:!?]+$/, ''));
        } catch {
          continue;
        }
        if (u.protocol !== 'https:' || u.username || u.password || u.port || !entry.usedFor.hosts.includes(u.hostname.toLowerCase())) continue;
        const last = u.pathname.split('/').filter(Boolean).pop();
        if (last && ID.test(last)) {
          id = last;
          break;
        }
      }
      if (!id) return { section: null, notes: [] };
      const tool = entry.usedFor.tool ?? entry.tools[0]?.name;
      if (!tool) return { section: null, notes: [] };
      const r = await broker.call(ticket.id, serverName, tool, { [argName]: id });
      if (r.refused) return { section: null, notes: [`The ticket links a ${serverName} record but it was not read (${r.refused}).`] };
      if (!r.summary) return { section: null, notes: [`The ticket links a ${serverName} record but nothing could be shown (${r.withheld.join('; ') || 'no content'}).`] };
      return { section: { server: serverName, title: `From ${serverName}`, summary: r.summary, roles: entry.roles }, notes: r.withheld.length > 0 ? [`Part of the ${serverName} result was not shown (${r.withheld.join('; ')}).`] : [] };
    },
  };
}

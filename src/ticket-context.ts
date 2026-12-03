import { addImageData } from './design/bundle.js';
import type { FigmaFetch } from './design/figma.js';
import { figmaForTicket, figmaKey, nextFigmaAttempt, type FigmaStepResult } from './design/figma-step.js';
import type { Ticket } from './intake/tracker.js';
import { answersFor, withAnswers } from './log/revision.js';
import { ADAPTERS } from './mcp/adapters.js';
import { McpBroker } from './mcp/broker.js';
import { loadRegistry } from './mcp/registry.js';
import { DataChannel, dataBrief } from './mcp/requests.js';
import { mcpForTicket } from './mcp/step.js';
import type { Deps } from './orchestrator.js';
import { secret } from './secrets.js';

/**
 * The ticket context: everything that is read or fetched about a ticket, once, before it is planned. It is a module with one entry,
 * `prepareTicketContext`, and it owns the log keys of the steps behind it, so a crash-resume replays them from here and nowhere else:
 *
 *   design:<ticket>                       the image attachments of a UI ticket
 *   figma:<ticket>:<rev>:<attempt>        the Figma read (a failed read is tried again on a later run, up to FIGMA_ATTEMPTS)
 *   mcp-step:<ticket>:<rev>               what the enabled MCP adapters read, kept for the briefs
 *
 * What a caller must know:
 * - Call it once per run, after the intake step, with `stillHeld` (the lease check). It checks the lease once, after the attachments
 *   and before it reads the owner's answers, as the orchestrator always has.
 * - `rev` is the number of owner answers so far; every key that depends on it carries it. `ticket` is the tracker's text with those
 *   answers appended, and is what the agents are given.
 * - No read fails the ticket. A Figma read that cannot finish becomes a note, and an MCP read or the data channel that cannot start
 *   becomes nothing. An attachment that cannot be downloaded does throw, so a person sees it instead of the ticket being coded
 *   against a missing design.
 * - `briefFor(role)` is the data-request brief for that role, or '' when the registry has no approved source.
 * - The seam is `Deps`: the tracker, the log, the limits and the injectable `figma` and `mcp` fetches. Tests pass fakes there; there
 *   is no other adapter.
 */
export interface TicketContext {
  /** The ticket as the agents see it: the tracker's text plus the owner's answers. */
  ticket: Ticket;
  /** The revision: how many owner answers there are. Plans, bases and questions are keyed by it. */
  rev: number;
  /** The Figma read for this revision, when it is a UI ticket. */
  figma: FigmaStepResult | undefined;
  /** The data-request channel, when the registry has an approved source. */
  channel: DataChannel | undefined;
  /** The data-request brief for a role. */
  briefFor(role: 'investigator' | 'coder'): string;
}

/** A UI ticket: the ones whose reference design is read (attachments, Figma links). */
export const isUiTicket = (labels: string[]): boolean => labels.includes('ui') || labels.includes('playbook:ui-feature');

type ContextDeps = Pick<Deps, 'log' | 'tracker' | 'limits' | 'figma' | 'mcp'> & { ctx: Pick<Deps['ctx'], 'paths'> };

/** The broker for the registry. The data channel also gets the built-in sources; the plain MCP read does not. */
function brokerFor(deps: ContextDeps, registry: ReturnType<typeof loadRegistry>, withBuiltins: boolean): McpBroker {
  const { log, ctx, mcp } = deps;
  return new McpBroker({
    registry,
    log,
    stateDir: ctx.paths.state,
    secret: mcp?.secret ?? ((n) => secret(n)),
    fetch: mcp?.fetch,
    spawn: mcp?.spawn,
    ...(withBuiltins ? { builtins: mcp?.builtins } : {}),
  });
}

export async function prepareTicketContext(deps: ContextDeps, id: string, intaken: Ticket, stillHeld: () => void): Promise<TicketContext> {
  const { log, tracker, limits, ctx } = deps;
  const { paths } = ctx;

  // A UI ticket's image attachments are its reference design. They are fetched once, checked by their bytes, and kept in the
  // workspace's designs/<ticket>/ next to any images the owner added by hand. A failed download stops the ticket so a person
  // (or a retry) sees it, instead of coding against a missing design.
  if (tracker.attachments && tracker.download && isUiTicket(intaken.labels)) {
    const dl = tracker;
    await log.once(`design:${id}`, 'design', id, async () => {
      const wanted = (await dl.attachments!(id)).filter((a) => /^image\/(png|jpeg|webp)$/i.test(a.mimeType) && a.size <= 5 * 1024 * 1024).slice(0, 10);
      const files: { name: string; data: Buffer }[] = [];
      for (const a of wanted) files.push({ name: a.filename, data: await dl.download!(a, 5 * 1024 * 1024) });
      return addImageData(paths.workspace, id, files);
    });
  }
  // Each owner answer to a needs-info question starts a new revision: new base, new plan, the answers on the ticket.
  stillHeld();
  const answers = answersFor(log, id);
  const rev = answers.length;
  const ticket = withAnswers(intaken, answers);
  // A Figma link on a UI story (in the description, the owner's comments or answers, or the issue's web links) is read on the host
  // with the owner's token into the same design folder as the attachments. It never fails the ticket: what could not be read
  // becomes a note in the pull request.
  const figma = isUiTicket(ticket.labels)
    ? await log.once<FigmaStepResult>(figmaKey(id, rev, nextFigmaAttempt(log, id, rev)), 'design', id, async () => {
        try {
          const trackerLinks = tracker.designLinks ? await tracker.designLinks(id).catch(() => []) : [];
          return await figmaForTicket({ workspace: paths.workspace, ticket: id, text: ticket.description, trackerLinks, token: deps.figma?.token ?? secret('FIGMA_TOKEN'), fetch: deps.figma?.fetch ?? (fetch as unknown as FigmaFetch) });
        } catch {
          return { links: 0, images: 0, notes: ['The ticket may link a Figma file, but reading it failed unexpectedly; no design reference was used.'] };
        }
      })
    : undefined;
  // MCP servers the owner approved are read here, on the host, by the adapters that are enabled (none by default). What they return is
  // scrubbed and kept for the investigator's and coder's briefs; it is never evidence, and it never fails the ticket.
  const mcpAdapters = deps.mcp?.adapters ?? ADAPTERS;
  if (mcpAdapters.length > 0) {
    await log.once(`mcp-step:${id}:${rev}`, 'mcp-step', id, async () => {
      try {
        const registry = loadRegistry(paths.workspace);
        const broker = brokerFor(deps, registry, false);
        return await mcpForTicket({ stateDir: paths.state, ticket: { id, title: ticket.title, description: ticket.description, labels: ticket.labels, kind: ticket.kind }, text: ticket.description, broker, registry, adapters: mcpAdapters });
      } catch {
        return { sections: 0, notes: ['An MCP server was configured but reading it failed unexpectedly; nothing from it was used.'] };
      }
    });
  }
  // The data-request channel: an agent may ASK for outside data, and this engine decides (src/mcp/requests.ts). Built only when the
  // registry has an approved source, so a workspace without one behaves exactly as before.
  let channel: DataChannel | undefined;
  try {
    const registry = loadRegistry(paths.workspace);
    if (registry.servers.some((x) => x.status === 'approved')) {
      const links = tracker.designLinks ? await tracker.designLinks(id).catch(() => [] as string[]) : [];
      channel = new DataChannel({
        registry,
        broker: brokerFor(deps, registry, true),
        log,
        ticket: { id, labels: ticket.labels, kind: ticket.kind },
        rev,
        answers: answers.map((a) => a.text),
        haystack: [ticket.title, ticket.description, ...links].join('\n'),
        checkBudget: () => limits.check(id),
      });
    }
  } catch {
    channel = undefined;
  }
  const briefFor = (role: 'investigator' | 'coder'): string => (channel ? dataBrief(channel.registry, ticket, role, role === 'coder' ? 3 : 5) : '');
  return { ticket, rev, figma, channel, briefFor };
}

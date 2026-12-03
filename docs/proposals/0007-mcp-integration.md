# Proposal 0007: where MCP servers fit

Status: built 2026-12-02 (the registry, the broker, `factory mcp list` and `check`, the doctor line, the extension point). No MCP server has been contacted: every test uses a fake. No adapter is enabled and no real vendor is named in the code; the example entries are placeholders.

## Decision

**MCP servers are called by the engine, on the host, never from inside the sandbox.** A workspace keeps a reviewed catalogue, `<workspace>/mcp/servers.yaml`. The engine's broker (`src/mcp/broker.ts`) calls an approved server's allowlisted read-only tools, scrubs the answer, cuts it to a size, and gives the investigator and coder a short quoted summary as a section of their brief. Agents get no MCP tool, no credential and no network. This is the pattern the Figma adapter (`src/design/figma.ts`) and the Jira intake already follow.

## Why

- **Containment.** The sandbox has no network on purpose. An MCP tool inside it needs a route to a third-party service and a credential for it; one prompt-injected page of results is then an instruction channel with network access. On the host, the factory decides what is asked and nothing in a result can ask for more.
- **The owner's rule: no email addresses anywhere.** The servers named so far (session replay, observability, Jira) hold personal data: users' names, emails, IP addresses, page text, request bodies. If an agent called them, that data would be in its context and in its trajectory. On the host the broker removes it first, and fails closed: if it cannot finish scrubbing, nothing is shown.
- **Evidence.** The plane's rule is that nothing an agent fetches is evidence. What the engine reads is context for the agents, labelled as quoted data, and never counted as proof.
- **Cost and repeatability.** A budget per ticket and one call per distinct question, kept in the event log, so a retried run does not call the server again and the owner can see what was asked.

## What was built

| Piece | Where |
| --- | --- |
| Registry: a strict schema for `mcp/servers.yaml`; a bad entry is dropped with a reason and never enables another | `src/mcp/registry.ts` |
| Scrubbers: emails and credentials always; `ips`, `phones`, `urlQuery` by entry; the server's own token; every string and key; fail closed | `src/mcp/scrub.ts` |
| Transports: the small part of MCP the broker needs (`initialize`, `tools/list`, `tools/call`) over Streamable HTTP and over a child process's standard input and output; no new dependency | `src/mcp/transport.ts` |
| Broker: approved only, allowlisted read-only tools only, the server's own annotations double-checked, budget, size caps, idempotent per (ticket, server, tool, argument hash), the log holds no content | `src/mcp/broker.ts` |
| Extension point and a template adapter (not registered) | `src/mcp/adapters.ts` |
| The step that keeps sections for the briefs and the brief section (investigator and coder; never the reviewer) | `src/mcp/step.ts`, the two runners, the orchestrator |
| `factory mcp list` / `check [name]`, a `factory doctor` line | `src/cli.ts`, `src/doctor.ts` |
| Example catalogue with four proposed servers (Figma, Jira, session replay, observability) | `mcp/servers.example.yaml` |
| Built-in adapters as a second kind of source, resolved by the broker exactly like an MCP server | `src/mcp/sources.ts`, `src/mcp/broker.ts` |
| The data-request channel: an agent asks, the engine decides (allowlist, ref check, budget, owner approval), fetches through the broker and gives the same role one extra round with a quoted section | `src/mcp/requests.ts`, the orchestrator, `src/prset/render.ts`, `src/trace.ts` |

## Alternatives rejected

- **MCP servers inside the sandbox, with an egress allowlist.** An allowlist narrows the route but not what a result can say, and the personal data still lands in the agent's context before any scrubbing could happen. It also puts a third-party credential next to model-generated code.
- **A broker that agents call as a tool (host-side, over the model proxy).** (Superseded in part: the owner asked for a request channel. The agent still gets no tool. It writes a structured request, the engine decides, and the same role gets one more round; see `mcp/README.md`.) Safer than the above, and the right shape if agents ever need to ask follow-up questions. Not built: it gives an agent a way to decide what is asked, which the owner has not asked for. The broker's rules (allowlist, scrub, budget) would apply unchanged.
- **Skills that tell an agent how to use an MCP server.** Right for a person's own Claude Code on their own machine. In the sandbox there is nothing for such a skill to call.

## What would have to be true to reconsider

An agent needs to ask follow-up questions of a live system mid-run, and the answers cannot be scrubbed by a rule (so a person would have to review them), and the owner accepts a model-chosen query against production data. Then the host-side broker above, reachable over the model proxy with the same allowlist, scrubbing and budget, is the next step, and only for a named, approved server.

## Not every source needs a server

An MCP server is optional. A data source is either a built-in adapter (factory code calling the vendor's read-only web API with a token) or an MCP server (a hosted URL or a pinned local program). Prefer the adapter when the API is simple and read-only; use MCP when it saves real work. A local stdio server is third-party code on the host; a hosted one is a vendor endpoint with the same privacy question as the vendor's API. The rules are identical for both.

## What has not been proved

No real MCP server was contacted: the HTTP and stdio transports are tested against fakes (an in-process fake over the http transport and a small fake program for stdio). The real servers' exact auth, tool names, annotations, response shapes and rate limits are unverified. A work setup must try each server on non-production data first (`mcp/README.md`, "Before you approve a server at work").

No real model has issued a data request: the channel is tested with a scripted fake runner. No built-in adapter ships yet, and no real MCP server has been contacted.

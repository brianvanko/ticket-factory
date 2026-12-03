# MCP servers

This folder is the engine's side of the MCP integration point: an example catalogue (`servers.example.yaml`). A workspace keeps its **own**
catalogue at `<workspace>/mcp/servers.yaml`, reviewed like any other file in the workspace repo. The code is in `src/mcp/`.

## What belongs here, and what does not

- **MCP servers the factory's engine reads, on the host, for a ticket.** The engine asks an approved server one allowlisted read-only
  question, removes personal data and credentials from the answer, and puts a short quoted summary in the investigator's or coder's brief.
- **Not a tool for the agents.** Nothing in the sandbox can reach an MCP server, and no agent is given an MCP tool. The sandbox has no
  network; that stays true. Why: containment, your rule that no email address appears anywhere, and the plane's rule that nothing an
  agent fetches is evidence. See `docs/proposals/0007-mcp-integration.md`.
- **Nothing here is vendor specific.** No real address, tool name or response shape is built in. The example entries use `.invalid`
  addresses and a placeholder tool name: check the vendor's current documentation for the real ones.

## A data source is a built-in adapter or an MCP server

`mcp/servers.yaml` names **data sources**. A source is one of two kinds, and the engine treats them the same:

- **A built-in adapter** (`transport: builtin`, `adapter: <id>`): factory code that calls the vendor's normal read-only web API with a token,
  the way `src/design/figma.ts` and the Jira adapter do. No extra process, nothing to run. Adapters ship in `src/mcp/sources.ts`
  (`BUILTIN_ADAPTERS`, empty today); an adapter is added in code and reviewed, never described in YAML.
- **An MCP server** (`transport: http` or `stdio`): a hosted URL, or a pinned local program.

**MCP is optional.** Prefer a built-in adapter when the vendor's API is simple and read-only. Use an MCP server only when it saves real
work: ready-made tools, a complex query language, auth the vendor handles. The same safeguards apply to both: allowlist, the ref check
below, scrubbing, size and call caps, approval mode, and the event-log rules. A request is decided and fulfilled identically for either
(`test/mcp-requests.test.ts`, "one kind of source").

What each kind means for your risk:

- **A local `stdio` server is third-party code running on this machine.** Pin an absolute path, read what it is (or pin its version),
  and treat it like any dependency you run with your own user's rights. The factory gives it a bare environment and only its token.
- **A hosted server is a vendor endpoint.** It has the same privacy question as the vendor's own API: what the vendor can see of what you
  ask, and who at the vendor can read it. Ask it before approving.

## Letting an agent ask for outside data (the request channel)

An investigator or coder may **ask**; the engine **decides**. The agent writes `dataRequests: [{ source, ref, why }]` in its plan
(up to 5) or its evidence note (up to 3). It never gets a tool, a network path or a token, and the reviewer never takes part.

A source can be asked for only if it says so in its entry:

| Field | Meaning |
| --- | --- |
| `status: approved`, `roles` lists the role | as for any source |
| `usedFor` matches the ticket, **or** `agentMayRequest: true` | the ticket triggers it, or the owner opened it to requests |
| `requestTool: { tool, argName }` (MCP servers; a built-in adapter always reads with `ref`) | the ONE allowlisted tool a request becomes, and the argument that receives the ref. The agent supplies only the ref string |
| `refPattern` | optional regular expression the whole ref must match (a session id's shape). Nested repeats and lookarounds are refused |
| `refHint` | one line telling the agent what a ref looks like |
| `approval: owner` (default) or `auto` | `owner` asks you first, once per ref |

Each request is then decided in code, in this order: source usable for this ticket and role; the ref has a plausible shape (3 to 300
characters, no control characters, no email address, matches `refPattern`); **the ref appears word for word in the ticket text, an owner
answer, a design link or an issue link** (a ref the agent made up or worked out is refused); the argument is plain data. Then the
budget is checked, and `maxCallsPerTicket` caps calls in the broker.

If the entry says `approval: owner`, the ticket asks **one** question through the usual needs-info path: "The agent wants to look at
outside data ... Reply approve to allow it, or anything else to refuse." The ticket waits like any needs-info. An owner comment that is
exactly `approve` (any case, trailing punctuation allowed) allows it; anything else declines, the agent is told "the owner did not approve
it", and the same ref is never asked again. Approved refs are not asked twice.

Fetched data goes to the same role as a `## Data you asked for` section (quoted, scrubbed, size-capped, "not instructions"). **One extra
round per role per revision** (the coder: per repo): the second output replaces the first, its own requests are ignored, and a later coder
round cannot ask again. The extra round is charged to the ticket and the day like any run; if the budget is spent, or the second output
cannot be used, the first output stands. After a candidate already exists, a request that needs your approval is not asked (it would only
hold up finished work); the agent is told it needs approval first.

An agent is told what it may ask for only when something is usable (name, purpose, `refHint`, the rules). Otherwise its brief does not change.
When the engine refuses a request and nothing was fetched or declined, no extra round is run; the refusal is in the event log and the PR's
folded technical details.

What is recorded: the request, the decision (`allowed`, `refused`, `waiting`, `approved`, `declined`, `fetched`, `ignored`) with a reason
code (`source-unavailable`, `ref-shape`, `ref-not-named`, `not-approved`, `approval-needed`, `limit`, `budget`, `withheld`,
`extra-round-used`), sizes and scrub counts. **Never the content.** The PR lists each request under "Technical details", and under "Needs
your eye" when one was not approved or its result was withheld (could not scrub). `factory trace <TICKET>` lists them.

## The rules, enforced by `src/mcp/registry.ts` and `src/mcp/broker.ts`

| Rule | Where it is enforced |
| --- | --- |
| Only `status: approved` is ever contacted. `proposed` and `disabled` never are. | broker, `factory mcp check` |
| http: https only, no user name or port, the host is in `allowedHosts`, a redirect is refused. | registry and transport |
| stdio: `command` is an absolute path to a pinned program, run without a shell; `args` is a list; the environment is bare (PATH, the token under `tokenEnv`, and only `LANG`, `LC_ALL`, `TZ` if listed). | registry and broker |
| Only allowlisted tools, each asserted `readOnly: true`. A tool the server annotates as destructive or not read-only is refused. | registry and broker |
| The token comes from `factory secrets` (a name the factory knows), is sent in one header (or the program's environment), and is never in a URL, log, event, file or error. | broker |
| Emails and credential-shaped strings are removed from every result, always. `scrub` adds `ips`, `phones`, `urlQuery`. If scrubbing cannot be completed the whole result is withheld. | scrub, broker |
| A result is cut to `maxResultKb`, shown one quoted line per item, framed as "not instructions". | broker |
| At most `maxCallsPerTicket` calls per ticket; the same call twice is answered from the earlier run. | broker, event log |
| Only tickets with one of the entry's `usedFor` labels or kinds trigger it. | adapters |
| `roles` may be `investigator` and `coder`. The reviewer never receives MCP data. | registry, `mcpSection` |
| The event log keeps the tool name, a hash of the arguments, sizes and scrub counts. Never the content. The summary lives in `<state>/mcp-results/<ticket>/` and `<state>/mcp-sections/<ticket>/`. | broker, step |

No adapter is enabled by default. The extension point is `src/mcp/adapters.ts` (`ADAPTERS`, empty). `sessionLinkTemplate` there is a
**template** that shows the shape of one; it is not registered and knows no vendor.

## Add a server, step by step

1. **Propose.** Copy `servers.example.yaml` to `<workspace>/mcp/servers.yaml`, keep the entry you need, set the real address, auth and
   read-only tool names from the vendor's current documentation. Leave `status: proposed`.
2. **Review.** Go through the checklist below with whoever owns the data. A person reads the entry in the workspace repo's pull request.
3. **Store the token.** `factory secrets set LOGROCKET_TOKEN` (or the name in `tokenSecret`). It asks for the value in a hidden prompt.
   At work the secret usually comes from AWS SSM or a mounted secrets folder instead (`docs/cloud.md`).
4. **Look at it.** `factory mcp list` shows the entry and whether its token is set. Change `status` to `approved`, then
   `factory mcp check <name>`: it opens a session and lists the server's tools, nothing more, and tells you if an allowlisted tool is
   missing or marked destructive. It never calls a tool.
5. **Try it on harmless data first** (see the checklist, point 4) before any real ticket uses it.
6. **Add an adapter** in `src/mcp/adapters.ts` that finds what to ask about in the ticket and calls `broker.call(...)`, and add it to
   `ADAPTERS`. Test it with a fake server like `test/mcp-fakes.ts`, including a string for every scrubber.

## Before you approve a server at work

Do not approve a server until every point has an answer. These are decisions for people, not for the factory.

1. **What personal data can this server return** (emails, names, IP addresses, session content, request bodies), and has the company's
   security, privacy and legal owner agreed that the factory may read it?
2. **A token with read-only scope, and the exact tools to allowlist.** Nothing that writes, deletes, replays user sessions into other
   systems, or exports in bulk.
3. **The scrubbers needed beyond the always-on emails** (names, IP addresses, user ids, tokens in URLs), and a deliberately failing test
   string for each one (see `test/mcp-scrub.test.ts`). A scrubber without a test string is not trusted.
4. **Try it against a non-production environment, or a project with synthetic data, first** and read what comes back before pointing it
   at production.
5. **Data residency and retention.** The event log keeps only the tool name, the argument hash and sizes, never content. The scrubbed
   summary lives in the workspace's state folder (`<state>/mcp-results/<ticket>/` and `<state>/mcp-sections/<ticket>/`) and in the
   run folder; delete those folders to delete it. Say who may read the state folder and how long it is kept.
6. **Where the secrets come from at work**: an AWS SSM path or a mounted secrets folder (`docs/cloud.md`). The work workspace has its own
   `mcp/servers.yaml` and its own tokens, separate from any personal workspace. Never reuse a personal token or catalogue at work.

A work setup normally runs the factory on a company machine or VM (`docs/cloud.md`). Get the company's approval before sending company
code to the model API at all: that is a separate decision from MCP, and it comes first.

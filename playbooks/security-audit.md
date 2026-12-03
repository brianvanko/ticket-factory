---
name: security-audit
status: active
roles: [investigator]
use-when: read the code for weaknesses; no changes and no exploits
inspired-by: pstack poteto-mode/playbooks/investigation.md
---
# Playbook: security audit (read-only)

The ticket asks for a read of the code for weaknesses. No code changes and no running of exploits. The output is a short list of
findings the owner can approve one by one; each approved finding becomes its own ticket under the `security-fix` playbook.

Look for these, and only these:
- injection: user input reaching SQL, a shell, a file path, a template or an HTML response without being bound or escaped;
- missing or broken authorization: an endpoint or action that does not check who is asking, checks the wrong thing, or trusts an id from the client;
- unsafe deserialization: loading data from a request or a file with a loader that can run code;
- SSRF: the server fetching a URL the client chose;
- path traversal: a client-chosen name used to read or write files;
- hard-coded secrets: a key, token or password written in the code or in a checked-in config;
- weak cryptography: a home-made scheme, a broken hash for passwords, a fixed key or nonce;
- information leaks: errors, logs or responses that show internals or personal data.

Investigator:
1. Read the code the ticket points at (or the whole repo's entry points: routes, background jobs, anything that takes input).
   Follow each input to where it is used. A weakness you did not trace from an input to a dangerous use is a guess, not a finding.
2. Set `repos` to `[]` and put the answer in `needsInfo`. Start it with this line, alone:
   `SECURITY-AUDIT-FINDINGS`
   then one line per finding, in exactly this shape, with ` | ` between the six fields and nothing else on the line:
   `FINDING: <repo> | <path>:<line> | <severity> | <kind> | <why> | <how a test could show it>`
   - `<repo>` is the repo's name from the repositories section; `<path>:<line>` is relative to the repo root.
   - `<severity>` is one of low, medium, high, critical. `<kind>` is one of injection, authorization, deserialization, ssrf, path-traversal, hardcoded-secret, weak-crypto, information-leak, other.
   - `<why>` is one paragraph on one line: the input, the path it takes, and the harm. `<how a test could show it>` says what a test would send, using made-up data only, and what it would see.
   - At most ten findings, the most serious first. Say in a last plain sentence what you did not look at.
3. A secret you find in the code is reported by place and kind only: write `hardcoded-secret` and say what kind it looks like (an AWS key, a database password) in `<why>`. Never copy its value, not even part of it. The owner rotates it; the factory never does.
4. Do not report a style problem, a missing header you cannot tie to code, a dependency version (that is a different ticket kind), or something you could not trace. Fewer, real findings are worth more than a long list.
5. Say what you could not verify. "I read this and did not run it" is the honest state of every finding here.

## JavaScript and TypeScript sites (Next.js, Express and similar)

For a JS or TS repo, look in these places first. Each is a place to trace from an input to a dangerous use, not a pattern to report on sight.
- Route handlers and server actions without an auth guard: list every route file (Next.js `route.ts`, `pages/api`, Express routers, server actions),
  and for each one find whether it calls the project's own guard before it reads or writes anything. A route with no guard is a finding only
  if it returns or changes something that should be private.
- Middleware that misses paths: read the `matcher` or the route list and check it against the routes that exist; a path the middleware does not cover is unguarded.
- `dangerouslySetInnerHTML`, `innerHTML`, or HTML built by joining strings, with data that came from a request or the database.
- `eval`, `new Function`, `vm`, or `child_process` with anything from a request.
- SQL built by string concatenation or template literals instead of bound parameters.
- `fetch` or an HTTP client called with a URL the client chose (SSRF), and file paths built from a client-chosen name.
- CORS with a wildcard origin together with credentials, and cookies set without `httpOnly`, `secure` or `sameSite`.
- Secrets in `NEXT_PUBLIC_` variables or anything else that is sent to the browser.
- Guards that are written and never called. When the ticket or the plane's report lists exported functions that nothing imports (names like
  `requireAdmin`, `verifyToken`, `validateApiKey`), treat each as a lead, not a finding: read every place that should have called it, and report only
  the route or action you showed is missing the check.

# Sealed cases

Acceptance cases that no coding agent may read. They hold the product promises
per repo plus the backtest bugs.

- The agent sandbox never mounts this directory. Only the verification plane's
  journey container does.
- Reports from a sealed run show a case number and a pass count, nothing else.
  No screenshot is taken when a sealed browser case fails.
- If this directory cannot be reached, a run says "sealed cases did NOT run"
  and is never reported as a pass.
- `proposed/<repo>/` is the quarantine for drafted cases. The discover step may
  draft a case there. The plane never runs it and no coding agent can read it. A
  draft counts only after the owner runs `factory sealed approve`.

In this scaffold the cases sit in the factory repo so the selftest can run.
On a real deployment keep them in a separate private repo that only the
verification workflow checks out, and never clone the factory repo into a sandbox.

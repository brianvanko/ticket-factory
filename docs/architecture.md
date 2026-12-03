# Architecture

How the orchestrator, the sandbox and the verification plane fit together.

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Work comes in"]
    J[Jira ticket]
    F[File ticket]
    T["Triggers: maintain, vulnerability scan,<br/>alert inbox, labelled backlog"]
    C["Component spec / Campaign"]
    D["Design bundle: images, criteria,<br/>Figma frames (read with a token)"]
  end

  subgraph Host["Orchestrator (host process: factory run / serve)"]
    Q[("Queue<br/>queue.db")]
    O["Orchestrator<br/>plan DAG, budgets, repair rounds"]
    L[("Event log<br/>events.db, append-only")]
    H["Halt file<br/>kill switch"]
  end

  subgraph Sandbox["Agent sandbox (throwaway container, no secrets)"]
    I[Investigator]
    K["Coder (one per repo)"]
    R[Reviewer]
    MP["Model proxy<br/>holds the API key"]
    EG["Egress allowlist<br/>package registries only"]
  end

  PV["Patch validation<br/>scope, protected paths, size"]

  subgraph Plane["Verification plane (containers on this Mac)"]
    L0["L0 to L4 ladder<br/>static, unit, contract, partial, full stack"]
    S["Sealed cases<br/>hidden from agents"]
    V["Design comparison<br/>Storybook render, pixel diff"]
    G{{"Gate<br/>pass / flagged / fail"}}
  end

  subgraph Out["Work goes out"]
    P["Draft PRs, cross-linked,<br/>with evidence and review bundle"]
    CM["Comment on the ticket"]
  end

  Owner(["You: review and merge"])

  J --> Q
  F --> Q
  T --> Q
  C --> Q
  D --> O
  Q --> O
  H -. stops .-> O
  O <--> L
  O --> I --> K --> R
  MP --- I
  MP --- K
  MP --- R
  EG --- K
  K --> PV --> ST["Local staging repo<br/>nothing reaches the code host yet"] --> Plane
  L0 --> G
  S --> G
  V --> G
  G -- "fail: feedback, one repair round" --> K
  G -- "pass or flagged: push the verified commit" --> R
  R --> P
  P --> CM
  P --> Owner
```

<details open>
<summary>The same diagram as plain text (for viewers that do not render Mermaid)</summary>

```text
 WORK COMES IN                     HOST PROCESS (factory run / serve)
 -------------                     ----------------------------------
 Jira ticket ----------+           +-----------+      +------------------------+
 File ticket ----------+---------> |  Queue    | ---> |  Orchestrator          |
 Triggers (maintain,   |           | queue.db  |      |  plan DAG, budgets,    |
  scan, alerts, label) |           +-----------+      |  repair rounds         |
 Component / Campaign -+                              +-----------+------------+
 Design bundle -----------------------------------------------^   |  ^
                                                                  |  |  Halt file (kill switch)
                                  Event log (events.db, append-only) <-> Orchestrator
                                                                  |
                                                                  v
        AGENT SANDBOX (throwaway container, no secrets)
        +-----------------------------------------------------------+
        |  Investigator -> Coder (one per repo) -> Reviewer         |
        |  Model proxy holds the API key; egress: registries only   |
        +-----------------------------+-----------------------------+
                                      | patch
                                      v
                       Patch validation (scope, protected paths, size)
                                      |
                                      v
                       Local staging repo (nothing reaches the code host yet)
                                      |
                                      v
        VERIFICATION PLANE (containers on this Mac)
        +-----------------------------------------------------------+
        |  L0..L4 ladder   Sealed cases (hidden)   Design comparison |
        |                  \              |              /          |
        |                   +----->  GATE: pass / flagged / fail     |
        +-----------------------------+-----------------------------+
                  fail: feedback,     |  pass or flagged: push the
                  one repair round    v  verified commit
                  back to the Coder   Reviewer
                                      |
                                      v
                 Draft PRs (cross-linked, with evidence) + ticket comment
                                      |
                                      v
                           YOU: review and merge
```

</details>

Three planes, three sets of credentials:

| Plane | Runs | Holds |
|---|---|---|
| Orchestrator | `src/orchestrator.ts` on the host | Code-host write access (`factory/*` branches only), tracker access, the model key |
| Agent sandbox | One throwaway container per agent run | Nothing of value: a short-lived run token that only its workspace's model proxy accepts, never the API key |
| Verification | Containers started by the plane (`src/verify/plane.ts` sequences the levels in `src/verify/levels/`); `verify.yml` on CI later | Test-only credentials, the sealed cases |

A PR is mergeable only with two keys for its exact head commit: a `pass` from verification and a human approval. A new commit
voids both. Always outside the factory: production deploys, migrations on real data, secrets, CI and deploy config,
force-push, merging.

## How a ticket flows

```
ticket -> pin base commits -> plan -> per repo, in dependency order:
                                        coder agent -> patch -> validate -> stage locally (nothing reaches the code host yet)
          -> verification plane on the staged commits -> evidence manifest and gate
          -> (gate failed: one repair round with the failure as feedback; nothing is pushed)
          -> gate pass: push the verified commit to factory/<ticket>; flagged: to factory/flagged/<ticket> (see the runbook on your CI)
          -> reviewer agent -> draft PRs, cross-linked, with the verdict, the system recap and the evidence -> comment on the ticket
```

Every arrow is a step keyed in an append-only SQLite log (`.factory/events.db`),
for example `pr:api:BUG-1`. The key column is UNIQUE, so a retried step returns
the first result instead of acting twice. A step that creates something outside
the log (a branch, a PR, a comment) looks for it first, because the log entry
and the external call cannot be written atomically. Crash recovery and a
planned restart are the same call: `factory resume`.

Three planes, three sets of credentials:

| Plane | Runs | Holds |
|---|---|---|
| Orchestrator | `src/orchestrator.ts` on the host | Code-host write access (`factory/*` branches only), tracker access, the model key |
| Agent sandbox | One throwaway container per agent run | Nothing of value: a short-lived run token that only its workspace's model proxy accepts, never the API key |
| Verification | Containers started by the plane (`src/verify/plane.ts` sequences the levels in `src/verify/levels/`); `verify.yml` on CI later | Test-only credentials, the sealed cases |

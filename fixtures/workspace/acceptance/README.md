# Acceptance cases

One folder per ticket id, written by a person *before* the ticket runs: `acceptance/<TICKET>/001.json`, journeys in the same
format as sealed cases. The plane runs them in the full stack as hidden cases (counts only), so the coder never sees or writes
them. A feature ticket with no folder here cannot pass the gate; a failing case fails it.

`factory acceptance new <TICKET>` makes the folder with templates, `factory acceptance check <TICKET>` checks your cases without running
anything, and `factory feature-ready <TICKET>` says whether the ticket is ready to run.

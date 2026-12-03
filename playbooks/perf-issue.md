---
name: perf-issue
status: active
roles: [investigator, coder]
use-when: something is slow, heavy or wasteful and a test can assert an exact measure
inspired-by: pstack poteto-mode/playbooks/perf-issue.md
---
# Playbook: performance issue

For a ticket that says something is slow, heavy or wasteful. The plane does not time anything: it runs tests and journeys
and does not compare speed. So a performance change can only be shown by something deterministic that a test can assert.
Do not claim a speed-up you cannot show that way.

Investigator:
1. Find out what the slow thing is and what it does: which request, job or query, how often it runs, and what makes it
   expensive (rows read, queries run, calls made, work repeated). Read the code and, where the repo has them, its own
   logs or query plans. Do not name a cause you have not traced.
2. Choose a measure the code can report exactly, and write it in the plan: the number of queries a request makes, the
   number of rows or items a call touches, the number of repeated calls, the size of a payload. Wall-clock time is not
   such a measure here. If the ticket only complains about time and no exact measure applies, set `needsInfo` and say
   what a person would have to supply (a benchmark, a profile, a target).
3. Look for the cheapest fix first, in this order, and stop at the first that meets the target:
   do not do the work at all; do it once instead of repeatedly; do less of it; do it later; do it cheaper.
4. Say how a test will show the improvement: before the change it reports the high count, after it the low one.

Coder:
1. Write the test that asserts the measure first (for example, a request makes at most N queries, a loop calls the
   lookup once) and see it fail on the current code for the reason in the plan.
2. Make the smallest change that moves the measure. Do not trade correctness for speed: the existing tests must still
   pass, and a cache or shortcut must be shown not to return stale or wrong results.
3. Do not add a new dependency, an index or a schema change: those are decisions for a person. If the fix needs one,
   say so in `notProvenYet` and stop at what the code alone can do.
4. In `out/evidence.json` report the measure before and after, how you obtained each, and in `notProvenYet` that real
   latency was not measured.

Reply: the measure, the number before and after, and what you could not measure.

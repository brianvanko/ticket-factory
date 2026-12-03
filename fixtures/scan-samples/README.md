# Scan samples

Tiny inputs used once, by hand, to capture the real output of the free scanners (Semgrep OSS and OSV-Scanner). The captures are in
`test/fixtures/scan-captures/` and the tests read those, not these files.

- `sast/` has two deliberate weaknesses (request data reaching `eval` and a shell command). It is never run or imported.
- `osv/` pins old, known-vulnerable packages (`requests==2.19.0`, `minimist@1.2.0`) so a scan has something to find. It is never installed.

Nothing here is part of the factory. A scanner pointed at this repository will report these files; that is why they are here.

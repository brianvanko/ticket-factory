import type { Detection } from '../onboard.js';

export interface Advisory {
  /** A stable id: GHSA-..., a CVE, GO-2024-..., or `npm:<n>` when the tool gives nothing better. */
  id: string;
  package: string;
  severity: string;
  /** Shown to people only as quoted data. Advisory text comes from outside, so it is never given to an agent as instructions. */
  title: string;
  fixedIn?: string;
  /** Which part of the repo it was found in (`dashboard (node)`). Set only when a repo has more than one scan target. */
  target?: string;
  /** Other ids the same advisory goes by (GHSA, CVE, PYSEC), when a source says. Used to tell that two sources found one advisory. */
  aliases?: string[];
  /** Which sources found it (`audit`, `osv`, `github`). Set only when `factory scan` asked more than one source. */
  foundBy?: string[];
}

/** Marks the line a scan command prints last, with the scanner's own exit status. A scan killed by a timeout never prints it. */
export const SCAN_EXIT = 'FACTORY_SCAN_EXIT=';
export const tracked = (cmd: string): string => `${cmd}; code=$?; echo; echo "${SCAN_EXIT}$code"`;

/** Splits a scan's stdout into the scanner's own output and the exit status it printed, or null when there is none. */
export function splitScanExit(stdout: string): { output: string; exit: number | null } {
  const m = new RegExp(`\\n?${SCAN_EXIT}(\\d+)\\s*$`).exec(stdout);
  return m ? { output: stdout.slice(0, m.index).trimEnd(), exit: Number(m[1]) } : { output: stdout, exit: null };
}

export interface ScanSpec {
  /** Commands run in the repo's toolchain container, after install. Their stdout is parsed. They may exit non-zero when advisories exist. */
  commands: string[];
  parse(stdout: string): Advisory[];
  /** Exit codes of the scanner that mean "it ran to the end": audit tools exit 1 when they find something, so that is fine; a kill or a crash is not. */
  okExit: number[];
  /** True only when the output is the tool's real report. A crash, an error object or empty output is not "no advisories". */
  valid(stdout: string): boolean;
}

function jsonObject(s: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(s) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
export const validNpmAudit = (s: string): boolean => { const o = jsonObject(s); return !!o && !('error' in o) && typeof o.vulnerabilities === 'object' && o.vulnerabilities !== null; };
export const validPnpmAudit = (s: string): boolean => { const o = jsonObject(s); return !!o && !('error' in o) && typeof o.advisories === 'object' && o.advisories !== null; };
export const validPipAudit = (s: string): boolean => { const o = jsonObject(s); return !!o && Array.isArray(o.dependencies); };
/** govulncheck -json starts with a `config` object; a run that died before analysing has none. */
export const validGovulncheck = (s: string): boolean => s.split(/\n(?=\{)/).some((c) => jsonObject(c)?.config !== undefined);

const clean = (s: unknown, max = 160): string => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[`]/g, "'").slice(0, max);

/** `npm audit --json` (npm 7+ shape). One advisory per (package, advisory) pair found in `via`. */
export function parseNpmAudit(stdout: string): Advisory[] {
  const out: Advisory[] = [];
  let data: { vulnerabilities?: Record<string, { name?: string; severity?: string; via?: unknown[]; fixAvailable?: unknown }> };
  try {
    data = JSON.parse(stdout);
  } catch {
    return out;
  }
  for (const [name, v] of Object.entries(data.vulnerabilities ?? {})) {
    for (const via of v.via ?? []) {
      if (typeof via !== 'object' || via === null) continue; // a string names another vulnerable package the finding came through
      const x = via as { source?: number; name?: string; title?: string; url?: string; severity?: string };
      const ghsa = /GHSA-[a-z0-9-]+/i.exec(x.url ?? '')?.[0];
      const fix = typeof v.fixAvailable === 'object' && v.fixAvailable !== null ? (v.fixAvailable as { version?: string }).version : undefined;
      out.push({ id: ghsa ?? `npm:${x.source ?? clean(x.title, 40)}`, package: x.name ?? name, severity: clean(x.severity ?? v.severity, 20), title: clean(x.title), fixedIn: fix });
    }
  }
  return dedupe(out);
}

/** `pnpm audit --json`. */
export function parsePnpmAudit(stdout: string): Advisory[] {
  let data: { advisories?: Record<string, { module_name?: string; severity?: string; title?: string; github_advisory_id?: string; id?: number; patched_versions?: string }> };
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  return dedupe(Object.values(data.advisories ?? {}).map((a) => ({ id: a.github_advisory_id ?? `npm:${a.id}`, package: clean(a.module_name, 80), severity: clean(a.severity, 20), title: clean(a.title), fixedIn: a.patched_versions })));
}

/** `pip-audit -f json`. */
export function parsePipAudit(stdout: string): Advisory[] {
  let data: { dependencies?: { name?: string; version?: string; vulns?: { id?: string; fix_versions?: string[]; description?: string }[] }[] };
  try {
    data = JSON.parse(stdout);
  } catch {
    return [];
  }
  const out: Advisory[] = [];
  for (const d of data.dependencies ?? []) for (const v of d.vulns ?? []) out.push({ id: clean(v.id, 60), package: clean(d.name, 80), severity: 'unknown', title: clean(v.description), fixedIn: v.fix_versions?.join(', ') });
  return dedupe(out);
}

/** `govulncheck -json`: a stream of JSON objects; a `finding` names an OSV id the code really reaches. */
export function parseGovulncheck(stdout: string): Advisory[] {
  const objects: Record<string, unknown>[] = [];
  // The stream is pretty-printed JSON objects back to back; split on the line that closes one and opens the next.
  for (const chunk of stdout.split(/\n(?=\{)/)) {
    try {
      objects.push(JSON.parse(chunk) as Record<string, unknown>);
    } catch {
      // not an object we understand
    }
  }
  const osv = new Map<string, { summary?: string; affected?: { package?: { name?: string } }[] }>();
  for (const o of objects) if (o.osv) osv.set((o.osv as { id: string }).id, o.osv as { summary?: string; affected?: { package?: { name?: string } }[] });
  const out: Advisory[] = [];
  for (const o of objects) {
    const f = o.finding as { osv?: string; fixed_version?: string } | undefined;
    if (!f?.osv) continue;
    const meta = osv.get(f.osv);
    out.push({ id: f.osv, package: clean(meta?.affected?.[0]?.package?.name ?? 'unknown', 80), severity: 'unknown', title: clean(meta?.summary), fixedIn: f.fixed_version });
  }
  return dedupe(out);
}

const dedupe = (list: Advisory[]): Advisory[] => [...new Map(list.map((a) => [`${a.id}|${a.package}`, a])).values()];

/** How to scan a repo for known vulnerable dependencies, or why it cannot be scanned. */
export function scanSpec(d: Pick<Detection, 'ecosystem' | 'commands'>, dir: { hasPnpmLock: boolean; hasYarnLock: boolean }): ScanSpec | { unsupported: string } {
  switch (d.ecosystem) {
    case 'node':
      if (dir.hasYarnLock) return { unsupported: 'yarn audit is not supported yet' };
      return dir.hasPnpmLock ? { commands: [tracked('pnpm audit --json')], okExit: [0, 1], parse: parsePnpmAudit, valid: validPnpmAudit } : { commands: [tracked('npm audit --json')], okExit: [0, 1], parse: parseNpmAudit, valid: validNpmAudit };
    case 'python':
      return { commands: ['python -m pip install -q pip-audit', tracked('pip-audit -f json --progress-spinner off 2>/dev/null')], okExit: [0, 1], parse: parsePipAudit, valid: validPipAudit };
    case 'go':
      return { commands: ['go install golang.org/x/vuln/cmd/govulncheck@latest', tracked('"$(go env GOPATH)/bin/govulncheck" -json ./...')], okExit: [0], parse: parseGovulncheck, valid: validGovulncheck };
    default:
      return { unsupported: `no vulnerability scanner is wired up for ${d.ecosystem} repos yet` };
  }
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** What a scan of one target needs to know about the checkout. */
export interface TargetFacts {
  path: string;
  ecosystem: string;
  /** From the repo's own configuration: replaces the scanner's commands (the last one prints the report). */
  commands?: string[];
  /** The repo's main ecosystem: its install command has run, so an environment scan (pip-audit) sees what the repo installs. */
  own: boolean;
  hasPnpmLock: boolean;
  hasYarnLock: boolean;
  /** `requirements*.txt` files in the target's folder, for a scan of a Python target whose packages were not installed. */
  requirements: string[];
}

const PARSERS: Record<string, { parse: ScanSpec['parse']; valid: ScanSpec['valid']; okExit: number[] }> = {
  node: { parse: parseNpmAudit, valid: validNpmAudit, okExit: [0, 1] },
  pnpm: { parse: parsePnpmAudit, valid: validPnpmAudit, okExit: [0, 1] },
  python: { parse: parsePipAudit, valid: validPipAudit, okExit: [0, 1] },
  go: { parse: parseGovulncheck, valid: validGovulncheck, okExit: [0] },
};

/**
 * How to scan one target, run from the repo root (every command first moves into the target's folder), or why it cannot be.
 * The repo's own ecosystem at its root is scanned exactly as `scanSpec` does. Any other target is scanned from its own manifest
 * and lock file, because that ecosystem's packages were not installed in this container.
 */
export function targetSpec(t: TargetFacts): ScanSpec | { unsupported: string } {
  const cd = t.path === '.' ? '' : `cd ${shellQuote(t.path)} && `;
  const wrap = (cmds: string[]): string[] => cmds.map((c, i) => (i === cmds.length - 1 ? tracked(`${cd}${c}`) : `${cd}${c}`));
  const pnpm = t.ecosystem === 'node' && t.hasPnpmLock;
  if (t.commands && t.commands.length > 0) {
    const p = PARSERS[pnpm ? 'pnpm' : t.ecosystem];
    if (!p) return { unsupported: `no report format is known for ${t.ecosystem} targets` };
    return { commands: wrap(t.commands), ...p };
  }
  switch (t.ecosystem) {
    case 'node':
      if (t.hasYarnLock) return { unsupported: 'yarn audit is not supported yet' };
      return pnpm ? { commands: wrap(['pnpm audit --json']), ...PARSERS.pnpm! } : { commands: wrap(['npm audit --json']), ...PARSERS.node! };
    case 'python': {
      if (t.own && t.path === '.') return { commands: ['python -m pip install -q pip-audit', wrap(['pip-audit -f json --progress-spinner off 2>/dev/null'])[0]!], ...PARSERS.python! };
      if (t.requirements.length === 0) return { unsupported: 'this Python target has no requirements file to scan (a pip-audit needs one when its packages are not installed)' };
      const files = t.requirements.map((r) => `-r ${shellQuote(r)}`).join(' ');
      return { commands: [`${cd}python -m pip install -q pip-audit`, ...wrap([`pip-audit ${files} -f json --progress-spinner off 2>/dev/null`])], ...PARSERS.python! };
    }
    case 'go':
      // The repo's own Go module has had its install command run; another module needs its dependencies fetched first.
      if (t.own && t.path === '.') return { commands: ['go install golang.org/x/vuln/cmd/govulncheck@latest', tracked('"$(go env GOPATH)/bin/govulncheck" -json ./...')], ...PARSERS.go! };
      return { commands: [`${cd}go mod download`, `${cd}go install golang.org/x/vuln/cmd/govulncheck@latest`, ...wrap(['"$(go env GOPATH)/bin/govulncheck" -json ./...'])], ...PARSERS.go! };
    default:
      return { unsupported: `no vulnerability scanner is wired up for ${t.ecosystem} repos yet` };
  }
}

export interface ScanDiff {
  fixed: Advisory[];
  introduced: Advisory[];
  remaining: Advisory[];
}

const key = (a: Advisory): string => `${a.target ?? ''}|${a.id}|${a.package}`;

export function diffScans(before: Advisory[], after: Advisory[]): ScanDiff {
  const b = new Map(before.map((a) => [key(a), a]));
  const a = new Map(after.map((x) => [key(x), x]));
  return {
    fixed: [...b.values()].filter((x) => !a.has(key(x))),
    introduced: [...a.values()].filter((x) => !b.has(key(x))),
    remaining: [...a.values()].filter((x) => b.has(key(x))),
  };
}

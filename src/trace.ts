import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { choiceTraceLines } from './agents/playbook-choice.js';
import type { EventLog, FactoryEvent } from './log/eventlog.js';

/**
 * A readable account of one ticket: when each step happened, what each agent did (the files it read, the commands it ran,
 * the edits it made), what each verification check took, and what it cost. It reads only what the factory already wrote:
 * the event log, each agent's stream transcript and each round's evidence file. Nothing here changes any of them.
 */

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export const fmtDuration = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  return `${m}m${String(Math.round(s - m * 60)).padStart(2, '0')}s`;
};

export interface AgentAction {
  tool: string;
  detail: string;
}

/** The actions an agent took, in order, from its stream transcript. Lines that are not JSON, or not tool calls, are ignored. */
export function actionsFromLine(line: string): AgentAction[] {
  const o = obj(parse(line));
  const content = obj(o.message).content;
  if (o.type !== 'assistant' || !Array.isArray(content)) return [];
  const out: AgentAction[] = [];
  for (const block of content) {
    const b = obj(block);
    if (b.type !== 'tool_use') continue;
    const input = obj(b.input);
    const tool = str(b.name) || 'tool';
    const detail = str(input.command) || str(input.file_path) || str(input.path) || str(input.pattern) || str(input.url) || str(input.description) || '';
    out.push({ tool, detail });
  }
  return out;
}

export function actionsFromStream(text: string): AgentAction[] {
  return text.split('\n').flatMap(actionsFromLine);
}

/** The agent's closing statement, when the transcript has reached its result line. */
export function resultFromLine(line: string): string | null {
  const o = obj(parse(line));
  return o.type === 'result' && typeof o.result === 'string' ? o.result : null;
}

export { oneLine };

interface AgentFolder {
  /** The first eight characters of the run id, which the folder name ends with. */
  short: string;
  role: string;
  actions: AgentAction[];
  finalText: string;
}

function readAgents(runDir: string): AgentFolder[] {
  const dir = join(runDir, 'agents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const file = join(dir, name, 'stream.jsonl');
      if (!existsSync(file)) return [];
      const text = readFileSync(file, 'utf8');
      const m = /^(.*)-([0-9a-f]{8})$/.exec(name);
      let finalText = '';
      for (const line of text.split('\n')) {
        const o = obj(parse(line));
        if (o.type === 'result' && typeof o.result === 'string') finalText = o.result;
      }
      return [{ short: m?.[2] ?? name, role: m?.[1]?.split('-')[0] ?? name, actions: actionsFromStream(text), finalText }];
    });
}

interface Check {
  id: string;
  passed: boolean;
  durationMs: number;
}

/** Every check a round's evidence file records, with its time, in the order the plane ran them. */
function readChecks(runDir: string): { round: string; checks: Check[]; reached: string; gate: string }[] {
  if (!existsSync(runDir)) return [];
  return readdirSync(runDir)
    .filter((d) => /^r\d+$/.test(d))
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .flatMap((round) => {
      const file = join(runDir, round, 'evidence.json');
      if (!existsSync(file)) return [];
      const e = obj(parse(readFileSync(file, 'utf8')));
      const levels = Array.isArray(e.levels) ? e.levels : [];
      const repro = obj(e.repro);
      const raw = [...levels.flatMap((l) => (Array.isArray(obj(l).checks) ? (obj(l).checks as unknown[]) : [])), ...(Array.isArray(repro.checks) ? (repro.checks as unknown[]) : [])];
      const checks = raw.map((c) => ({ id: str(obj(c).id), passed: obj(c).passed === true, durationMs: num(obj(c).durationMs) ?? 0 })).filter((c) => c.id);
      return [{ round, checks, reached: str(e.reached), gate: str(e.gate) }];
    });
}

/** The trace of one ticket as text. `verbose` lists every agent action; otherwise the first few and a count. */
export function renderTrace(stateDir: string, log: EventLog, ticket: string, opts: { verbose?: boolean } = {}): string[] {
  const events: FactoryEvent[] = log.all(ticket);
  if (events.length === 0) return [`No events for ${ticket}.`];
  const runDir = join(stateDir, 'runs', ticket);
  const agents = readAgents(runDir);
  const lines: string[] = [];
  const t0 = Date.parse(events[0]!.at);
  const last = Date.parse(events[events.length - 1]!.at);
  lines.push(`${ticket}: ${events.length} events over ${fmtDuration(last - t0)}`);

  lines.push('', 'Timeline (time since the start of the ticket, gap since the previous event)');
  let prev = t0;
  let spend = 0;
  for (const e of events) {
    const at = Date.parse(e.at);
    const p = obj(e.payload);
    let extra = '';
    if (e.type === 'receipt') {
      const r = obj(p.receipt ?? p);
      const cost = num(r.costUsd);
      if (cost !== undefined) spend += cost;
      extra = ` ${str(r.role)} ${str(r.model)} ${cost === undefined ? 'cost unknown' : `$${cost.toFixed(2)}`}, ${num(r.turns) ?? '?'} turns, ${fmtDuration(num(r.durationMs) ?? 0)}`;
    }
    lines.push(`  +${fmtDuration(at - t0).padStart(6)}  (+${fmtDuration(at - prev).padStart(6)})  ${e.type.padEnd(8)} ${e.key}${extra}`);
    prev = at;
  }
  lines.push(`  agent spend so far: $${spend.toFixed(2)}`);
  lines.push(...choiceTraceLines(events));

  // What the agents asked the engine to look up, and what was decided. Decisions, sizes and scrub counts only; never the data.
  const asked = events.filter((e) => e.type === 'datareq');
  if (asked.length > 0) {
    lines.push('', 'Outside data the agents asked for');
    for (const e of asked) {
      const p = obj(e.payload);
      const scrubbed = Object.entries(obj(p.scrubbed)).map(([k, v]) => `${k} ${String(v)}`).join(', ');
      lines.push(`  ${str(p.role)}${p.repo ? `/${str(p.repo)}` : ''}  ${oneLine(str(p.source), 40)} for ${oneLine(str(p.ref), 80)}: ${str(p.decision)}${p.code ? ` (${str(p.code)})` : ''}${num(p.chars) !== undefined ? `, ${num(p.chars)} characters shown` : ''}${scrubbed ? `, scrubbed: ${scrubbed}` : ''}`);
    }
  }

  for (const a of agents) {
    lines.push('', `Agent ${a.role} (${a.short}): ${a.actions.length} actions`);
    const shown = opts.verbose ? a.actions : a.actions.slice(0, 25);
    for (const [i, act] of shown.entries()) lines.push(`  ${String(i + 1).padStart(2)}. ${act.tool.padEnd(8)} ${oneLine(act.detail, 110)}`);
    if (shown.length < a.actions.length) lines.push(`  … ${a.actions.length - shown.length} more (use --verbose)`);
    if (a.finalText) lines.push(`  said: ${oneLine(a.finalText, 160)}`);
  }

  for (const r of readChecks(runDir)) {
    const total = r.checks.reduce((n, c) => n + c.durationMs, 0);
    lines.push('', `Verification ${r.round}: reached ${r.reached || 'none'}, gate ${r.gate || '?'}, ${fmtDuration(total)} in recorded checks`);
    for (const c of r.checks) lines.push(`  ${c.passed ? 'ok  ' : 'FAIL'} ${fmtDuration(c.durationMs).padStart(6)}  ${c.id}`);
  }
  return lines;
}

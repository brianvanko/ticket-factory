import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventLog } from '../src/log/eventlog.js';
import { actionsFromStream, fmtDuration, renderTrace } from '../src/trace.js';

const toolUse = (name: string, input: Record<string, unknown>) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });

describe('reading an agent transcript', () => {
  it('lists tool calls in order and ignores everything else', () => {
    const text = [
      JSON.stringify({ type: 'system', subtype: 'init' }),
      toolUse('Bash', { command: 'ls -la' }),
      'not json at all',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'thinking out loud' }] } }),
      toolUse('Read', { file_path: '/workspace/repos/x/a.py' }),
      toolUse('Grep', { pattern: 'active' }),
    ].join('\n');
    expect(actionsFromStream(text)).toEqual([
      { tool: 'Bash', detail: 'ls -la' },
      { tool: 'Read', detail: '/workspace/repos/x/a.py' },
      { tool: 'Grep', detail: 'active' },
    ]);
  });

  it('formats durations', () => {
    expect(fmtDuration(400)).toBe('400ms');
    expect(fmtDuration(4200)).toBe('4.2s');
    expect(fmtDuration(52_000)).toBe('52s');
    expect(fmtDuration(137_000)).toBe('2m17s');
  });
});

describe('factory trace', () => {
  it('shows the timeline with gaps and cost, each agent\'s actions, and each check with its time', () => {
    const state = mkdtempSync(join(tmpdir(), 'factory-trace-'));
    const log = new EventLog(join(state, 'events.db'));
    // The log stamps its own time, so the gaps here are near zero; the test checks the content, not the clock.
    const add = (key: string, type: string, payload: unknown) => log.append({ key, type, ticket: 'T-1', payload });
    add('intake:T-1', 'intake', {});
    add('receipt:aaaaaaaa-1', 'receipt', { receipt: { role: 'coder', model: 'm', costUsd: 0.12, turns: 3, durationMs: 38_000 } });
    add('verify:T-1:r0', 'verify', {});

    const dir = join(state, 'runs', 'T-1');
    mkdirSync(join(dir, 'agents', 'coder-repo-aaaaaaaa'), { recursive: true });
    writeFileSync(
      join(dir, 'agents', 'coder-repo-aaaaaaaa', 'stream.jsonl'),
      [toolUse('Bash', { command: 'pytest -q' }), JSON.stringify({ type: 'result', result: 'done: fixed it' })].join('\n'),
    );
    mkdirSync(join(dir, 'r0'), { recursive: true });
    writeFileSync(
      join(dir, 'r0', 'evidence.json'),
      JSON.stringify({ reached: 'L1', gate: 'flagged', levels: [{ level: 'L1', checks: [{ id: 'L1:repo:unit', passed: true, durationMs: 32_500 }] }], repro: { checks: [{ id: 'R2:base:repro-journey-fails', passed: false, durationMs: 9000 }] } }),
    );

    const out = renderTrace(state, log, 'T-1').join('\n');
    expect(out).toContain('T-1: 3 events');
    expect(out).toContain('coder m $0.12, 3 turns, 38s');
    expect(out).toContain('agent spend so far: $0.12');
    expect(out).toContain('Agent coder (aaaaaaaa): 1 actions');
    expect(out).toContain('Bash     pytest -q');
    expect(out).toContain('said: done: fixed it');
    expect(out).toContain('Verification r0: reached L1, gate flagged');
    expect(out).toContain('ok      33s  L1:repo:unit');
    expect(out).toContain('FAIL   9.0s  R2:base:repro-journey-fails');
  });

  it('says so for a ticket with no events', () => {
    const state = mkdtempSync(join(tmpdir(), 'factory-trace-'));
    expect(renderTrace(state, new EventLog(join(state, 'events.db')), 'NOPE-1')).toEqual(['No events for NOPE-1.']);
  });
});

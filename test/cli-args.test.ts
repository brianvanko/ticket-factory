import { describe, expect, it } from 'vitest';
import { checkFlags, parseArgs } from '../src/cli-args.js';

describe('parsing arguments', () => {
  it('reads --flag value and --flag=value alike', () => {
    expect(parseArgs(['run', 't.json', '--runner', 'fake:human-fix', '--budget=0.5']).flags).toEqual({ runner: 'fake:human-fix', budget: '0.5' });
    expect(parseArgs(['--workspace=/x', 'status']).flags.workspace).toBe('/x');
    expect(parseArgs(['--workspace', '/x', 'status']).positional).toEqual(['status']);
  });

  it('keeps a value that holds an equals sign', () => {
    expect(parseArgs(['verify', '--repo=api=abc..def']).multi.repo).toEqual(['api=abc..def']);
  });

  it('collects repeated flags', () => {
    expect(parseArgs(['verify', '--repo', 'a=1..2', '--repo', 'b=3..4']).multi.repo).toEqual(['a=1..2', 'b=3..4']);
  });

  it('a switch never swallows the next word', () => {
    const a = parseArgs(['add', '--no-check', '/path/to/repo']);
    expect(a.positional).toEqual(['add', '/path/to/repo']);
    expect(a.flags['no-check']).toBe(true);
    expect(parseArgs(['onboard', '--check', '/p']).positional).toEqual(['onboard', '/p']);
    expect(parseArgs(['config', 'show', '--where', 'budgets']).positional).toEqual(['config', 'show', 'budgets']);
  });

  it('-- ends the flags', () => {
    const a = parseArgs(['remember', 'repo', '--', '--not-a-flag', 'text']);
    expect(a.positional).toEqual(['remember', 'repo', '--not-a-flag', 'text']);
    expect(a.unknown).toEqual([]);
  });

  it('a value flag with no value is an error, and a switch with a value is an error', () => {
    expect(() => parseArgs(['run', 't.json', '--budget'])).toThrow(/--budget needs a value/);
    expect(() => parseArgs(['run', '--budget', '--no-cache'])).toThrow(/--budget needs a value/);
    expect(() => parseArgs(['add', '.', '--force=yes'])).toThrow(/--force does not take a value/);
  });
});

describe('checking flags against the command', () => {
  it('a typo fails loudly and never falls back to a default', () => {
    const a = parseArgs(['run', 't.json', '--runnr', 'fake:human-fix']);
    expect(() => checkFlags(a, 'run')).toThrow(/unknown flag --runnr for `run`.*--runner/);
  });

  it('common flags are accepted by any command', () => {
    expect(() => checkFlags(parseArgs(['status', '--workspace', '/w']), 'status')).not.toThrow();
    expect(() => checkFlags(parseArgs(['run', 't.json', '--runner', 'docker', '--budget', '2', '--no-cache']), 'run')).not.toThrow();
    expect(() => checkFlags(parseArgs(['--help']), undefined)).not.toThrow();
  });

  it('a flag that belongs to another command is refused', () => {
    expect(() => checkFlags(parseArgs(['status', '--osv']), 'status')).toThrow(/unknown flag --osv for `status`/);
    expect(() => checkFlags(parseArgs(['scan', 'repo', '--osv', '--json']), 'scan')).not.toThrow();
  });

  it('every flag the documented usage lines show is accepted by its command', () => {
    const ok: [string[], string][] = [
      [['verify', '--plan', 'p', '--repo', 'a=1..2', '--out', 'o', '--bump', '--advisory', 'GHSA-1', '--kind', 'bug'], 'verify'],
      [['onboard', '/r', '--name', 'n', '--check', '--write'], 'onboard'],
      [['add', '.', '--no-check', '--force'], 'add'],
      [['skills', 'lock', 'v', '--commit', 'c', '--date', 'd', '--license', 'MIT', '--repo', 'r'], 'skills'],
      [['doctor', '--stack', '--sandbox'], 'doctor'],
      [['serve', '--once', '--workspace', 'a', '--workspace', 'b'], 'serve'],
      [['halt', '--all'], 'halt'],
      [['memory', 'prune', '--apply', '--proposal-days', '30'], 'memory'],
      [['remember', 'r', 'text', '--expires', '90d', '--owner', 'me'], 'remember'],
      [['health', '--alert'], 'health'],
      [['design', 'add', 'T-1', '--width', '800', '--height', '600'], 'design'],
      [['init', '--name', 'x', '--no-check'], 'init'],
      [['setup', '--yes', '--non-interactive', '--figma'], 'setup'],
      [['config', 'show', '--where', '--json', '--global'], 'config'],
      [['backtest', '--cases', 'c.yaml', '--only', 'x'], 'backtest'],
      [['outcomes', '--offline', '--workspace', 'a'], 'outcomes'],
    ];
    for (const [argv, cmd] of ok) {
      const a = parseArgs(argv);
      a.positional.shift();
      expect(() => checkFlags(a, cmd), argv.join(' ')).not.toThrow();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { InfraState } from '../src/verify/infra-state.js';

describe('what a run has learned about its infrastructure', () => {
  it('starts with nothing seen and nothing down', () => {
    const s = new InfraState();
    expect(s.down).toBeUndefined();
    expect(s.seen).toEqual([]);
    expect(s.size).toBe(0);
  });

  it('notes each distinct reason once, in the order first seen', () => {
    const s = new InfraState();
    s.record('registry rate limit');
    s.record('browser crashed');
    s.record('registry rate limit');
    expect(s.seen).toEqual(['registry rate limit', 'browser crashed']);
    expect(s.size).toBe(2);
  });

  it('a local fault does not mark the run down; a Docker-wide one does, for the rest of the run', () => {
    const s = new InfraState();
    s.record('browser crashed');
    expect(s.down).toBeUndefined();
    s.record('credential helper hung', true);
    expect(s.down).toBe('credential helper hung');
    s.record('another local fault');
    expect(s.down).toBe('credential helper hung');
  });
});

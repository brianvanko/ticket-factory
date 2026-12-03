import { describe, expect, it } from 'vitest';
import { Semaphore } from '../src/util/semaphore.js';
import { staleProjects, type StackContainer } from '../src/verify/sweep.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Semaphore', () => {
  it('never runs more than its limit at once, and runs everything', async () => {
    const sem = new Semaphore(2);
    let active = 0;
    let peak = 0;
    const done: number[] = [];
    await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        sem.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await sleep(10);
          active--;
          done.push(n);
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('starts waiting tasks in the order they asked', async () => {
    const sem = new Semaphore(1);
    const order: string[] = [];
    await Promise.all(['a', 'b', 'c'].map((n) => sem.run(async () => void order.push(n))));
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('frees its slot when a task throws, so the next one still runs', async () => {
    const sem = new Semaphore(1);
    await expect(sem.run(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(sem.run(async () => 'ok')).resolves.toBe('ok');
  });

  it('refuses a limit below 1', () => {
    expect(() => new Semaphore(0)).toThrow();
  });
});

describe('stacks left running by a killed run', () => {
  const now = Date.parse('2026-11-29T12:00:00Z');
  const hours = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const c = (project: string, ageHours: number, id = project + ageHours): StackContainer => ({ id, project, created: hours(ageHours) });
  const SIX = 6 * 3_600_000;

  it('picks a project whose containers are all older than the limit', () => {
    expect(staleProjects([c('factory-stack-aaaa', 70), c('factory-stack-aaaa', 70, 'x')], now, SIX)).toEqual(['factory-stack-aaaa']);
  });

  it('keeps a project that has any recent container: it is in use', () => {
    expect(staleProjects([c('factory-stack-bbbb', 70), c('factory-stack-bbbb', 0.1, 'y')], now, SIX)).toEqual([]);
  });

  it('keeps a run that is a few minutes old', () => {
    expect(staleProjects([c('factory-stack-cccc', 0.05)], now, SIX)).toEqual([]);
  });

  it('never touches a project that is not a factory stack', () => {
    expect(staleProjects([c('my-own-app', 500), c('my-app', 500)], now, SIX)).toEqual([]);
  });

  it('does not remove what it cannot date', () => {
    expect(staleProjects([{ id: 'z', project: 'factory-stack-dddd', created: 'not a date' }], now, SIX)).toEqual([]);
  });

  it('with a limit of zero (gc) selects every factory stack', () => {
    expect(staleProjects([c('factory-stack-eeee', 0.01), c('factory-stack-ffff', 3), c('other', 9)], now, 0)).toEqual(['factory-stack-eeee', 'factory-stack-ffff']);
  });
});

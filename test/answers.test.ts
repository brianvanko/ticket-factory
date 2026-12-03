import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { recordNewAnswers, readAnswers } from '../src/intake/answers.js';
import { FileTracker, type Tracker } from '../src/intake/tracker.js';
import { EventLog } from '../src/log/eventlog.js';
import { answersFor } from '../src/log/revision.js';

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'answers-'));
  const tracker = new FileTracker(join(dir, 'tickets'), dir);
  return { tracker, log: new EventLog(':memory:') };
};

describe('recording the owner\'s answers from the tracker', () => {
  it('records an answer once, however many times it is looked for', async () => {
    const { tracker, log } = setup();
    tracker.addReply('T-1', 'use the second option', '2030-01-02T00:00:00.000Z');
    expect(await recordNewAnswers(log, tracker, 'T-1', '2030-01-01T00:00:00.000Z')).toEqual({ found: 1, recorded: 1 });
    expect(await recordNewAnswers(log, tracker, 'T-1', '2030-01-01T00:00:00.000Z')).toEqual({ found: 1, recorded: 0 });
    expect(answersFor(log, 'T-1').map((a) => a.text)).toEqual(['use the second option']);
  });

  it('records nothing when there is no answer, or only one from before the question', async () => {
    const { tracker, log } = setup();
    expect(await recordNewAnswers(log, tracker, 'T-1', '2030-01-01T00:00:00.000Z')).toEqual({ found: 0, recorded: 0 });
    tracker.addReply('T-1', 'old', '2029-12-31T00:00:00.000Z');
    expect(await recordNewAnswers(log, tracker, 'T-1', '2030-01-01T00:00:00.000Z')).toEqual({ found: 0, recorded: 0 });
    expect(answersFor(log, 'T-1')).toHaveLength(0);
  });

  it('records a later answer after an earlier one', async () => {
    const { tracker, log } = setup();
    tracker.addReply('T-1', 'first', '2030-01-02T00:00:00.000Z');
    await recordNewAnswers(log, tracker, 'T-1', '2030-01-01T00:00:00.000Z');
    tracker.addReply('T-1', 'second', '2030-01-03T00:00:00.000Z');
    expect((await recordNewAnswers(log, tracker, 'T-1', '2030-01-01T00:00:00.000Z')).recorded).toBe(1);
    expect(answersFor(log, 'T-1')).toHaveLength(2);
  });

  it('treats a tracker that cannot be read as having no answers', async () => {
    const broken = { answersWithIds: async () => { throw new Error('jira is down'); } } as unknown as Tracker;
    expect(await readAnswers(broken, 'T-1', '2030-01-01T00:00:00.000Z')).toEqual([]);
  });

  it('falls back to plain answers for a tracker without ids, and still records once', async () => {
    const log = new EventLog(':memory:');
    const plain = { answers: async () => ['go ahead'] } as unknown as Tracker;
    expect((await recordNewAnswers(log, plain, 'T-1', 'x')).recorded).toBe(1);
    expect((await recordNewAnswers(log, plain, 'T-1', 'x')).recorded).toBe(0);
  });
});

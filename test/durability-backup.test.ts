import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBackup, restoreBackup } from '../src/memory/backup.js';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'backup-dur-'));

function stateWithCampaign(): string {
  const state = tmp();
  mkdirSync(join(state, 'campaigns'), { recursive: true });
  mkdirSync(join(state, 'tracker'), { recursive: true });
  mkdirSync(join(state, 'memory'), { recursive: true });
  writeFileSync(join(state, 'memory', 'outcomes.jsonl'), '{"ticket":"T-1"}\n');
  writeFileSync(join(state, 'campaigns', 'MIG-1.json'), '{"campaign":{"id":"MIG-1"},"status":"running"}');
  writeFileSync(join(state, 'tracker', 'T-1.comments.json'), '{"markers":["a"]}');
  writeFileSync(join(state, 'alerts.json'), '{"sent":{"k":1}}');
  return state;
}

describe('backup and restore', () => {
  it('saves and restores campaign state, the file tracker comment markers and the alert log', async () => {
    const state = stateWithCampaign();
    const out = tmp();
    const { file, manifest } = await createBackup(state, out);
    expect(manifest.includes).toEqual(expect.arrayContaining(['campaigns', 'tracker', 'alerts']));
    const fresh = tmp();
    const result = restoreBackup(file, fresh);
    expect(result.restored).toEqual(expect.arrayContaining(['campaigns', 'tracker', 'alerts.json']));
    expect(readFileSync(join(fresh, 'campaigns', 'MIG-1.json'), 'utf8')).toContain('"running"');
    expect(readFileSync(join(fresh, 'tracker', 'T-1.comments.json'), 'utf8')).toContain('"a"');
    expect(readFileSync(join(fresh, 'alerts.json'), 'utf8')).toContain('"k"');
  });

  it('keeps only comment markers from the tracker folder, never a ticket file', async () => {
    const state = stateWithCampaign();
    writeFileSync(join(state, 'tracker', 'T-1.json'), '{"not":"a marker file"}');
    const { manifest } = await createBackup(state, tmp());
    expect(manifest.files.map((f) => f.path)).toContain('tracker/T-1.comments.json');
    expect(manifest.files.map((f) => f.path)).not.toContain('tracker/T-1.json');
  });

  it('still restores an archive that has none of them, and leaves the folders absent', async () => {
    const state = tmp();
    mkdirSync(join(state, 'memory'), { recursive: true });
    writeFileSync(join(state, 'memory', 'outcomes.jsonl'), '{"ticket":"T-1"}\n');
    const { file } = await createBackup(state, tmp());
    const fresh = tmp();
    const result = restoreBackup(file, fresh);
    expect(result.restored).toContain('memory');
    expect(existsSync(join(fresh, 'campaigns'))).toBe(false);
  });

  it('refuses to restore over existing campaigns without --force, and moves them aside with it', async () => {
    const state = stateWithCampaign();
    const { file } = await createBackup(state, tmp());
    const target = stateWithCampaign();
    writeFileSync(join(target, 'campaigns', 'MIG-1.json'), '{"campaign":{"id":"MIG-1"},"status":"aborted"}');
    expect(() => restoreBackup(file, target)).toThrow(/refuses to overwrite/);
    const result = restoreBackup(file, target, { force: true });
    expect(result.movedTo).toBeDefined();
    expect(readFileSync(join(target, 'campaigns', 'MIG-1.json'), 'utf8')).toContain('"running"');
    expect(readFileSync(join(result.movedTo!, 'campaigns', 'MIG-1.json'), 'utf8')).toContain('"aborted"');
  });
});

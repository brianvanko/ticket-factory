import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pushRunsOnFlaggedBranches, workflowsRunningOnFlaggedBranches } from '../src/prset/workflows.js';

describe('which workflows would run for a flagged candidate (factory/flagged/*)', () => {
  it('runs for a bare push, an unfiltered push and a wildcard branch filter', () => {
    expect(pushRunsOnFlaggedBranches('on: push\njobs: {}\n')).toBe(true);
    expect(pushRunsOnFlaggedBranches('on: [push, pull_request]\njobs: {}\n')).toBe(true);
    expect(pushRunsOnFlaggedBranches('on:\n  push:\njobs: {}\n')).toBe(true);
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    paths: ['src/**']\njobs: {}\n")).toBe(true);
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    branches: ['**']\njobs: {}\n")).toBe(true);
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    branches: ['factory/**']\njobs: {}\n")).toBe(true);
  });

  it('does not run when only main-like branches, tags or ignored namespaces are named', () => {
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    branches: [main]\njobs: {}\n")).toBe(false);
    // `*` does not cross a slash, so factory/* does not reach factory/flagged/X
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    branches: ['factory/*']\njobs: {}\n")).toBe(false);
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    tags: ['v*']\njobs: {}\n")).toBe(false);
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    branches-ignore: ['factory/flagged/**']\njobs: {}\n")).toBe(false);
    expect(pushRunsOnFlaggedBranches("on:\n  push:\n    branches-ignore: ['factory/**']\njobs: {}\n")).toBe(false);
    expect(pushRunsOnFlaggedBranches("on:\n  pull_request:\njobs: {}\n")).toBe(false);
    expect(pushRunsOnFlaggedBranches('not: yaml: [')).toBe(false);
  });

  it('lists the files of a checkout that would run', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-wf-'));
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\njobs: {}\n');
    writeFileSync(join(dir, '.github', 'workflows', 'deploy.yml'), "on:\n  push:\n    branches: [main]\njobs: {}\n");
    expect(workflowsRunningOnFlaggedBranches(dir)).toEqual(['ci.yml']);
    expect(workflowsRunningOnFlaggedBranches(join(dir, 'nowhere'))).toEqual([]);
  });
});

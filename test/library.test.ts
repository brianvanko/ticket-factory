import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { indexLibrary, judgeLibrary, librarySection, UiConfigSchema } from '../src/design/library.js';
import { validatePatch } from '../src/sandbox/patch-validate.js';
import { must } from '../src/util/exec.js';

const BUTTON = `import * as React from 'react';
export interface ButtonProps {
  variant?: 'default' | 'outline';
  size?: 'sm' | 'lg';
  asChild?: boolean;
}
export function Button(props: ButtonProps) { return <button className="px-4" />; }
`;
const CARD = `export function Card({ children }: { children: React.ReactNode }) { return <div>{children}</div>; }
export function CardHeader() { return <div />; }
`;

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'lib-'));
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  return dir;
}

const cfg = UiConfigSchema.parse({});
const base = { 'components/ui/button.tsx': BUTTON, 'components/ui/button.stories.tsx': 'export default {};', 'components/ui/card.tsx': CARD, 'app/page.tsx': 'export default function Page() { return null; }' };

describe('indexLibrary', () => {
  it('lists exported components with props, and whether each has a story and a test', () => {
    const dir = repo({ ...base, 'components/ui/card.test.tsx': 'test("x",()=>{})' });
    const idx = indexLibrary(dir, cfg);
    expect(idx.map((e) => e.name)).toEqual(['Button', 'Card', 'CardHeader']);
    const button = idx.find((e) => e.name === 'Button')!;
    expect(button).toMatchObject({ file: 'components/ui/button.tsx', props: ['variant', 'size', 'asChild'], hasStory: true, hasTest: false });
    expect(idx.find((e) => e.name === 'Card')).toMatchObject({ hasStory: false, hasTest: true });
  });

  it('ignores pages outside the component folders and story or test files themselves', () => {
    const idx = indexLibrary(repo(base), cfg);
    expect(idx.some((e) => e.file.includes('page.tsx') || e.file.includes('stories'))).toBe(false);
  });

  it('puts the list and the reuse rules in the brief', () => {
    const text = librarySection('web', repo(base), cfg);
    expect(text).toContain('- Button (components/ui/button.tsx) props: variant, size, asChild');
    expect(text).toContain('[no story]');
    expect(text).toContain('Create a new component only for something the library does not have');
  });
});

describe('judgeLibrary', () => {
  const before = indexLibrary(repo(base), cfg);
  const withNew = (extra: Record<string, string>) => indexLibrary(repo({ ...base, ...extra }), cfg);

  it('passes a new component that has a story and a test', () => {
    const after = withNew({ 'components/pricing-card.tsx': 'export function PricingCard() { return null; }', 'components/pricing-card.stories.tsx': 'x', 'components/pricing-card.test.tsx': 'x' });
    expect(judgeLibrary(before, after, cfg)).toEqual([]);
  });

  it('asks for the missing story and test', () => {
    const after = withNew({ 'components/pricing-card.tsx': 'export function PricingCard() { return null; }' });
    const errors = judgeLibrary(before, after, cfg);
    expect(errors.some((e) => /no Storybook story.*pricing-card\.stories\.tsx/.test(e))).toBe(true);
    expect(errors.some((e) => /no unit test.*pricing-card\.test\.tsx/.test(e))).toBe(true);
  });

  it('refuses a copy of an existing component under the same name', () => {
    const after = withNew({ 'components/forms/button.tsx': 'export function Button() { return null; }', 'components/forms/button.stories.tsx': 'x', 'components/forms/button.test.tsx': 'x' });
    const errors = judgeLibrary(before, after, cfg);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/repeats Button which already exists at components\/ui\/button\.tsx/);
  });

  it('can be switched off per rule', () => {
    const lax = UiConfigSchema.parse({ requireStories: false, requireTests: false });
    const after = withNew({ 'components/pricing-card.tsx': 'export function PricingCard() { return null; }' });
    expect(judgeLibrary(before, after, lax)).toEqual([]);
  });
});

describe('validatePatch with a component library', () => {
  const rules = { maxBytes: 100_000, maxFiles: 20, protectedPaths: [], allowedPaths: ['**'], ui: cfg };

  async function patchFor(files: Record<string, string>): Promise<{ source: string; sha: string; patch: string }> {
    const source = repo(base);
    await must('git', ['init', '-q', '-b', 'main'], { cwd: source });
    await must('git', ['add', '-A'], { cwd: source });
    await must('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base'], { cwd: source });
    const sha = (await must('git', ['rev-parse', 'HEAD'], { cwd: source })).trim();
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(dirname(join(source, f)), { recursive: true });
      writeFileSync(join(source, f), c);
    }
    await must('git', ['add', '-A'], { cwd: source });
    const patch = (await must('git', ['diff', '--cached', '--binary', '--no-color'], { cwd: source }));
    await must('git', ['reset', '-q', '--hard', sha], { cwd: source });
    await must('git', ['clean', '-fdq'], { cwd: source });
    return { source, sha, patch };
  }

  it('rejects a new component with no story or test, and says what to add', async () => {
    const { source, sha, patch } = await patchFor({ 'components/pricing-card.tsx': 'export function PricingCard() { return null; }' });
    const v = await validatePatch(source, sha, patch, rules);
    expect(v.ok).toBe(false);
    expect(v.errors.join('\n')).toMatch(/pricing-card\.stories\.tsx/);
  });

  it('accepts it with both, and skips the check for a repo without a library', async () => {
    const files = { 'components/pricing-card.tsx': 'export function PricingCard() { return null; }', 'components/pricing-card.stories.tsx': 'x', 'components/pricing-card.test.tsx': 'x' };
    const a = await patchFor(files);
    expect((await validatePatch(a.source, a.sha, a.patch, rules)).ok).toBe(true);
    const b = await patchFor({ 'components/pricing-card.tsx': 'export function PricingCard() { return null; }' });
    expect((await validatePatch(b.source, b.sha, b.patch, { ...rules, ui: undefined })).ok).toBe(true);
  });
});

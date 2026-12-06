import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { runChecks } from '../src/engine.js';
import { git } from '../src/git.js';
import { runInit, workflowFor } from '../src/init.js';
import { resolveSelection } from '../src/selection.js';
import { VERSION } from '../src/version.js';
import { repo, rules } from './helpers.js';

const test = (names: string[]) => `import { it, expect } from 'vitest';\n${names.map((n) => `it('${n}', () => { expect(1).toBe(1); });`).join('\n')}\n`;

describe('--base on a branch the base has moved past', () => {
  const diverged = () => {
    const r = repo({ 'a.test.ts': test(['adds']), 'src/a.ts': 'export const a = 1;\n' });
    git(r.root, ['switch', '-q', '-c', 'feature']);
    git(r.root, ['switch', '-q', 'main']);
    // Lands on main after the branch split.
    r.write({ 'b.test.ts': test(['subtracts']) }).commit('main moves on');
    git(r.root, ['switch', '-q', 'feature']);
    return r;
  };

  it('compares with where the branch split, so later work on the base does not read as removed', async () => {
    const r = diverged().write({ 'src/a.ts': 'export const a = 2;\n' }).commit('feature work');
    const { cs } = resolveSelection(r.root, { base: 'main', head: 'HEAD' });
    expect(cs.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(cs.baseLabel).toMatch(/^main \(branched at [0-9a-f]{8}\)$/);
    expect(rules((await runChecks(cs)).report)).toEqual([]);
  });

  it('still flags what the branch itself weakened', async () => {
    const r = diverged().write({ 'a.test.ts': test(['adds']).replace("it('adds'", "it.skip('adds'") }).commit('skip');
    const { cs } = resolveSelection(r.root, { base: 'main' });
    expect(rules((await runChecks(cs)).report)).toEqual(['tests/skipped-test']);
  });

  it('takes the rules from the base as given, not from an older branch point', async () => {
    const r = repo({ 'a.test.ts': test(['adds']), 'goalposts.config.json': JSON.stringify({ rules: { 'tests/skipped-test': 'off' } }) });
    git(r.root, ['switch', '-q', '-c', 'feature']);
    git(r.root, ['switch', '-q', 'main']);
    r.write({ 'goalposts.config.json': JSON.stringify({ rules: {} }) }).commit('main tightens the rules');
    git(r.root, ['switch', '-q', 'feature']);
    r.write({ 'a.test.ts': test(['adds']).replace("it('adds'", "it.skip('adds'") }).commit('skip on the old branch');
    const { cs } = resolveSelection(r.root, { base: 'main', head: 'HEAD' });
    expect(cs.files.map((f) => f.path)).toEqual(['a.test.ts']);
    expect(rules((await runChecks(cs)).report)).toEqual(['tests/skipped-test']);
  });

  it('keeps the base as given when it is an ancestor', () => {
    const r = repo({ 'a.ts': '1\n' });
    const first = git(r.root, ['rev-parse', 'HEAD']).trim();
    r.write({ 'a.ts': '2\n' }).commit();
    const { cs } = resolveSelection(r.root, { base: first });
    expect(cs.baseLabel).not.toContain('branched at');
  });
});

describe('the pull request workflow', () => {
  type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string>; ['working-directory']?: string };
  const doc = YAML.parse(workflowFor('9.9.9')) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: { goalposts: { steps: Step[]; if?: string } } };
  const steps = doc.jobs.goalposts.steps;
  const index = (pred: (s: Step) => boolean) => steps.findIndex(pred);

  it('runs from the base branch only, so a pull request cannot edit its own check', () => {
    expect(Object.keys(doc.on)).toEqual(['pull_request_target']);
    // edited: moving the pull request to another base branch runs the check again.
    expect((doc.on.pull_request_target as { types: string[] }).types).toEqual(['opened', 'synchronize', 'reopened', 'edited']);
    expect(doc.jobs.goalposts).not.toHaveProperty('if');
    expect(doc.permissions).toEqual({ contents: 'read', 'pull-requests': 'read', 'security-events': 'write' });
  });

  it('installs a pinned goalposts from npm before the pull request is on disk', () => {
    const install = index((s) => /npm install --global/.test(s.run ?? ''));
    const checkout = index((s) => s.uses?.startsWith('actions/checkout') ?? false);
    expect(install).toBeGreaterThanOrEqual(0);
    expect(install).toBeLessThan(checkout);
    expect(steps[install]!.run).toContain('goalposts@9.9.9');
    expect(steps[install]!.run).toContain('--ignore-scripts');
    expect(steps[install]!.run).toContain('--registry https://registry.npmjs.org/');
    expect(workflowFor('9.9.9')).not.toMatch(/npx|goalposts@latest/);
    expect(steps[checkout]!.with).toMatchObject({ ref: '${{ github.event.pull_request.head.sha }}', 'fetch-depth': 0, 'persist-credentials': false });
  });

  it('uses the token only outside the checkout, and sends findings to the pull request ref', () => {
    for (const s of steps.filter((s) => s.env?.GH_TOKEN)) expect(s['working-directory']).toBe('${{ runner.temp }}');
    const upload = steps.find((s) => /code-scanning\/sarifs/.test(s.run ?? ''))!;
    expect(upload.run).toContain('ref="refs/pull/$PR/head"');
    expect(upload.run).toContain('commit_sha="$HEAD_SHA"');
  });

  it('is what init writes, pinned to this version', () => {
    const r = repo({ 'a.ts': '1\n' });
    runInit(r.root, { githubAction: true });
    const text = readFileSync(path.join(r.root, '.github/workflows/goalposts.yml'), 'utf8');
    expect(text).toBe(workflowFor(VERSION));
  });

  it('is the workflow this repository runs on its own pull requests', () => {
    expect(readFileSync(path.join(import.meta.dirname, '..', '.github/workflows/goalposts.yml'), 'utf8')).toBe(workflowFor(VERSION));
  });
});

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';
import { runChecks } from '../src/engine.js';
import { git, mergeTree } from '../src/git.js';
import { runInit, workflowFor } from '../src/init.js';
import { resolveSelection } from '../src/selection.js';
import { VERSION } from '../src/version.js';
import { outsideTemp, PROJECT_IN_TEMP, repo, rules, tempDir } from './helpers.js';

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

  it('compares with what merging produces, so later work on the base does not read as removed', async () => {
    const r = diverged().write({ 'src/a.ts': 'export const a = 2;\n' }).commit('feature work');
    const { cs } = resolveSelection(r.root, { base: 'main', head: 'HEAD' });
    expect(cs.files.map((f) => f.path)).toEqual(['src/a.ts']);
    expect(cs.baseLabel).toMatch(/^main \([0-9a-f]{8}\)$/);
    expect(cs.headLabel).toMatch(/^HEAD \([0-9a-f]{8}\) merged into main$/);
    expect(rules((await runChecks(cs)).report)).toEqual([]);
  });

  it('falls back to where the branch split when the merge has conflicts', async () => {
    const r = diverged().write({ 'b.test.ts': test(['divides']), 'src/a.ts': 'export const a = 2;\n' }).commit('feature work');
    const { cs } = resolveSelection(r.root, { base: 'main', head: 'HEAD' });
    expect(cs.baseLabel).toMatch(/^main \(branched at [0-9a-f]{8}\)$/);
    expect(cs.files.map((f) => f.path).sort()).toEqual(['b.test.ts', 'src/a.ts']);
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

describe('--base and history that hides a removal', () => {
  const MATH_TEST = "import { it, expect } from 'vitest';\nimport { add } from './math';\nit('adds', () => { expect(add(1, 2)).toBe(3); });\n";

  /**
   * main: B0 - X - M, where M merges Y (a branch off B0 that added src/math.test.ts).
   * The pull request starts at X, merges Y with `-s ours` (keeping X's files, so the test is gone)
   * and adds a harmless commit. X and Y are both merge bases; comparing with X shows only the
   * harmless commit, yet merging the pull request into main deletes the test.
   */
  const oursMerge = () => {
    const r = repo({ 'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n' });
    git(r.root, ['switch', '-q', '-c', 'tests']);
    r.write({ 'src/math.test.ts': MATH_TEST }).commit('Y: test add');
    git(r.root, ['switch', '-q', 'main']);
    r.write({ 'README.md': 'math\n' }).commit('X');
    const x = git(r.root, ['rev-parse', 'HEAD']).trim();
    git(r.root, ['merge', '-q', '--no-ff', '--no-edit', 'tests']);
    git(r.root, ['switch', '-q', '-c', 'pr', x]);
    git(r.root, ['merge', '-q', '-s', 'ours', '--no-edit', 'tests']);
    r.write({ 'src/math.ts': 'export const add = (a: number, b: number): number => a + b;\n' }).commit('harmless');
    expect(git(r.root, ['merge-base', '--all', 'main', 'HEAD']).trim().split('\n')).toHaveLength(2);
    return r;
  };

  it('sees the test that merging deletes, for a commit range', async () => {
    const r = oursMerge();
    const { cs } = resolveSelection(r.root, { base: 'main', head: 'HEAD' });
    expect(cs.files.map((f) => `${f.status} ${f.path}`).sort()).toEqual(['deleted src/math.test.ts', 'modified src/math.ts']);
    expect(rules((await runChecks(cs)).report)).toEqual(['tests/deleted-test-file']);
  });

  it('sees it for the working tree too, as the pull request gate checks it', async () => {
    const r = oursMerge().write({ 'src/math.ts': 'export const add = (a: number, b: number): number => b + a;\n' });
    const { cs } = resolveSelection(r.root, { base: 'main' });
    expect(cs.headLabel).toBe('working tree merged into main');
    expect(rules((await runChecks(cs)).report)).toEqual(['tests/deleted-test-file']);
    // The working tree became a commit object only: no branch moved, nothing was staged.
    expect(git(r.root, ['status', '--porcelain']).trim()).toBe('M src/math.ts');
  });

  it("sees it when the pull request's .gitattributes would make the merge conflict", async () => {
    const r = repo({ 'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n' });
    git(r.root, ['switch', '-q', '-c', 'tests']);
    r.write({ 'src/math.test.ts': MATH_TEST }).commit('Y: test add');
    git(r.root, ['switch', '-q', 'main']);
    r.write({ 'README.md': 'one\ntwo\nthree\nfour\nfive\n' }).commit('X');
    const x = git(r.root, ['rev-parse', 'HEAD']).trim();
    git(r.root, ['merge', '-q', '--no-ff', '--no-edit', 'tests']);
    r.write({ 'README.md': 'ONE\ntwo\nthree\nfour\nfive\n' }).commit('main edits the first line');
    git(r.root, ['switch', '-q', '-c', 'pr', x]);
    git(r.root, ['merge', '-q', '-s', 'ours', '--no-edit', 'tests']);
    // Another line of the same file, which `merge=binary` turns into a conflict.
    r.write({ 'README.md': 'one\ntwo\nthree\nfour\nFIVE\n', '.gitattributes': 'README.md merge=binary\n' }).commit('harmless');
    const { cs } = resolveSelection(r.root, { base: 'main', head: 'HEAD' });
    expect(cs.baseLabel).not.toMatch(/branched at/);
    expect(rules((await runChecks(cs)).report)).toContain('tests/deleted-test-file');
  });

  it("never runs a user's merge driver named text in place of git's own", () => {
    const r = repo({ 'a.txt': '1\n' });
    git(r.root, ['switch', '-q', '-c', 'feature']);
    r.write({ 'a.txt': 'feature\n' }).commit();
    git(r.root, ['switch', '-q', 'main']);
    r.write({ 'a.txt': 'main\n' }).commit();
    git(r.root, ['switch', '-q', 'feature']);
    const marker = path.join(tempDir(), 'driver-ran');
    const global = path.join(tempDir(), 'gitconfig');
    // merge=text asks for a driver by name, and git looks among the user's drivers first.
    writeFileSync(global, `[merge "text"]\n\tdriver = touch '${marker.replace(/\\/g, '/')}'; true\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', global);
    try {
      // git's own merge ran and found the conflict; with a git too old to merge, the fallback would pass this test without one.
      expect(mergeTree(r.root, 'main', 'HEAD').kind).toBe('conflict');
      expect(resolveSelection(r.root, { base: 'main', head: 'HEAD' }).cs.baseLabel).toMatch(/branched at/);
      expect(existsSync(marker)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never runs a merge driver from the repository's config", () => {
    const r = repo({ '.gitattributes': '*.txt merge=evil\n', 'a.txt': '1\n' });
    git(r.root, ['switch', '-q', '-c', 'feature']);
    r.write({ 'a.txt': 'feature\n' }).commit();
    git(r.root, ['switch', '-q', 'main']);
    r.write({ 'a.txt': 'main\n' }).commit();
    git(r.root, ['switch', '-q', 'feature']);
    const marker = path.join(r.root, '.git', 'driver-ran');
    git(r.root, ['config', 'merge.evil.driver', `touch '${marker.replace(/\\/g, '/')}'; false`]);
    // git's own merge conflicts, so the branch point is used.
    expect(resolveSelection(r.root, { base: 'main', head: 'HEAD' }).cs.baseLabel).toMatch(/branched at/);
    expect(resolveSelection(r.root, { base: 'main' }).cs.baseLabel).toMatch(/branched at/);
    expect(existsSync(marker)).toBe(false);
    // The driver is real: plain git's merge-tree runs it.
    spawnSync('git', ['merge-tree', '--write-tree', 'main', 'HEAD'], { cwd: r.root });
    expect(existsSync(marker)).toBe(true);
  });

  // A stand-in git without `merge-tree --write-tree` (before 2.38). A shell script on PATH, so not on Windows.
  it.skipIf(process.platform === 'win32' || PROJECT_IN_TEMP)('refuses with an old git when there is more than one merge base', () => {
    const r = oursMerge();
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    // Outside the repository and the temp folders: goalposts runs no git from either.
    const bin = outsideTemp('old-git-');
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = merge-tree ] && { echo 'usage: git merge-tree <base-tree> <branch1> <branch2>' >&2; exit 129; }; done\nexec '${realGit}' "$@"\n`);
    chmodSync(path.join(bin, 'git'), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${saved}`;
    try {
      expect(() => resolveSelection(r.root, { base: 'main', head: 'HEAD' })).toThrow(/2 merge bases.*git 2\.38/);
      // One merge base: the old comparison with the branch point is safe.
      const { cs } = resolveSelection(r.root, { base: 'tests', head: 'main' });
      expect(cs.headLabel).not.toContain('merged into');
    } finally {
      process.env.PATH = saved;
    }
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

  const hasJq = spawnSync('jq', ['--version']).status === 0;
  it.skipIf(process.platform === 'win32' || !hasJq)('counts only approvals given since the base branch last changed', () => {
    const gate = steps.find((s) => /Pass only if nothing was weakened/.test((s as { name?: string }).name ?? ''))!;
    /** Runs the step with a fake gh that answers each endpoint with raw API pages, through the step's own --jq filter, printing null as gh does: as nothing. */
    const run = (fixture: { events: object[][] | null; reviews: object[] | object[][] }) => {
      const dir = tempDir();
      const bin = path.join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(path.join(dir, 'goalposts.json'), '{"verdict":"fail"}');
      // One file per page, as --paginate fetches them.
      const reviewPages = Array.isArray(fixture.reviews[0]) ? (fixture.reviews as object[][]) : [fixture.reviews as object[]];
      reviewPages.forEach((page, i) => writeFileSync(path.join(dir, `reviews-${i}`), JSON.stringify(page)));
      (fixture.events ?? []).forEach((page, i) => writeFileSync(path.join(dir, `events-${i}`), JSON.stringify(page)));
      writeFileSync(
        path.join(bin, 'gh'),
        [
          '#!/bin/bash',
          'set -o pipefail',
          // Every page only with --paginate, as gh: without it, the first.
          'jqf=; prev=; pag=; for a in "$@"; do [ "$prev" = --jq ] && jqf=$a; [ "$a" = --paginate ] && pag=1; prev=$a; done',
          'case "$2" in',
          `  */issues/*/events) ${fixture.events === null ? 'exit 1' : `for f in "${dir}"/events-*; do jq -r "$jqf" "$f" | sed 's/^null$//' || exit 1; [ -n "$pag" ] || break; done`};;`,
          `  */reviews) for f in "${dir}"/reviews-*; do jq -r "$jqf" "$f" || exit 1; [ -n "$pag" ] || break; done;;`,
          '  */permission) echo write;;',
          '  */pulls/*) echo "$HEAD_SHA $BASE_REF";;',
          // The timeline doesn't list base changes: a step that asked it would see none.
          '  *) echo "unexpected gh api $2" >&2; exit 1;;',
          'esac',
          '',
        ].join('\n'),
      );
      chmodSync(path.join(bin, 'gh'), 0o755);
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, REPO: 'o/r', PR: '7', HEAD_SHA: 'abc', BASE_REF: 'main', AUTHOR: 'contributor', GITHUB_STEP_SUMMARY: path.join(dir, 'summary') };
      return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', gate.run!], { cwd: dir, env, encoding: 'utf8' }).status;
    };
    const approval = (at: string) => ({ commit_id: 'abc', state: 'APPROVED', submitted_at: at, user: { login: 'maintainer', type: 'User' } });
    const event = (name: string, at: string) => ({ event: name, created_at: at });
    // Two base changes, on two pages, among other events: the later one counts.
    const events = [[event('labeled', '2026-12-11T09:00:00Z'), event('base_ref_changed', '2026-12-11T10:30:00Z')], [event('base_ref_changed', '2026-12-11T11:00:00Z'), event('labeled', '2026-12-11T13:00:00Z')]];
    expect(run({ events, reviews: [approval('2026-12-11T10:45:00Z')] })).toBe(1);
    expect(run({ events, reviews: [approval('2026-12-11T12:00:00Z')] })).toBe(0);
    expect(run({ events: [[event('labeled', '2026-12-11T09:00:00Z')]], reviews: [approval('2026-12-11T10:00:00Z')] })).toBe(0);
    // Reviews on two pages: an approval, then a later review by the same person asking for changes.
    const changes = { ...approval('2026-12-11T11:00:00Z'), state: 'CHANGES_REQUESTED' };
    expect(run({ events: [[event('labeled', '2026-12-11T09:00:00Z')]], reviews: [[approval('2026-12-11T10:00:00Z')], [changes]] })).toBe(1);
    // When the events can't be read, or don't read as times, no approval counts.
    expect(run({ events: null, reviews: [approval('2026-12-11T12:00:00Z')] })).toBe(1);
    expect(run({ events: [[event('base_ref_changed', 'yesterday')]], reviews: [approval('2026-12-11T12:00:00Z')] })).toBe(1);
    // Nor when one has no time (gh prints null as an empty line), or a day that doesn't exist.
    for (const at of [null, '', '2026-02-30T10:00:00Z']) {
      expect(run({ events: [[event('base_ref_changed', '2026-12-11T09:00:00Z'), { event: 'base_ref_changed', created_at: at }]], reviews: [approval('2026-12-11T12:00:00Z')] }), String(at)).toBe(1);
    }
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

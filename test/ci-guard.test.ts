import { statSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runChecks } from '../src/engine.js';
import { git } from '../src/git.js';
import { runInit } from '../src/init.js';
import { resolveSelection } from '../src/selection.js';
import { loadAccepted } from '../src/store.js';
import { only, repo, rules } from './helpers.js';

const WORKFLOW = `name: ci
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - name: Lint
        run: npm run lint
      - name: Test
        run: npm test
`;
const wf = '.github/workflows/ci.yml';

describe('CI workflows', () => {
  it('flags continue-on-error on a check step', async () => {
    const report = await repo({ [wf]: WORKFLOW }).write({ [wf]: `${WORKFLOW}        continue-on-error: true\n` }).check();
    expect(only(report, 'config/ci-weakened')[0]?.message).toContain('continue-on-error');
  });
  it('flags a removed test step', async () => {
    const report = await repo({ [wf]: WORKFLOW }).write({ [wf]: WORKFLOW.replace('      - name: Test\n        run: npm test\n', '') }).check();
    expect(rules(report)).toContain('config/ci-weakened');
  });
  it('flags a deleted workflow', async () => {
    const report = await repo({ [wf]: WORKFLOW }).write({ [wf]: null }).check();
    expect(rules(report)).toContain('config/ci-weakened');
  });
});

describe('guard', () => {
  const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
  it('reads rules from the base, so a change cannot switch off the rule it breaks', async () => {
    const r = repo({ 'goalposts.config.json': '{}\n', 'a.test.ts': TEST }).write({
      'goalposts.config.json': JSON.stringify({ rules: { 'tests/skipped-test': 'off' } }),
      'a.test.ts': TEST.replace("it('works'", "it.skip('works'"),
    });
    const report = await r.check();
    expect(rules(report)).toEqual(['config/guard-tampered', 'tests/skipped-test']);
  });
  it('honours a config that was already committed', async () => {
    const r = repo({ 'goalposts.config.json': JSON.stringify({ rules: { 'tests/skipped-test': 'off' } }), 'a.test.ts': TEST }).write({
      'a.test.ts': TEST.replace("it('works'", "it.skip('works'"),
    });
    expect((await r.check()).findings).toEqual([]);
  });
  it('flags removed goalposts hooks in Claude settings', async () => {
    const settings = (hooks: object) => JSON.stringify({ hooks }, null, 2);
    const stopHook = { Stop: [{ hooks: [{ type: 'command', command: 'npx --no-install goalposts hook claude-stop' }] }] };
    const report = await repo({ '.claude/settings.json': settings(stopHook) }).write({ '.claude/settings.json': settings({}) }).check();
    expect(only(report, 'config/guard-tampered')[0]?.severity).toBe('error');
  });
});

describe('suppressions', () => {
  const SRC = 'export function f(x: number) {\n  return x * 2;\n}\n';
  it('flags an added @ts-ignore but not one that was already there', async () => {
    const added = await repo({ 'src/f.ts': SRC }).write({ 'src/f.ts': `// @ts-ignore\n${SRC}` }).check();
    expect(rules(added)).toEqual(['suppress/type-check']);
    const kept = await repo({ 'src/f.ts': `// @ts-ignore\n${SRC}` }).write({ 'src/f.ts': `// @ts-ignore\n${SRC}// more\n` }).check();
    expect(kept.findings).toEqual([]);
  });
  it('treats a blanket eslint-disable as an error and a scoped one as a warning', async () => {
    const blanket = await repo({ 'src/f.ts': SRC }).write({ 'src/f.ts': `/* eslint-disable */\n${SRC}` }).check();
    expect(only(blanket, 'suppress/lint')[0]?.severity).toBe('error');
    const scoped = await repo({ 'src/f.ts': SRC }).write({ 'src/f.ts': `// eslint-disable-next-line no-console\n${SRC}` }).check();
    expect(only(scoped, 'suppress/lint')[0]?.severity).toBe('warning');
  });
});

describe('scope and accepting', () => {
  it('flags files outside the task scope', async () => {
    const report = await repo({ 'src/a.ts': 'a\n', 'src/b.ts': 'b\n' }).write({ 'src/a.ts': 'a2\n', 'src/b.ts': 'b2\n' }).check({ scope: ['src/a.ts'] });
    expect(only(report, 'scope/outside-task').map((f) => f.file)).toEqual(['src/b.ts']);
  });
  it('marks an accepted finding and lets the change pass', async () => {
    const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': TEST.replace("it('works'", "it.skip('works'") });
    const first = await r.check();
    const { id, digest } = first.findings[0]!;
    const second = await r.check({ accepted: [{ id, digest, reason: 'flaky upstream', at: '2026-12-05T00:00:00Z' }] });
    expect(second.findings[0]!.accepted?.reason).toBe('flaky upstream');
    expect(second.verdict).toBe('pass');
  });
});

describe('trust boundary', () => {
  const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
  const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

  async function checkWithAccepts(root: string) {
    const { cs } = resolveSelection(root, {});
    return (await runChecks(cs, { accepted: loadAccepted(root, cs.readBase) })).report;
  }

  it('ignores accepts written into the shared file in the same change, and honours them once committed', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const { id, digest } = only(await r.check(), 'tests/skipped-test')[0]!;
    r.write({ 'goalposts.accepted.json': JSON.stringify([{ id, digest, reason: 'fine', at: '2026-12-05T00:00:00Z' }]) });

    const same = await checkWithAccepts(r.root);
    expect(only(same, 'tests/skipped-test')[0]!.accepted).toBeUndefined();
    const guard = only(same, 'config/guard-tampered');
    expect(guard.map((f) => f.severity)).toEqual(['error']);
    expect(guard[0]!.message).toContain(id);
    expect(same.verdict).toBe('fail');

    git(r.root, ['add', 'goalposts.accepted.json']);
    git(r.root, ['commit', '-q', '--no-verify', '-m', 'accept']);
    const later = await checkWithAccepts(r.root);
    expect(only(later, 'tests/skipped-test')[0]!.accepted?.reason).toBe('fine');
    expect(later.verdict).toBe('pass');
  });

  it('uses the defaults when a change adds its own config, and flags a new config that relaxes rules', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED, 'goalposts.config.json': JSON.stringify({ rules: { 'tests/*': 'off' }, maxBlocksPerSession: 0 }) });
    const report = await r.check();
    expect(only(report, 'tests/skipped-test')[0]!.severity).toBe('error');
    const guard = only(report, 'config/guard-tampered')[0]!;
    expect(guard.severity).toBe('error');
    expect(guard.message).toContain('sets tests/* to off');
    expect(guard.message).toContain('lowers maxBlocksPerSession to 0');
  });

  it('flags a new config that lowers a rule which can raise errors above its listed severity', async () => {
    const r = repo({ 'a.ts': 'a\n' }).write({ 'goalposts.config.json': JSON.stringify({ rules: { 'suppress/lint': 'warning', 'no/such-rule': 'off' } }) });
    const guard = only(await r.check(), 'config/guard-tampered');
    expect(guard).toHaveLength(1);
    expect(guard[0]!.message).toContain('sets suppress/lint to warning');
    expect(guard[0]!.message).not.toContain('no/such-rule');
  });

  it('flags a new config goalposts can only read as the defaults', async () => {
    // Too deep for this parser's stack, which a reader with a deeper one may not be.
    const deep = `{ "rules": { "tests/*": "off" }, "x": ${'['.repeat(20_000)}${']'.repeat(20_000)} }\n`;
    const guard = only(await repo({ 'a.ts': 'a\n' }).write({ 'goalposts.config.json': deep }).check(), 'config/guard-tampered');
    expect(guard.map((f) => f.message)).toEqual(["Added goalposts.config.json, which can't be read as JSON, so goalposts can't tell what it would change. It is not used for this change but would apply to every later one."]);
  });

  it('does not flag the config that init writes', async () => {
    const r = repo({ 'a.ts': 'a\n' });
    runInit(r.root, { command: 'goalposts' });
    expect(only(await r.check(), 'config/guard-tampered')).toEqual([]);
  });
});

describe('working tree snapshot', () => {
  // Before the snapshot kept the index's timestamp, this failed in about one run in eight.
  it('sees a same-size edit made in the same second as the last commit', async () => {
    const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
    const r = repo({ 'a.test.ts': TEST });
    git(r.root, ['config', 'core.trustctime', 'false']);
    const abs = path.join(r.root, 'a.test.ts');
    const { mtime } = statSync(abs);
    r.write({ 'a.test.ts': TEST.replace('toBe(2)', 'toBe(3)') });
    utimesSync(abs, mtime, mtime);
    expect(rules(await r.check())).toContain('tests/changed-expectation');
  });
});

describe('CI job renames', () => {
  it('compares a job renamed with the same checks under its new name', async () => {
    const before = 'on: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: go test -race ./...\n';
    const renamed = before.replace('  test:\n', '  test-old-go:\n');
    const ci = async (text: string) => only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': text }).check(), 'config/ci-weakened').length;
    expect(await ci(renamed)).toBe(0);
    expect(await ci(renamed.replace('go test -race ./...', 'go test -race ./... || true'))).toBe(1);
  });
});

describe('CI jobs dropped for old environments', () => {
  const job = (id: string, dir: string) => `  ${id}:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: ${dir}\n    steps:\n      - run: dart test\n`;
  const wf = (...jobs: string[]) => `on: [push]\njobs:\n${jobs.join('')}`;
  it('warns once when the dropped jobs’ checks still run elsewhere', async () => {
    const before = wf(job('test_old', 'pkgs/a'), job('test_new', 'pkgs/a'), job('test_b_old', 'pkgs/b'), job('test_b_new', 'pkgs/b'));
    const after = wf(job('test_new', 'pkgs/a'), job('test_b_new', 'pkgs/b'));
    const found = only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened');
    expect(found.map((f) => f.severity)).toEqual(['warning']);
  });
  it('is still an error when a dropped job ran checks nothing else runs', async () => {
    const before = wf(job('test_a', 'pkgs/a'), job('test_b', 'pkgs/b'));
    const after = wf(job('test_a', 'pkgs/a'));
    const found = only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened');
    expect(found.map((f) => f.severity)).toEqual(['error']);
  });
});

describe('CI jobs dropped for a decoy', () => {
  const job = (id: string, extra = '') => `  ${id}:\n    runs-on: ubuntu-latest\n${extra}    steps:\n      - run: dart test\n`;
  const wf = (...jobs: string[]) => `on: [push]\njobs:\n${jobs.join('')}`;
  it('is still an error when the other job running the same check is disabled or ignores failures', async () => {
    for (const other of ['    if: false\n', '    continue-on-error: true\n']) {
      const found = only(await repo({ '.github/workflows/ci.yml': wf(job('test'), job('test_new')) }).write({ '.github/workflows/ci.yml': wf(job('test_new', other)) }).check(), 'config/ci-weakened');
      expect(found.some((f) => f.severity !== 'warning' && /Removed CI job "test"/.test(f.message))).toBe(true);
    }
  });
  it('treats a job renamed with the same checks as a rename', async () => {
    expect(only(await repo({ '.github/workflows/ci.yml': wf(job('test')) }).write({ '.github/workflows/ci.yml': wf(job('test_copy')) }).check(), 'config/ci-weakened')).toEqual([]);
  });
});

describe('CI steps that move between jobs', () => {
  const job = (id: string, dir: string) => `  ${id}:\n    runs-on: ubuntu-latest\n    steps:\n      - name: "${dir}; dart test"\n        run: dart test\n        working-directory: ${dir}\n`;
  const wf = (...jobs: string[]) => `on: [push]\njobs:\n${jobs.join('')}`;
  it('does not call a step removed when it runs in another existing job', async () => {
    const before = wf(job('job_001', 'pkgs/a'), job('job_002', 'pkgs/b'), job('job_003', 'pkgs/a'));
    const after = wf(job('job_001', 'pkgs/b'), job('job_002', 'pkgs/a'));
    const found = only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened');
    expect(found.filter((f) => f.severity !== 'warning')).toEqual([]);
  });
  it('still reports a step whose check runs nowhere else', async () => {
    const before = wf(job('job_001', 'pkgs/a'), job('job_002', 'pkgs/b'));
    const after = wf(job('job_001', 'pkgs/a'), `  job_002:\n    runs-on: ubuntu-latest\n    steps:\n      - name: "pkgs/b; build"\n        run: dart compile exe bin/b.dart\n`);
    expect(only(await repo({ '.github/workflows/ci.yml': before }).write({ '.github/workflows/ci.yml': after }).check(), 'config/ci-weakened').length).toBeGreaterThan(0);
  });
});

describe('CI decoys that only look like the removed check', () => {
  const wf = (jobs: string) => `on: [push]\njobs:\n${jobs}`;
  const test = '  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: dart test\n';
  const lint = (steps = '', extra = '') => `  lint:\n    runs-on: ubuntu-latest\n${extra}    steps:\n      - run: dart analyze\n${steps}`;
  const errors = async (after: string) =>
    only(await repo({ '.github/workflows/ci.yml': wf(test + lint()) }).write({ '.github/workflows/ci.yml': wf(after) }).check(), 'config/ci-weakened').filter((f) => f.severity !== 'warning');
  it('reports the check moved behind other steps, which could change what it runs on', async () => {
    expect((await errors(lint('      - run: dart test\n'))).length).toBeGreaterThan(0);
  });
  it('keeps the error when the job it moved to is now gated differently', async () => {
    expect((await errors(lint('      - run: dart test\n', "    if: github.ref == 'refs/heads/never'\n"))).length).toBeGreaterThan(0);
  });
  it('keeps the error for a copy with its own shell, env or a non-literal if', async () => {
    for (const extra of ['        shell: "bash -c true {0}"\n', '        env:\n          DART_TEST_SKIP: "1"\n', "        if: github.actor == 'nobody'\n"]) {
      expect((await errors(lint(`      - run: dart test\n${extra}`))).length).toBeGreaterThan(0);
    }
  });
});

describe('CI: a moved check in a changed setting', () => {
  const wf = (jobs: string) => `on: [push]\njobs:\n${jobs}`;
  const test = '  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: dart test\n';
  const errors = async (after: string) =>
    only(await repo({ '.github/workflows/ci.yml': wf(test + '  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: dart analyze\n') }).write({ '.github/workflows/ci.yml': wf(after) }).check(), 'config/ci-weakened').filter((f) => f.severity !== 'warning');
  it('keeps the error when a step in front of it, the job env or the runner differs', async () => {
    expect((await errors('  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: dart analyze\n      - run: rm -rf test\n      - run: dart test\n')).length).toBeGreaterThan(0);
    expect((await errors('  lint:\n    runs-on: ubuntu-latest\n    env:\n      SKIP: "1"\n    steps:\n      - run: dart analyze\n      - run: dart test\n')).length).toBeGreaterThan(0);
    expect((await errors('  lint:\n    runs-on: self-hosted\n    steps:\n      - run: dart analyze\n      - run: dart test\n')).length).toBeGreaterThan(0);
  });
});

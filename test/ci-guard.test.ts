import { describe, expect, it } from 'vitest';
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
    const id = first.findings[0]!.id;
    const second = await r.check({ accepted: [{ id, rule: 'tests/skipped-test', file: 'a.test.ts', reason: 'flaky upstream', at: '2026-12-05T00:00:00Z' }] });
    expect(second.findings[0]!.accepted?.reason).toBe('flaky upstream');
    expect(second.verdict).toBe('pass');
  });
});

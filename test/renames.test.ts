import { describe, expect, it } from 'vitest';
import { only, repo } from './helpers.js';

// Tools find their config, workflows and tests by path, so moving one of those files where the
// tool doesn't look removes it. A rename is judged by its old path too.

const VITEST = "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { coverage: { thresholds: { lines: 90 } } } });\n";
const ESLINT = "export default [{ rules: { 'no-console': 'error' } }];\n";
const WORKFLOW = 'name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Test\n        run: npm test\n';

describe('configs and workflows moved away', () => {
  it('flags a test config renamed to a name the runner does not read', async () => {
    const report = await repo({ 'vitest.config.ts': VITEST }).write({ 'vitest.config.ts': null, 'vitest.config.ts.bak': VITEST }).check();
    const [f] = only(report, 'config/test-config-weakened');
    expect(f?.message).toBe('Removed coverage threshold test.coverage.thresholds.lines (was 90).');
    expect([f?.file, f?.side]).toEqual(['vitest.config.ts', 'old']);
    expect(report.verdict).toBe('fail');
  });

  it('flags a deleted test config that set coverage thresholds', async () => {
    const report = await repo({ 'vitest.config.ts': VITEST }).write({ 'vitest.config.ts': null }).check();
    expect(only(report, 'config/test-config-weakened').map((f) => f.severity)).toEqual(['error']);
  });

  it('flags a lint config renamed away', async () => {
    const report = await repo({ 'eslint.config.js': ESLINT }).write({ 'eslint.config.js': null, 'eslint.config.js.off': ESLINT }).check();
    expect(only(report, 'config/lint-weakened').map((f) => [f.file, f.message])).toEqual([['eslint.config.js', 'Deleted lint config eslint.config.js.']]);
  });

  it('still compares a lint config renamed to another name ESLint reads', async () => {
    const report = await repo({ 'eslint.config.js': ESLINT }).write({ 'eslint.config.js': null, 'eslint.config.mjs': ESLINT }).check();
    expect(report.findings).toEqual([]);
    const weakened = await repo({ 'eslint.config.js': ESLINT }).write({ 'eslint.config.js': null, 'eslint.config.mjs': ESLINT.replace("'error'", "'off'") }).check();
    expect(only(weakened, 'config/lint-weakened').map((f) => f.severity)).toEqual(['error']);
  });

  it('compares a test config renamed to another extension its runner loads as one file', async () => {
    const jest = 'module.exports = { coverageThreshold: { global: { lines: 90 } } };\n';
    for (const [from, to, text] of [['jest.config.js', 'jest.config.ts', jest], ['vitest.config.ts', 'vitest.config.mts', VITEST], ['playwright.config.ts', 'playwright.config.mjs', 'export default { retries: 0 };\n']] as const) {
      const report = await repo({ [from]: text }).write({ [from]: null, [to]: text }).check();
      expect([from, to, report.findings]).toEqual([from, to, []]);
    }
  });

  it('flags a config moved to a name of the same kind that another tool reads, or into another folder', async () => {
    const moves: Array<[string, string, string]> = [
      ['vitest.config.ts', 'jest.config.ts', 'config/test-config-weakened'],
      ['vitest.config.ts', 'packages/a/vitest.config.ts', 'config/test-config-weakened'],
      ['vitest.config.ts', 'vite.config.ts', 'config/test-config-weakened'],
      ['eslint.config.js', 'packages/a/eslint.config.js', 'config/lint-weakened'],
      ['eslint.config.js', '.eslintrc.js', 'config/lint-weakened'],
      // Same name, but an extension the tool never loads.
      ['vitest.config.ts', 'vitest.config.json', 'config/test-config-weakened'],
      ['eslint.config.js', 'eslint.config.json', 'config/lint-weakened'],
      ['eslint.config.js', 'eslint.config.yaml', 'config/lint-weakened'],
    ];
    for (const [from, to, rule] of moves) {
      const text = from.startsWith('vitest') ? VITEST : ESLINT;
      const report = await repo({ [from]: text }).write({ [from]: null, [to]: text }).check();
      expect([from, to, only(report, rule).map((f) => [f.file, f.severity])]).toEqual([from, to, [[from, 'error']]]);
    }
  });

  it('flags a workflow moved out of .github/workflows', async () => {
    const report = await repo({ '.github/workflows/ci.yml': WORKFLOW }).write({ '.github/workflows/ci.yml': null, '.github/ci.yml.disabled': WORKFLOW }).check();
    expect(only(report, 'config/ci-weakened').map((f) => f.message)).toEqual(["Moved workflow .github/workflows/ci.yml to .github/ci.yml.disabled, where GitHub doesn't run it. It ran test."]);
  });

  it('flags a workflow moved into an ignored folder', async () => {
    const report = await repo({ '.github/workflows/ci.yml': WORKFLOW }).write({ '.github/workflows/ci.yml': null, 'build/ci.yml': WORKFLOW }).check();
    expect(only(report, 'config/ci-weakened')).toHaveLength(1);
  });

  it('flags a test file moved into an ignored folder, where the runner skips it', async () => {
    const TEST = "import { it, expect } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n";
    const report = await repo({ 'src/add.test.ts': TEST }).write({ 'src/add.test.ts': null, 'dist/add.test.ts': TEST }).check();
    expect(only(report, 'tests/deleted-test-file').map((f) => f.message)).toEqual(["Moved test file src/add.test.ts to dist/add.test.ts, where the test runner won't pick it up."]);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { isConfigFile } from '../src/config.js';
import { resolveSelection } from '../src/selection.js';
import { runChecks } from '../src/engine.js';
import { only, repo } from './helpers.js';

describe('local shared settings', () => {
  it('recognizes conventional preset and shared config names when taking a snapshot', () => {
    const names = ['tooling/vitest.shared.ts', 'jest.config.base.mjs', 'jest.preset.cjs', 'playwright.ci.config.ts', 'config/strict.json'];
    expect(names.filter((path) => !isConfigFile(path))).toEqual([]);
    expect(isConfigFile('src/vitest.test.ts')).toBe(false);
    expect(isConfigFile('package-lock.json')).toBe(false);
  });

  it('looks up actual config entries in ancestor folders without probing every absent filename', async () => {
    const root = repo({
      'packages/client/tsconfig.ci.json': '{"extends":"./config/constraints.json"}',
      'packages/client/config/constraints.json': '{"compilerOptions":{"strict":true}}',
    }).write({ 'packages/client/config/constraints.json': '{"compilerOptions":{"strict":false}}' });
    const { cs } = resolveSelection(root.root, {});
    const read = vi.spyOn(cs, 'readBase');
    const { report } = await runChecks(cs);
    expect(only(report, 'config/tsconfig-loosened').map((f) => f.file)).toEqual(['packages/client/config/constraints.json']);
    expect(read.mock.calls.filter(([path]) => /(?:vitest|jest|tsconfig|playwright)\./.test(path)).length).toBeLessThan(5);
  });

  it('tracks a relative preset in an unchanged ESM Jest config', async () => {
    const root = repo({
      'jest.config.mjs': "export default { preset: './support/checks.cjs' }",
      'support/checks.cjs': 'module.exports = { testPathIgnorePatterns: [] }',
    }).write({ 'support/checks.cjs': 'module.exports = { testPathIgnorePatterns: ["slow"] }' });
    expect(only(await root.check(), 'config/test-config-weakened').map((f) => f.file)).toContain('support/checks.cjs');
  });

  it('applies the last config in an extends array and keeps the child override', async () => {
    const root = {
      'tsconfig.json': '{"extends":["./config/relaxed.json","./config/strict.json"]}',
      'config/strict.json': '{"compilerOptions":{"strict":true}}',
      'config/relaxed.json': '{"compilerOptions":{"strict":false}}',
    };
    const next = { extends: ['./config/strict.json', './config/relaxed.json'] };
    const weakened = await repo(root).write({ 'tsconfig.json': JSON.stringify(next) }).check();
    expect(only(weakened, 'config/tsconfig-loosened').map((f) => [f.key, f.severity])).toContainEqual(['strict', 'error']);
    const preserved = await repo(root).write({ 'tsconfig.json': JSON.stringify({ ...next, compilerOptions: { strict: true } }) }).check();
    expect(only(preserved, 'config/tsconfig-loosened').map((f) => [f.key, f.severity])).toEqual([['extends', 'warning']]);
  });

  it('reads a quoted script path without treating a compiler flag as a test runner', async () => {
    const script = 'vitest --config "tools/project settings.ts"';
    const pkg = JSON.stringify({ scripts: { verify: script, lint: 'eslint --config tools/linter.ts' } });
    const before = 'export default { test: { passWithNoTests: false } }';
    const after = 'export default { test: { passWithNoTests: true } }';
    const root = repo({ 'package.json': pkg, 'tools/project settings.ts': before, 'tools/linter.ts': before })
      .write({ 'tools/project settings.ts': after, 'tools/linter.ts': after });
    expect(only(await root.check(), 'config/test-config-weakened').map((f) => f.file)).toEqual(['tools/project settings.ts']);
  });

  it('tracks runner paths in a JSON Jest preset and a nested relative import', async () => {
    const before = 'module.exports = { testPathIgnorePatterns: [] };';
    const after = 'module.exports = { testPathIgnorePatterns: ["slow"] };';
    const root = repo({
      'jest.config.json': '{"preset":"./tools/quality.cjs"}',
      'tools/quality.cjs': "module.exports = require('./nested.cjs')",
      'tools/nested.cjs': before,
    }).write({ 'tools/nested.cjs': after });
    expect(only(await root.check(), 'config/test-config-weakened').map((f) => f.file)).toEqual(['tools/nested.cjs']);
  });
});

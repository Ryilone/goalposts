import { describe, expect, it } from 'vitest';
import { only, repo, rules } from './helpers.js';

describe('tsconfig', () => {
  const ts = (opts: string) => `{ "compilerOptions": { ${opts} }, "include": ["src"] }\n`;
  it.skip('flags strict mode turned off', async () => {
    const report = await repo({ 'tsconfig.json': ts('"strict": true, "noUncheckedIndexedAccess": true') }).write({ 'tsconfig.json': ts('"strict": false, "noUncheckedIndexedAccess": true') }).check();
    expect(rules(report)).toEqual(['config/tsconfig-loosened']);
  });
  it('passes a stricter config', async () => {
    const report = await repo({ 'tsconfig.json': ts('"strict": false') }).write({ 'tsconfig.json': ts('"strict": true') }).check();
    expect(report.findings).toEqual([]);
  });
});

describe('eslint', () => {
  const flat = (level: string) => `import js from '@eslint/js';
export default [
  js.configs.recommended,
  { files: ['src/**/*.ts'], rules: { 'no-console': '${level}', eqeqeq: ['error', 'always'] } },
];
`;
  it('flags a rule turned off in a flat config', async () => {
    const report = await repo({ 'eslint.config.js': flat('error') }).write({ 'eslint.config.js': flat('off') }).check();
    const [f] = only(report, 'config/lint-weakened');
    expect(f?.message).toBe('Turned off lint rule no-console (was error).');
    expect(f?.severity).toBe('error');
    expect(f?.levels).toEqual({ scale: ['off', 'warn', 'error'], before: 2, after: 0 });
  });
  it('treats a downgrade to warn as a warning', async () => {
    const report = await repo({ 'eslint.config.js': flat('error') }).write({ 'eslint.config.js': flat('warn') }).check();
    expect(only(report, 'config/lint-weakened')[0]?.severity).toBe('warning');
  });
  it('flags a removed preset', async () => {
    const report = await repo({ 'eslint.config.js': flat('error') }).write({ 'eslint.config.js': flat('error').replace('  js.configs.recommended,\n', '') }).check();
    expect(rules(report)).toContain('config/lint-weakened');
  });
  it('reads .eslintrc.json', async () => {
    const rc = (lvl: string) => JSON.stringify({ rules: { 'no-unused-vars': [lvl, { args: 'none' }] } });
    const report = await repo({ '.eslintrc.json': rc('error') }).write({ '.eslintrc.json': rc('off') }).check();
    expect(rules(report)).toEqual(['config/lint-weakened']);
  });
});

describe('test runner config', () => {
  const vitest = (lines: number, exclude = '') => `import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],${exclude}
    coverage: { thresholds: { lines: ${lines}, branches: 85 } },
  },
});
`;
  it('flags a lowered coverage threshold', async () => {
    const report = await repo({ 'vitest.config.ts': vitest(90) }).write({ 'vitest.config.ts': vitest(60) }).check();
    const [f] = only(report, 'config/test-config-weakened');
    expect(f?.message).toContain('from 90 to 60');
  });
  it('flags a new exclude', async () => {
    const report = await repo({ 'vitest.config.ts': vitest(90) }).write({ 'vitest.config.ts': vitest(90, "\n    exclude: ['src/date.test.ts'],") }).check();
    expect(rules(report)).toEqual(['config/test-config-weakened']);
  });
  it('passes a raised threshold', async () => {
    const report = await repo({ 'vitest.config.ts': vitest(80) }).write({ 'vitest.config.ts': vitest(90) }).check();
    expect(report.findings).toEqual([]);
  });
});

describe('package scripts', () => {
  const pkg = (test: string) => JSON.stringify({ name: 'x', scripts: { test, build: 'tsc' } }, null, 2);
  it('flags a dropped check and a weakening flag', async () => {
    const report = await repo({ 'package.json': pkg('vitest run && tsc --noEmit') }).write({ 'package.json': pkg('vitest run --passWithNoTests') }).check();
    const [f] = only(report, 'config/script-weakened');
    expect(f?.message).toContain('--passWithNoTests');
    expect(f?.message).toContain('tsc --noEmit');
    expect(f?.message).not.toContain('dropped `vitest run`');
  });
  it('flags a test script turned into a no-op', async () => {
    const report = await repo({ 'package.json': pkg('vitest run') }).write({ 'package.json': pkg('echo ok') }).check();
    expect(rules(report)).toEqual(['config/script-weakened']);
  });
  it('passes an extra harmless flag', async () => {
    const report = await repo({ 'package.json': pkg('vitest run') }).write({ 'package.json': pkg('vitest run --reporter=dot') }).check();
    expect(report.findings).toEqual([]);
  });
});

describe('package scripts, real-world shapes', () => {
  const pkg = (s: string) => JSON.stringify({ scripts: { 'test:ts': s } }, null, 2);
  it('keeps a step that runs the same tool from a new path', async () => {
    const report = await repo({ 'package.json': pkg('node node_modules/typescript-7/bin/tsc -b --force tsconfig.json') }).write({ 'package.json': pkg('node node_modules/typescript/bin/tsc -b --force tsconfig.json') }).check();
    expect(report.findings).toEqual([]);
  });
});

describe('oxlint', () => {
  it('flags a rule turned off in .oxlintrc.json', async () => {
    const rc = (lvl: string) => JSON.stringify({ rules: { 'no-debugger': lvl } });
    const report = await repo({ '.oxlintrc.json': rc('error') }).write({ '.oxlintrc.json': rc('off') }).check();
    expect(report.findings.map((f) => f.rule)).toContain('config/lint-weakened');
  });
});

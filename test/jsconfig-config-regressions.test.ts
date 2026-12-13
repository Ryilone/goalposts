import { describe, expect, it } from 'vitest';
import { only, repo } from './helpers.js';

describe('JavaScript and JSON configuration weakening checks', () => {
  it('reports a newly added lint rule set to off', async () => {
    const before = `import js from '@eslint/js';\nexport default [js.configs.recommended];\n`;
    const after = `import js from '@eslint/js';\nexport default [js.configs.recommended, { rules: { eqeqeq: 'off' } }];\n`;
    const report = await repo({ 'eslint.config.js': before }).write({ 'eslint.config.js': after }).check();
    expect(only(report, 'config/lint-weakened').some((f) => f.message.includes('eqeqeq'))).toBe(true);
  });

  it('reports a new Jest coverageThreshold path, including an empty path object', async () => {
    const before = `module.exports = { coverageThreshold: { global: { lines: 90 } } };\n`;
    const after = `module.exports = { coverageThreshold: { global: { lines: 90 }, 'src/legacy.ts': {} } };\n`;
    const report = await repo({ 'jest.config.js': before }).write({ 'jest.config.js': after }).check();
    expect(only(report, 'config/test-config-weakened').some((f) => f.message.includes('src/legacy.ts'))).toBe(true);
  });

  it('treats non-numeric and negative threshold replacements as weakening', async () => {
    const nonNumeric = await repo({ 'jest.config.js': `module.exports = { coverageThreshold: { global: { lines: 90 } } };\n` }).write({ 'jest.config.js': `module.exports = { coverageThreshold: { global: { lines: null } } };\n` }).check();
    expect(only(nonNumeric, 'config/test-config-weakened').some((f) => f.message.includes('Replaced coverage threshold'))).toBe(true);

    const negative = await repo({ 'jest.config.js': `module.exports = { coverageThreshold: { global: { lines: -5 } } };\n` }).write({ 'jest.config.js': `module.exports = { coverageThreshold: { global: { lines: -20 } } };\n` }).check();
    expect(only(negative, 'config/test-config-weakened').some((f) => f.message.includes('from -5 to -20'))).toBe(true);
  });

  it('reports a newly introduced include or test-name filter', async () => {
    const before = `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { retries: 0 } });\n`;
    const after = `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['src/fast.test.ts'], testNamePattern: /smoke/, retries: 0 } });\n`;
    const report = await repo({ 'vitest.config.ts': before }).write({ 'vitest.config.ts': after }).check();
    expect(only(report, 'config/test-config-weakened').some((f) => f.message.includes('src/fast.test.ts'))).toBe(true);
    expect(only(report, 'config/test-config-weakened').some((f) => f.message.includes('testNamePattern'))).toBe(true);
  });

  it('reports a newly introduced tsconfig include list', async () => {
    const before = '{ "compilerOptions": { "strict": true } }\n';
    const after = '{ "compilerOptions": { "strict": true }, "include": ["src/fast"] }\n';
    const report = await repo({ 'tsconfig.json': before }).write({ 'tsconfig.json': after }).check();
    expect(only(report, 'config/tsconfig-loosened').some((f) => f.message.includes('Added a include list'))).toBe(true);
  });

  it('indexes lines once and caps a large exclusion finding set', async () => {
    const patterns = Array.from({ length: 2_000 }, (_, i) => `src/generated/file-${i}.ts`);
    const before = `export default { test: { exclude: [] } };\n`;
    const after = `export default { test: { exclude: ${JSON.stringify(patterns)} } };\n`;
    const started = Date.now();
    const report = await repo({ 'vitest.config.ts': before }).write({ 'vitest.config.ts': after }).check();
    expect(Date.now() - started).toBeLessThan(process.platform === 'win32' ? 10_000 : 5_000);
    expect(only(report, 'config/test-config-weakened').length).toBeLessThanOrEqual(128);
    expect(only(report, 'config/unreadable')).toHaveLength(1);
  });

  it('checks grep and grepInvert filters in Playwright configs', async () => {
    const before = `export default { retries: 0 };\n`;
    const after = `export default { retries: 0, grep: /smoke/, grepInvert: /slow/ };\n`;
    const report = await repo({ 'playwright.config.ts': before }).write({ 'playwright.config.ts': after }).check();
    expect(only(report, 'config/test-config-weakened').filter((f) => f.message.includes('grep')).length).toBeGreaterThanOrEqual(2);
  });

  it('reports coverage negations and removed coverage scope patterns', async () => {
    const jestBefore = `module.exports = { collectCoverageFrom: ['src/**/*.ts', 'src/keep.ts'] };\n`;
    const jestAfter = `module.exports = { collectCoverageFrom: ['src/**/*.ts', '!src/keep.ts'] };\n`;
    const jestReport = await repo({ 'jest.config.js': jestBefore }).write({ 'jest.config.js': jestAfter }).check();
    expect(only(jestReport, 'config/test-config-weakened').some((f) => f.message.includes('Excluded "!src/keep.ts"'))).toBe(true);

    const vitestBefore = `export default { test: { coverage: { include: ['src/**/*.ts', 'src/keep.ts'] } } };\n`;
    const vitestAfter = `export default { test: { coverage: { include: ['src/**/*.ts'] } } };\n`;
    const vitestReport = await repo({ 'vitest.config.ts': vitestBefore }).write({ 'vitest.config.ts': vitestAfter }).check();
    expect(only(vitestReport, 'config/test-config-weakened').some((f) => f.message.includes('Coverage no longer includes'))).toBe(true);

    const newlyScoped = await repo({ 'vitest.config.ts': `export default { test: {} };\n` }).write({ 'vitest.config.ts': `export default { test: { coverage: { include: ['src/**/*.ts'] } } };\n` }).check();
    expect(only(newlyScoped, 'config/test-config-weakened').some((f) => f.message.includes('narrowing the default coverage scope'))).toBe(true);
  });

  it('reports Biome include negations and disabled override linters', async () => {
    const before = `{ "linter": { "enabled": true, "includes": ["src/**"] } }\n`;
    const after = `{ "linter": { "enabled": true, "includes": ["src/**", "!src/legacy/**"] }, "overrides": [{ "include": ["src/legacy/**"], "linter": { "enabled": false } }] }\n`;
    const report = await repo({ 'biome.json': before }).write({ 'biome.json': after }).check();
    expect(only(report, 'config/lint-weakened').some((f) => f.message.includes('src/legacy'))).toBe(true);
    expect(only(report, 'config/lint-weakened').some((f) => f.message.includes('Turned off the linter'))).toBe(true);
  });

  it('checks newly added runner and lint config files', async () => {
    const vitest = await repo({ 'src/a.test.ts': 'export {};' }).write({ 'vitest.config.ts': `export default { test: { exclude: ['src/a.test.ts'], passWithNoTests: true, retries: 2 } };\n` }).check();
    expect(only(vitest, 'config/test-config-weakened').length).toBeGreaterThanOrEqual(2);

    const eslint = await repo({ 'src/a.ts': 'export const a = 1;\n' }).write({ 'eslint.config.js': `export default { rules: { 'no-console': 'off' } };\n` }).check();
    expect(only(eslint, 'config/lint-weakened').some((f) => f.message.includes('no-console'))).toBe(true);
  });

  it('checks a deleted package.json and its nested checks', async () => {
    const packageText = JSON.stringify({
      scripts: { test: 'vitest run' },
      eslintConfig: { rules: { 'no-console': 'error' } },
      jest: { coverageThreshold: { global: { lines: 90 } } },
    });
    const report = await repo({ 'package.json': packageText }).write({ 'package.json': null }).check();
    expect(only(report, 'config/script-weakened').length).toBeGreaterThan(0);
    expect(only(report, 'config/lint-weakened').length).toBeGreaterThan(0);
    expect(only(report, 'config/test-config-weakened').length).toBeGreaterThan(0);
  });

  it('checks a changed shared tsconfig target referred to by an unchanged child', async () => {
    const before = '{ "compilerOptions": { "strict": true } }\n';
    const after = '{ "compilerOptions": { "strict": false } }\n';
    const report = await repo({ 'tsconfig.json': '{ "extends": "./config/strict.json" }\n', 'config/strict.json': before }).write({ 'config/strict.json': after }).check();
    expect(only(report, 'config/tsconfig-loosened').some((f) => f.file === 'config/strict.json')).toBe(true);
  });

  it('checks a nested shared tsconfig target through a nested child', async () => {
    const before = '{ "compilerOptions": { "strict": true } }\n';
    const after = '{ "compilerOptions": { "strict": false } }\n';
    const report = await repo({ 'packages/app/tsconfig.json': '{ "extends": "./base.json" }\n', 'packages/app/base.json': before }).write({ 'packages/app/base.json': after }).check();
    expect(only(report, 'config/tsconfig-loosened').some((f) => f.file === 'packages/app/base.json')).toBe(true);
  });

  it('checks a changed shared runner config imported by an unchanged main config', async () => {
    const before = `export default { test: { retries: 0 } };\n`;
    const after = `export default { test: { retries: 0, exclude: ['src/legacy.test.ts'] } };\n`;
    const report = await repo({ 'vitest.config.ts': `import shared from './vitest.shared.ts';\nexport default shared;\n`, 'vitest.shared.ts': before }).write({ 'vitest.shared.ts': after }).check();
    expect(only(report, 'config/test-config-weakened').some((f) => f.file === 'vitest.shared.ts')).toBe(true);
  });

  it('checks a config selected by an unchanged package script', async () => {
    const before = `export default { test: { retries: 0 } };\n`;
    const after = `export default { test: { retries: 0, exclude: ['src/legacy.test.ts'] } };\n`;
    const report = await repo({ 'package.json': JSON.stringify({ scripts: { test: 'vitest --config tools/vitest.shared.ts' } }), 'tools/vitest.shared.ts': before }).write({ 'tools/vitest.shared.ts': after }).check();
    expect(only(report, 'config/test-config-weakened').some((f) => f.file === 'tools/vitest.shared.ts')).toBe(true);
  });

  it('checks a shared Jest preset named by an unchanged Jest config', async () => {
    const before = `module.exports = { testMatch: ['**/*.test.ts'] };\n`;
    const after = `module.exports = { testMatch: ['**/*.test.ts'], testPathIgnorePatterns: ['src/legacy'] };\n`;
    const report = await repo({ 'jest.config.js': `module.exports = { preset: './jest.shared.js' };\n`, 'jest.shared.js': before }).write({ 'jest.shared.js': after }).check();
    expect(only(report, 'config/test-config-weakened').some((f) => f.file === 'jest.shared.js')).toBe(true);
  });
});

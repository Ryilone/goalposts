import { describe, expect, it } from 'vitest';
import { decodeShapePath, shapeFromJson, shapeFromScript } from '../src/rules/configShape.js';
import { only, repo } from './helpers.js';

describe('bounded JavaScript configuration shapes', () => {
  it('keeps dotted object keys separate from nested paths', async () => {
    const before = '{ "compilerOptions": { "strict": true } }\n';
    const after = '{ "compilerOptions": { "strict": false }, "compilerOptions.strict": true }\n';
    const shape = shapeFromJson(after);
    expect(shape.values.get('compilerOptions.strict')).toBe(false);
    expect([...shape.values.keys()].some((key) => decodeShapePath(key) === 'compilerOptions.strict' && key !== 'compilerOptions.strict')).toBe(true);
    const literalPercent = shapeFromJson('{ "literal%2Ekey": 1 }');
    expect([...literalPercent.values.keys()].map(decodeShapePath)).toContain('literal%2Ekey');
    const report = await repo({ 'tsconfig.json': before }).write({ 'tsconfig.json': after }).check();
    expect(only(report, 'config/tsconfig-loosened').map((f) => f.message)).toContain('Turned off TypeScript strict mode in tsconfig.json.');
  });

  it('reads computed string property names and only the exported config object', async () => {
    const before = `export default { rules: { 'no-console': 'error' } };\nconst decoy = { rules: { 'no-console': 'error' } };\n`;
    const after = `export default { rules: { ['no-console']: 'off' } };\nconst decoy = { rules: { 'no-console': 'error' } };\n`;
    const report = await repo({ 'eslint.config.js': before }).write({ 'eslint.config.js': after }).check();
    expect(only(report, 'config/lint-weakened').map((f) => f.message)).toContain('Turned off lint rule no-console (was error).');
  });

  it('resolves a variable-backed global ignore list', async () => {
    const before = 'export default [];\n';
    const after = `const generated = ['src/generated/**'];\nexport default [globalIgnores(generated)];\n`;
    const report = await repo({ 'eslint.config.js': before }).write({ 'eslint.config.js': after }).check();
    expect(only(report, 'config/lint-weakened').some((f) => f.message.includes('src/generated/**'))).toBe(true);
  });

  it('reports an unresolved exclusion value as a warning', async () => {
    const before = `export default { rules: { 'no-console': 'error' } };\n`;
    const after = `const ignored = loadIgnored();\nexport default { ignores: ignored, rules: { 'no-console': 'error' } };\n`;
    const report = await repo({ 'eslint.config.js': before }).write({ 'eslint.config.js': after }).check();
    const [finding] = only(report, 'config/lint-weakened').filter((f) => f.message.includes('Could not resolve'));
    expect(finding?.severity).toBe('warning');
  });

  it('applies literal spreads in order and fails closed for unknown spreads', async () => {
    const before = `const base = { rules: { 'no-console': 'error' } };\nexport default { ...base };\n`;
    const after = `const base = { rules: { 'no-console': 'off' } };\nexport default { ...base };\n`;
    const changed = await repo({ 'eslint.config.js': before }).write({ 'eslint.config.js': after }).check();
    expect(only(changed, 'config/lint-weakened').some((f) => f.message.includes('no-console'))).toBe(true);

    const unreadable = await repo({ 'eslint.config.js': `export default { rules: { 'no-console': 'error' } };\n` }).write({ 'eslint.config.js': `const external = getConfig();\nexport default { ...external };\n` }).check();
    expect(only(unreadable, 'config/unreadable')).toHaveLength(1);
  });

  it('bounds long keys and flat-config files contexts', () => {
    const many = `{${Array.from({ length: 24_000 }, (_, i) => `"key${i}":${i}`).join(',')}}`;
    const bounded = shapeFromJson(many);
    expect(bounded.ok).toBe(false);
    expect(bounded.values.size).toBeLessThanOrEqual(20_000);

    const longFiles = 'x'.repeat(500_000);
    const flat = shapeFromScript('eslint.config.js', `export default [{ files: [${JSON.stringify(longFiles)}], rules: { 'no-console': 'error' } }];\n`);
    expect(flat.ok).toBe(true);
    expect([...flat.values.keys()].every((key) => key.length <= 1_024)).toBe(true);
  });
});

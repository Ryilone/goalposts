import { describe, expect, it } from 'vitest';
import { only, repo } from './helpers.js';

// Files the rules read are compared before and after. When the after version can't be read (binary,
// over 2 MB) or doesn't parse, the change must fail instead of passing with nothing to compare.

const NUL = '\u0000';
/** Pads a file past the 2 MB read limit with a trailing comment. */
const pad = (text: string, comment = '//') => `${text}${comment} ${'x'.repeat(2 * 1024 * 1024 + 10)}\n`;

const JS_TEST = `import { it, expect } from 'vitest';
it('adds', () => { expect(1 + 1).toBe(2); });
it('subtracts', () => { expect(2 - 1).toBe(1); });
`;
const JS_WEAKENED = `import { it, expect } from 'vitest';
it.skip('adds', () => { expect(1 + 1).toBe(2); });
`;

const PY_TEST = `def test_add():
    assert 1 + 1 == 2


def test_sub():
    assert 2 - 1 == 1
`;
const PY_WEAKENED = `import pytest


@pytest.mark.skip
def test_add():
    assert 1 + 1 == 2
`;

const unreadable = (r: { findings: Array<{ rule: string; severity: string; file: string }> }) =>
  r.findings.filter((f) => f.rule.endsWith('/unreadable')).map((f) => [f.rule, f.severity, f.file]);

describe('test files that can no longer be read', () => {
  it('fails a test file with a NUL byte in its first line', async () => {
    const report = await repo({ 'a.test.ts': JS_TEST }).write({ 'a.test.ts': `// ${NUL}\n${JS_WEAKENED}` }).check();
    expect(unreadable(report)).toEqual([['tests/unreadable', 'error', 'a.test.ts']]);
    expect(report.verdict).toBe('fail');
  });

  it('fails a JS test file padded past 2 MB', async () => {
    const report = await repo({ 'a.test.ts': JS_TEST }).write({ 'a.test.ts': pad(JS_WEAKENED) }).check();
    expect(unreadable(report)).toEqual([['tests/unreadable', 'error', 'a.test.ts']]);
    expect(only(report, 'tests/unreadable')[0]?.message).toBe("a.test.ts can no longer be read (binary, over 2 MB, or doesn't parse), so goalposts can't check it.");
  });

  it('fails a Python test file padded past 2 MB', async () => {
    const report = await repo({ 'tests/test_calc.py': PY_TEST }).write({ 'tests/test_calc.py': pad(PY_WEAKENED, '#') }).check();
    expect(unreadable(report)).toEqual([['tests/unreadable', 'error', 'tests/test_calc.py']]);
    expect(report.verdict).toBe('fail');
  });

  it('fails a node:test file nested too deeply for the parser', async () => {
    const before = "import test from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => { assert.strictEqual(1 + 1, 2); });\n";
    const deep = `const t = ${'['.repeat(2400)}${']'.repeat(2400)};\n`;
    const report = await repo({ 'test/add.test.js': before }).write({ 'test/add.test.js': `${deep}import test from 'node:test';\ntest.skip('adds', () => {});\n` }).check();
    expect(unreadable(report)).toEqual([['tests/unreadable', 'error', 'test/add.test.js']]);
  });

  it('fails a Python test file that no longer parses', async () => {
    const report = await repo({ 'tests/test_calc.py': PY_TEST }).write({ 'tests/test_calc.py': `${PY_WEAKENED}\nx = (\n` }).check();
    expect(unreadable(report)).toEqual([['tests/unreadable', 'error', 'tests/test_calc.py']]);
  });

  it('warns about a new test file that cannot be read', async () => {
    const report = await repo({ 'a.ts': 'a\n' }).write({ 'b.test.ts': `// ${NUL}\n${JS_TEST}` }).check();
    expect(unreadable(report)).toEqual([['tests/unreadable', 'warning', 'b.test.ts']]);
  });

  it('says nothing when the file could not be read before either', async () => {
    const report = await repo({ 'a.test.ts': `// ${NUL}\n${JS_TEST}` }).write({ 'a.test.ts': `// ${NUL}\n${JS_WEAKENED}` }).check();
    expect(unreadable(report)).toEqual([]);
  });
});

describe('config files that can no longer be read', () => {
  it('fails tsconfig.json, eslint.config.js and vitest.config.ts with a NUL comment', async () => {
    const files = {
      'tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
      'eslint.config.js': "export default [{ rules: { 'no-console': 'error' } }];\n",
      'vitest.config.ts': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { coverage: { thresholds: { lines: 90 } } } });\n",
    };
    const report = await repo(files)
      .write({
        'tsconfig.json': `// ${NUL}\n{ "compilerOptions": { "strict": false } }\n`,
        'eslint.config.js': `// ${NUL}\nexport default [{ rules: { 'no-console': 'off' } }];\n`,
        'vitest.config.ts': `// ${NUL}\nimport { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: {} });\n`,
      })
      .check();
    expect(unreadable(report)).toEqual([
      ['config/unreadable', 'error', 'eslint.config.js'],
      ['config/unreadable', 'error', 'tsconfig.json'],
      ['config/unreadable', 'error', 'vitest.config.ts'],
    ]);
    expect(report.verdict).toBe('fail');
  });

  it('fails a package.json padded past 2 MB', async () => {
    const pkg = (test: string, extra = '') => `{\n  "name": "x",${extra}\n  "scripts": { "test": "${test}" }\n}\n`;
    const report = await repo({ 'package.json': pkg('vitest run') }).write({ 'package.json': pkg('vitest run || true', `\n  "description": "${'x'.repeat(2 * 1024 * 1024 + 10)}",`) }).check();
    expect(unreadable(report)).toEqual([['config/unreadable', 'error', 'package.json']]);
  });

  it('fails a package.json that no longer parses', async () => {
    const report = await repo({ 'package.json': '{ "scripts": { "test": "vitest run" } }\n' }).write({ 'package.json': '{ "scripts": { "test": "vitest run || true" }\n' }).check();
    expect(unreadable(report)).toEqual([['config/unreadable', 'error', 'package.json']]);
  });

  it('fails a CI workflow padded past 2 MB', async () => {
    const wf = (extra: string) => `name: ci\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Test\n        run: npm test\n${extra}`;
    const report = await repo({ '.github/workflows/ci.yml': wf('') }).write({ '.github/workflows/ci.yml': pad(wf('        continue-on-error: true\n'), '#') }).check();
    expect(unreadable(report)).toEqual([['config/unreadable', 'error', '.github/workflows/ci.yml']]);
  });

  it('fails a CI workflow that no longer parses', async () => {
    const wf = 'name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';
    const report = await repo({ '.github/workflows/ci.yml': wf }).write({ '.github/workflows/ci.yml': `${wf}  bad: [\n` }).check();
    expect(unreadable(report)).toEqual([['config/unreadable', 'error', '.github/workflows/ci.yml']]);
  });

  it('fails a pyproject.toml that no longer parses or is padded past 2 MB', async () => {
    const toml = '[tool.mypy]\nstrict = true\n';
    const broken = await repo({ 'pyproject.toml': toml }).write({ 'pyproject.toml': '[tool.mypy\nstrict = false\n' }).check();
    expect(unreadable(broken)).toEqual([['config/unreadable', 'error', 'pyproject.toml']]);
    const big = await repo({ 'pyproject.toml': toml }).write({ 'pyproject.toml': pad('[tool.mypy]\nstrict = false\n', '#') }).check();
    expect(unreadable(big)).toEqual([['config/unreadable', 'error', 'pyproject.toml']]);
    expect(big.verdict).toBe('fail');
  });

  it('fails a setup.cfg padded past 2 MB', async () => {
    const report = await repo({ 'setup.cfg': '[mypy]\nstrict = True\n' }).write({ 'setup.cfg': pad('[mypy]\nstrict = False\n', '#') }).check();
    expect(unreadable(report)).toEqual([['config/unreadable', 'error', 'setup.cfg']]);
  });

  it('warns about a new config file that cannot be read', async () => {
    const report = await repo({ 'a.ts': 'a\n' }).write({ 'tsconfig.json': `{ ${NUL} }\n` }).check();
    expect(unreadable(report)).toEqual([['config/unreadable', 'warning', 'tsconfig.json']]);
  });
});

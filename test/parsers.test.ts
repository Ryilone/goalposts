import { describe, expect, it } from 'vitest';
import { parsePython } from '../src/pySource.js';
import { only, repo, rules } from './helpers.js';

const BOM = '﻿';

// tsc, npm and ESLint accept a file that starts with a byte order mark, so the parsers here must too:
// otherwise the BOM makes the after version unparseable and the weakening behind it goes unseen.
describe('a leading byte order mark', () => {
  it('does not hide strict mode turned off in tsconfig.json', async () => {
    const ts = (strict: boolean) => `{ "compilerOptions": { "strict": ${strict} } }\n`;
    const report = await repo({ 'tsconfig.json': ts(true) }).write({ 'tsconfig.json': `${BOM}${ts(false)}` }).check();
    expect(rules(report)).toEqual(['config/tsconfig-loosened']);
  });

  it('does not hide || true in a package.json script', async () => {
    const pkg = (test: string) => JSON.stringify({ name: 'x', scripts: { test } }, null, 2);
    const report = await repo({ 'package.json': pkg('vitest run') }).write({ 'package.json': `${BOM}${pkg('vitest run || true')}` }).check();
    expect(only(report, 'config/script-weakened')[0]?.message).toContain('|| true');
  });

  it('does not hide a lint rule turned off in .eslintrc.json', async () => {
    const rc = (lvl: string) => JSON.stringify({ rules: { eqeqeq: lvl } });
    const report = await repo({ '.eslintrc.json': rc('error') }).write({ '.eslintrc.json': `${BOM}${rc('off')}` }).check();
    expect(rules(report)).toEqual(['config/lint-weakened']);
  });

  it('does not hide a goalposts hook removed from a Claude settings file, and flags the BOM itself', async () => {
    const settings = (hooks: object) => JSON.stringify({ hooks }, null, 2);
    const stop = { Stop: [{ hooks: [{ type: 'command', command: 'npx --no-install goalposts hook claude-stop' }] }] };
    const report = await repo({ '.claude/settings.json': settings(stop) }).write({ '.claude/settings.json': `${BOM}${settings({})}` }).check();
    expect(only(report, 'config/guard-tampered').map((f) => f.message)).toEqual([
      '.claude/settings.json is no longer plain JSON (it now has comments, trailing commas or a byte order mark), which Claude Code may not accept, so its hooks may not load.',
      'Removed the goalposts hook from .claude/settings.json.',
    ]);
  });

  it('flags a new byte order mark on a Python config, which tomllib and configparser reject', async () => {
    const ini = '[mypy]\nstrict = True\n';
    const report = await repo({ 'mypy.ini': ini }).write({ 'mypy.ini': `${BOM}${ini}` }).check();
    expect(only(report, 'config/unreadable').map((f) => [f.severity, f.message])).toEqual([
      ['error', "mypy.ini now starts with a byte order mark. Python's tomllib and configparser don't accept one, so pytest, mypy and coverage may fail on the file or ignore its settings."],
    ]);
  });

  it('reads a Python test file that starts with one', async () => {
    const before = 'import pytest\n\n\nclass TestAdd:\n    def test_add(self):\n        assert 1 + 1 == 2\n';
    const report = await repo({ 'tests/test_add.py': before }).write({ 'tests/test_add.py': `${BOM}${before.replace('class TestAdd:', '@pytest.mark.skip\nclass TestAdd:')}` }).check();
    expect(rules(report)).toEqual(['tests/skipped-test']);
  });
});

// Python ends a line at a lone \r as well as at \n. A reader that only splits on \n lets a comment
// swallow the code after the \r.
describe('a lone carriage return in Python', () => {
  const BASE = 'import pytest\n\n\ndef test_add():\n    x = 1\n    assert x + 1 == 2\n';

  it('does not hide a skip mark behind a comment', async () => {
    const report = await repo({ 'tests/test_add.py': BASE }).write({ 'tests/test_add.py': BASE.replace('\n\ndef test_add', '\n# x\r@pytest.mark.skip\ndef test_add') }).check();
    expect(only(report, 'tests/skipped-test').map((f) => [f.message, f.line])).toEqual([['Test "test_add" is now skipped.', 4]]);
  });

  it('does not hide pytest.skip() in the body behind a comment', async () => {
    const report = await repo({ 'tests/test_add.py': BASE }).write({ 'tests/test_add.py': BASE.replace('    x = 1\n', "    x = 1  # \r    pytest.skip('x')\n") }).check();
    expect(rules(report)).toEqual(['tests/skipped-test']);
  });

  it('reads a pytestmark list split by one', async () => {
    const report = await repo({ 'tests/test_add.py': BASE }).write({ 'tests/test_add.py': BASE.replace('\n\ndef test_add', '\npytestmark = [  # \rpytest.mark.skip]\n\ndef test_add') }).check();
    expect(rules(report)).toEqual(['tests/skipped-test']);
  });

  it('numbers lines the way git does', () => {
    const mod = parsePython('a = 1\rb = 2\r\nc = 3\n');
    expect(mod.body.map((s) => [s.code, s.line])).toEqual([
      ['a = 1', 1],
      ['b = 2', 1],
      ['c = 3', 2],
    ]);
  });

  it('ends INI lines at one too', async () => {
    const report = await repo({ 'setup.cfg': '[mypy]\nstrict = True\n' }).write({ 'setup.cfg': '[mypy]\nstrict = True\r[mypy-calc]\rignore_errors = True\n' }).check();
    expect(only(report, 'config/typecheck-loosened').map((f) => f.message)).toEqual(['mypy now ignores every type error in calc (override in setup.cfg).']);
  });
});

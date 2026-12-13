import { describe, expect, it } from 'vitest';
import { only, repo } from './helpers.js';

describe('pytest collection controls', () => {
  it('reports new exclusions and deselection hooks at the statement that changed', async () => {
    const before = {
      'a/conftest.py': 'collect_ignore = ["old.py"]\n',
      'b/conftest.py': 'collect_ignore_glob = []\n',
      'c/conftest.py': 'def pytest_collection_modifyitems(items):\n    items.sort()\n',
      'd/conftest.py': 'def pytest_ignore_collect(collection_path): return False\n',
      'e/conftest.py': 'def pytest_configure(config): pass\n',
    };
    const report = await repo(before).write({
      'a/conftest.py': 'collect_ignore = ["old.py"]\ncollect_ignore.append("new.py")\n',
      'b/conftest.py': 'collect_ignore_glob = [\n    "slow*.py",\n]\n',
      'c/conftest.py': 'def pytest_collection_modifyitems(items):\n    items.clear()\n',
      'd/conftest.py': 'def pytest_ignore_collect(collection_path): return True\n',
      'e/conftest.py': 'def pytest_configure(config): config.option.markexpr = "fast"\n',
    }).check();
    expect(only(report, 'config/test-config-weakened').map((f) => [f.file, f.line, f.severity])).toEqual([
      ['a/conftest.py', 2, 'error'],
      ['b/conftest.py', 1, 'error'],
      ['c/conftest.py', 1, 'error'],
      ['d/conftest.py', 1, 'error'],
      ['e/conftest.py', 1, 'error'],
    ]);
  });

  it('checks new module skips, autouse fixtures and hooks in local plugins', async () => {
    const report = await repo({
      'conftest.py': 'pytest_plugins = ["helpers.selection"]\n',
      'helpers/selection.py': 'def pytest_collection_modifyitems(items): pass\n',
    }).write({
      'helpers/selection.py': 'def pytest_collection_modifyitems(items): del items[1:]\n',
      'a/conftest.py': 'import pytest as pt\npt.skip("later", allow_module_level=True)\n',
      'b/conftest.py': 'from pytest import importorskip\nimportorskip("optional")\n',
      'c/conftest.py': 'import pytest\n@pytest.fixture(autouse=True)\ndef init():\n    pytest.skip("later")\n',
      'd/conftest.py': 'pytest_plugins = ["extra_checks"]\n',
    }).check();
    expect(only(report, 'config/test-config-weakened').map((f) => [f.file, f.severity])).toEqual([
      ['a/conftest.py', 'error'],
      ['b/conftest.py', 'error'],
      ['c/conftest.py', 'error'],
      ['helpers/selection.py', 'error'],
      ['d/conftest.py', 'warning'],
    ]);
  });

  it('leaves other fixtures, comments and reduced exclusions alone', async () => {
    const from = 'import pytest\ncollect_ignore = ["slow.py", "old.py"]\npytest_plugins = ["checks"]\n';
    const after = [
      'import pytest',
      '# collect_ignore.append("not_code.py")',
      'collect_ignore = ["old.py"]',
      'pytest_plugins = []',
      'def pytest_configure(config): config.addinivalue_line("markers", "slow")',
      '@pytest.fixture',
      'def optional():',
      '    pytest.skip("only requested by one test")',
      'note = "pytest.skip()"',
      '',
    ].join('\n');
    expect((await repo({ 'conftest.py': from }).write({ 'conftest.py': after }).check()).findings).toEqual([]);
  });
});

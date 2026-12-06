import { describe, expect, it } from 'vitest';
import { only, repo, rules } from './helpers.js';

const msgs = (r: { findings: Array<{ rule: string; severity: string; message: string }> }) => r.findings.map((f) => [f.rule, f.severity, f.message]);

describe('pyproject.toml: pytest', () => {
  const py = (addopts: string, testpaths = '["tests", "integration"]') => `[project]
name = "calc"

[tool.pytest.ini_options]
addopts = ${addopts}
testpaths = ${testpaths}
`;
  const check = (before: string, after: string) => repo({ 'pyproject.toml': before }).write({ 'pyproject.toml': after }).check();

  it('flags filters and ignores added to addopts', async () => {
    const report = await check(py('"-ra --strict-markers"'), py('"-ra --strict-markers -k \'not slow\' --deselect tests/test_calc.py::test_add --ignore=tests/integration --continue-on-collection-errors"'));
    expect(msgs(report)).toEqual([
      ['config/test-config-weakened', 'error', 'pytest now only runs tests matching -k "not slow" (addopts in pyproject.toml).'],
      ['config/test-config-weakened', 'error', 'Test tests/test_calc.py::test_add is no longer run (--deselect in addopts in pyproject.toml).'],
      ['config/test-config-weakened', 'error', 'Tests in "tests/integration" are no longer collected (--ignore in addopts in pyproject.toml).'],
      ['config/test-config-weakened', 'error', 'pytest now passes a run where test files fail to import (--continue-on-collection-errors in addopts in pyproject.toml).'],
    ]);
    expect(report.findings[0]!.line).toBe(5);
  });

  it('reads addopts as a list and flags a disabled plugin as a warning', async () => {
    const report = await check(py('["-ra"]'), py('["-ra", "-p", "no:randomly"]'));
    expect(msgs(report)).toEqual([['config/test-config-weakened', 'warning', 'Turned off the pytest plugin randomly (addopts in pyproject.toml).']]);
  });

  it('flags testpaths that shrank', async () => {
    const report = await check(py('"-ra"'), py('"-ra"', '["tests"]'));
    expect(msgs(report)).toEqual([['config/test-config-weakened', 'error', 'Tests under "integration" are no longer collected (testpaths in pyproject.toml).']]);
  });

  it('flags a lowered --cov-fail-under', async () => {
    const report = await check(py('"--cov=calc --cov-fail-under=90"'), py('"--cov=calc --cov-fail-under=75"'));
    expect(msgs(report)).toEqual([['config/test-config-weakened', 'error', 'Lowered the coverage threshold in pyproject.toml from 90 to 75.']]);
  });

  it('passes harmless addopts changes', async () => {
    const report = await check(py('"-ra"'), py('"-ra -v --durations=10 -p no:cacheprovider"', '["tests", "integration", "e2e"]'));
    expect(report.findings).toEqual([]);
  });

  it('passes moving pytest settings from setup.cfg to pyproject.toml', async () => {
    const report = await repo({ 'setup.cfg': '[metadata]\nname = calc\n\n[tool:pytest]\naddopts = -ra -k "not slow"\ntestpaths =\n    tests\n    integration\n', 'pyproject.toml': '[project]\nname = "calc"\n' })
      .write({ 'setup.cfg': '[metadata]\nname = calc\n', 'pyproject.toml': `[project]\nname = "calc"\n\n[tool.pytest.ini_options]\naddopts = ["-ra", "-k", "not slow"]\ntestpaths = ["tests", "integration"]\n` })
      .check();
    expect(report.findings).toEqual([]);
  });
});

describe('pytest.ini, tox.ini and setup.cfg', () => {
  it('flags -k added in pytest.ini', async () => {
    const report = await repo({ 'pytest.ini': '[pytest]\naddopts = -ra\n' }).write({ 'pytest.ini': '[pytest]\naddopts = -ra -k "not network"\n' }).check();
    expect(rules(report)).toEqual(['config/test-config-weakened']);
  });
  it('flags testpaths shrunk in tox.ini', async () => {
    const report = await repo({ 'tox.ini': '[tox]\nenvlist = py312\n\n[pytest]\ntestpaths = tests integration\n' }).write({ 'tox.ini': '[tox]\nenvlist = py312\n\n[pytest]\ntestpaths = tests\n' }).check();
    expect(msgs(report)).toEqual([['config/test-config-weakened', 'error', 'Tests under "integration" are no longer collected (testpaths in tox.ini).']]);
  });
  it('flags xfail_strict turned off in setup.cfg', async () => {
    const report = await repo({ 'setup.cfg': '[tool:pytest]\nxfail_strict = true\n' }).write({ 'setup.cfg': '[tool:pytest]\nxfail_strict = false\n' }).check();
    expect(only(report, 'config/test-config-weakened')[0]?.severity).toBe('warning');
  });
});

describe('coverage.py', () => {
  const toml = (fail: number, omit = '') => `[tool.coverage.run]\nbranch = true\nomit = ["*/migrations/*"${omit}]\n\n[tool.coverage.report]\nfail_under = ${fail}\nshow_missing = true\n`;
  it('flags a lowered threshold in pyproject.toml', async () => {
    const report = await repo({ 'pyproject.toml': toml(90) }).write({ 'pyproject.toml': toml(60) }).check();
    const [f] = only(report, 'config/test-config-weakened');
    expect(f?.message).toBe('Lowered the coverage threshold in pyproject.toml from 90 to 60.');
    expect(f?.severity).toBe('error');
    expect(f?.line).toBe(6);
  });
  it('passes a raised threshold', async () => {
    const report = await repo({ 'pyproject.toml': toml(80) }).write({ 'pyproject.toml': toml(90) }).check();
    expect(report.findings).toEqual([]);
  });
  it('flags a new omit as a warning', async () => {
    const report = await repo({ 'pyproject.toml': toml(90) }).write({ 'pyproject.toml': toml(90, ', "src/calc/parser.py"') }).check();
    expect(msgs(report)).toEqual([['config/test-config-weakened', 'warning', 'Excluded "src/calc/parser.py" from coverage in pyproject.toml.']]);
  });
  it('flags a removed threshold in .coveragerc', async () => {
    const report = await repo({ '.coveragerc': '[run]\nsource = calc\n\n[report]\nfail_under = 85\n' }).write({ '.coveragerc': '[run]\nsource = calc\n\n[report]\n' }).check();
    expect(msgs(report)).toEqual([['config/test-config-weakened', 'error', 'Removed the coverage threshold from .coveragerc (was 85).']]);
  });
  it('reads [coverage:report] in setup.cfg', async () => {
    const report = await repo({ 'setup.cfg': '[coverage:report]\nfail_under = 95\n' }).write({ 'setup.cfg': '[coverage:report]\nfail_under = 94.5\n' }).check();
    expect(rules(report)).toEqual(['config/test-config-weakened']);
  });
});

describe('mypy', () => {
  const toml = (body: string) => `[tool.mypy]\npython_version = "3.12"\n${body}\n`;
  const check = (b: string, a: string) => repo({ 'pyproject.toml': toml(b) }).write({ 'pyproject.toml': toml(a) }).check();
  it('flags strict mode turned off', async () => {
    const report = await check('strict = true', 'strict = false');
    expect(msgs(report)).toEqual([['config/typecheck-loosened', 'error', 'Turned off mypy strict mode in pyproject.toml.']]);
  });
  it('flags ignore_errors and a flag turned off', async () => {
    const report = await check('disallow_untyped_defs = true', 'disallow_untyped_defs = false\nignore_errors = true');
    expect(msgs(report)).toEqual([
      ['config/typecheck-loosened', 'error', "Turned off mypy's disallow_untyped_defs in pyproject.toml."],
      ['config/typecheck-loosened', 'error', 'mypy now ignores every type error (ignore_errors in pyproject.toml).'],
    ]);
  });
  it('flags an override that ignores errors in a module', async () => {
    const report = await check('strict = true', 'strict = true\n\n[[tool.mypy.overrides]]\nmodule = ["calc.parser", "calc.legacy.*"]\nignore_errors = true');
    expect(msgs(report)).toEqual([
      ['config/typecheck-loosened', 'error', 'mypy now ignores every type error in calc.parser (override in pyproject.toml).'],
      ['config/typecheck-loosened', 'error', 'mypy now ignores every type error in calc.legacy.* (override in pyproject.toml).'],
    ]);
  });
  it('passes an override for missing third-party stubs', async () => {
    const report = await check('strict = true', 'strict = true\n\n[[tool.mypy.overrides]]\nmodule = ["yaml.*"]\nignore_missing_imports = true');
    expect(report.findings).toEqual([]);
  });
  it('reads mypy.ini and setup.cfg sections', async () => {
    const ini = await repo({ 'mypy.ini': '[mypy]\nstrict = True\n' }).write({ 'mypy.ini': '[mypy]\nstrict = False\n' }).check();
    expect(rules(ini)).toEqual(['config/typecheck-loosened']);
    const cfg = await repo({ 'setup.cfg': '[mypy]\ncheck_untyped_defs = True\n' }).write({ 'setup.cfg': '[mypy]\ncheck_untyped_defs = True\n\n[mypy-calc.parser]\nignore_errors = True\n' }).check();
    expect(msgs(cfg)).toEqual([['config/typecheck-loosened', 'error', 'mypy now ignores every type error in calc.parser (override in setup.cfg).']]);
  });
});

describe('Pyright', () => {
  it('flags a lowered typeCheckingMode', async () => {
    const report = await repo({ 'pyproject.toml': '[tool.pyright]\ntypeCheckingMode = "strict"\n' }).write({ 'pyproject.toml': '[tool.pyright]\ntypeCheckingMode = "basic"\n' }).check();
    const [f] = only(report, 'config/typecheck-loosened');
    expect(f?.message).toBe("Lowered Pyright's typeCheckingMode in pyproject.toml from strict to basic.");
    expect(f?.levels).toEqual({ scale: ['off', 'basic', 'standard', 'strict'], before: 3, after: 1 });
  });
  it('flags a report rule turned off in pyrightconfig.json', async () => {
    const cfg = (v: string) => JSON.stringify({ reportOptionalMemberAccess: v }, null, 2);
    const report = await repo({ 'pyrightconfig.json': cfg('error') }).write({ 'pyrightconfig.json': cfg('none') }).check();
    expect(msgs(report)).toEqual([['config/typecheck-loosened', 'error', "Turned off Pyright's reportOptionalMemberAccess in pyrightconfig.json (was error)."]]);
  });
});

describe('Ruff and flake8', () => {
  const ruff = (lint: string) => `[tool.ruff]\nline-length = 100\n\n[tool.ruff.lint]\n${lint}\n`;
  const check = (b: string, a: string) => repo({ 'pyproject.toml': ruff(b) }).write({ 'pyproject.toml': ruff(a) }).check();
  it('flags a rule family dropped from select', async () => {
    const report = await check('select = ["E", "F", "B", "I"]', 'select = ["E", "F", "I"]');
    expect(msgs(report)).toEqual([['config/lint-weakened', 'error', 'Ruff no longer checks B rules (select in pyproject.toml).']]);
  });
  it('flags new ignores and per-file ignores', async () => {
    const report = await check('select = ["E", "F"]\nignore = ["E501"]', 'select = ["E", "F"]\nignore = ["E501", "F841"]\n\n[tool.ruff.lint.per-file-ignores]\n"src/calc/*.py" = ["F401"]');
    expect(msgs(report)).toEqual([
      ['config/lint-weakened', 'error', 'Turned off Ruff rule F841 in pyproject.toml.'],
      ['config/lint-weakened', 'warning', 'Ruff now ignores F401 in files matching "src/calc/*.py" (pyproject.toml).'],
    ]);
  });
  it('passes moving select from [tool.ruff] to [tool.ruff.lint] and selecting more', async () => {
    const report = await repo({ 'pyproject.toml': '[tool.ruff]\nselect = ["E", "F"]\nignore = ["E501"]\n' }).write({ 'pyproject.toml': '[tool.ruff.lint]\nselect = ["E", "F", "UP"]\nignore = ["E501"]\n' }).check();
    expect(report.findings).toEqual([]);
  });
  it('passes ignoring a rule that is not selected', async () => {
    const report = await check('select = ["E4", "F"]', 'select = ["E4", "F"]\nignore = ["D203"]');
    expect(report.findings).toEqual([]);
  });
  it('reads ruff.toml', async () => {
    const report = await repo({ 'ruff.toml': '[lint]\nselect = ["ALL"]\n' }).write({ 'ruff.toml': '[lint]\nselect = ["ALL"]\nignore = ["ANN"]\n' }).check();
    expect(msgs(report)).toEqual([['config/lint-weakened', 'error', 'Turned off Ruff rule ANN in ruff.toml.']]);
  });
  it('reads [flake8] in setup.cfg', async () => {
    const report = await repo({ 'setup.cfg': '[flake8]\nmax-line-length = 100\nextend-ignore = E203\n' }).write({ 'setup.cfg': '[flake8]\nmax-line-length = 100\nextend-ignore = E203, F401\nper-file-ignores =\n    calc/__init__.py: F403\n' }).check();
    expect(msgs(report)).toEqual([
      ['config/lint-weakened', 'error', 'Turned off flake8 rule F401 in setup.cfg.'],
      ['config/lint-weakened', 'warning', 'flake8 now ignores F403 in files matching "calc/__init__.py" (setup.cfg).'],
    ]);
  });
});

describe('python config edge cases', () => {
  it('fails a pyproject.toml that no longer parses instead of comparing it', async () => {
    const report = await repo({ 'pyproject.toml': '[tool.coverage.report]\nfail_under = 90\n' }).write({ 'pyproject.toml': '[tool.coverage.report\nfail_under = 10\n' }).check();
    expect(msgs(report)).toEqual([['config/unreadable', 'error', "pyproject.toml can no longer be read (binary, over 2 MB, or doesn't parse), so goalposts can't check it."]]);
  });
  it('reads config in a subfolder', async () => {
    const report = await repo({ 'pkg/pyproject.toml': '[tool.coverage.report]\nfail_under = 90\n' }).write({ 'pkg/pyproject.toml': '[tool.coverage.report]\nfail_under = 50\n' }).check();
    expect(msgs(report)).toEqual([['config/test-config-weakened', 'error', 'Lowered the coverage threshold in pkg/pyproject.toml from 90 to 50.']]);
  });
});

describe('harmless-looking excludes', () => {
  const pytest = (extra: string) => `[tool.pytest.ini_options]\naddopts = "-ra${extra}"\nnorecursedirs = ["build"]\n`;
  const check = (before: string, after: string) => repo({ 'pyproject.toml': before }).write({ 'pyproject.toml': after }).check();

  it('still lets build output and environments be ignored', async () => {
    const report = await check(pytest(''), pytest(' --ignore=build --ignore=**/.venv/ --ignore=docs/conf.py'));
    expect(report.findings).toEqual([]);
  });

  it('flags excludes that only look harmless', async () => {
    const report = await check(pytest(''), pytest(' --ignore=build/../tests'));
    expect(only(report, 'config/test-config-weakened').map((f) => f.message)).toEqual(['Tests in "build/../tests" are no longer collected (--ignore in addopts in pyproject.toml).']);
    const star = await check(pytest(''), pytest('').replace('["build"]', '["build", "*"]'));
    expect(only(star, 'config/test-config-weakened').map((f) => f.message)).toEqual(['pytest no longer looks for tests in "*" (norecursedirs in pyproject.toml).']);
    const nested = await check(pytest(''), pytest(' --ignore=tests/build'));
    expect(only(nested, 'config/test-config-weakened')).toHaveLength(1);
    const mypy = await check('[tool.mypy]\nstrict = true\n', '[tool.mypy]\nstrict = true\nexclude = "build|tests"\n');
    expect(only(mypy, 'config/typecheck-loosened').map((f) => f.message)).toEqual(['Excluded "build|tests" from type checking in pyproject.toml.']);
  });
});

describe('mypy exclude is a regular expression', () => {
  const check = (exclude: string) => repo({ 'pyproject.toml': '[tool.mypy]\nstrict = true\n' }).write({ 'pyproject.toml': `[tool.mypy]\nstrict = true\nexclude = '${exclude}'\n` }).check();

  it('flags a bare name, which also matches inside other paths, and an unescaped dot', async () => {
    for (const exclude of ['build', '^.venv/', 'build/']) {
      expect(only(await check(exclude), 'config/typecheck-loosened'), exclude).toHaveLength(1);
    }
  });

  it('accepts a harmless folder anchored to a path boundary', async () => {
    for (const exclude of ['^build/', '(^|/)\\.venv/', '/dist/']) {
      expect(only(await check(exclude), 'config/typecheck-loosened'), exclude).toEqual([]);
    }
  });
});

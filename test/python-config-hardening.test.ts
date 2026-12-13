import { describe, expect, it } from 'vitest';
import { only, repo, rules } from './helpers.js';

describe('Python configuration precedence and defaults', () => {
  it('lets an empty dedicated pytest file replace pyproject settings', async () => {
    const before = '[tool.pytest.ini_options]\naddopts = "-ra"\n';
    const after = '[pytest]\naddopts = "-ra -k \'not slow\'"\n';
    const report = await repo({ 'pyproject.toml': before, 'pytest.toml': '' }).write({ 'pytest.toml': after }).check();
    expect(only(report, 'config/test-config-weakened').map((f) => f.message)).toEqual([
      'pytest now only runs tests matching -k "not slow" (addopts in pytest.toml).',
    ]);
  });

  it('lets an empty dedicated mypy file replace pyproject settings', async () => {
    const report = await repo({ 'pyproject.toml': '[tool.mypy]\nstrict = true\n' })
      .write({ 'mypy.ini': '[mypy]\nstrict = false\n' })
      .check();
    expect(rules(report)).toEqual(['config/typecheck-loosened']);
    expect(only(report, 'config/typecheck-loosened')[0]?.message).toBe('Turned off mypy strict mode in mypy.ini.');
  });

  it('uses Flake8 setup.cfg before tox.ini and .flake8', async () => {
    const report = await repo({ '.flake8': '[flake8]\nselect = ALL\n' })
      .write({ 'setup.cfg': '[flake8]\nselect = E\n' })
      .check();
    expect(only(report, 'config/lint-weakened').some((f) => f.file === 'setup.cfg')).toBe(true);
  });

  it('prefers coverage-prefixed sections in .coveragerc', async () => {
    const report = await repo({ '.coveragerc': '[coverage:report]\nfail_under = 90\n' })
      .write({ '.coveragerc': '[coverage:report]\nfail_under = 50\n\n[report]\nfail_under = 99\n' })
      .check();
    expect(only(report, 'config/test-config-weakened').map((f) => f.message)).toEqual(['Lowered the coverage threshold in .coveragerc from 90 to 50.']);
  });

  it('compares a new nested Ruff file with the ancestor it replaces', async () => {
    const report = await repo({ 'ruff.toml': '[lint]\nselect = ["E", "F"]\n' })
      .write({ 'pkg/ruff.toml': '[lint]\nselect = ["E"]\n' })
      .check();
    expect(only(report, 'config/lint-weakened').map((f) => f.file)).toContain('pkg/ruff.toml');
  });

  it('compares Pyright report defaults and new file selections', async () => {
    const report = await repo({ 'pyrightconfig.json': JSON.stringify({ typeCheckingMode: 'strict' }) })
      .write({ 'pyrightconfig.json': JSON.stringify({ typeCheckingMode: 'strict', reportUnusedImport: 'none', include: ['src'] }) })
      .check();
    const messages = only(report, 'config/typecheck-loosened').map((f) => f.message).join('\n');
    expect(messages).toContain('reportUnusedImport');
    expect(messages).toContain('include');
  });

  it('reports newly narrowed Ruff, mypy and Flake8 file selections', async () => {
    const ruff = await repo({ 'pyproject.toml': '[tool.ruff]\n' }).write({ 'pyproject.toml': '[tool.ruff]\ninclude = ["src/*.py"]\n' }).check();
    expect(only(ruff, 'config/lint-weakened').length).toBeGreaterThan(0);

    const mypy = await repo({ 'mypy.ini': '[mypy]\n' }).write({ 'mypy.ini': '[mypy]\nfiles = src\n' }).check();
    expect(only(mypy, 'config/typecheck-loosened').length).toBeGreaterThan(0);

    const flake8 = await repo({ '.flake8': '[flake8]\n' }).write({ '.flake8': '[flake8]\nfilename = src/*.py\n' }).check();
    expect(only(flake8, 'config/lint-weakened').length).toBeGreaterThan(0);
  });

  it('uses shlex-style addopts and rejects execution-changing flags', async () => {
    const quoted = await repo({ 'pytest.ini': '[pytest]\naddopts = -ra\n' })
      .write({ 'pytest.ini': "[pytest]\naddopts = -ra -''k 'not slow'\n" })
      .check();
    expect(only(quoted, 'config/test-config-weakened').some((f) => f.message.includes('matching -k'))).toBe(true);

    const unsafe = await repo({ 'pytest.ini': '[pytest]\naddopts = -ra\n' })
      .write({ 'pytest.ini': '[pytest]\naddopts = -ra --collect-only\n' })
      .check();
    expect(only(unsafe, 'config/test-config-weakened').some((f) => f.message.includes('--collect-only'))).toBe(true);

    const plugin = await repo({ 'pytest.ini': '[pytest]\naddopts = -ra\n' })
      .write({ 'pytest.ini': '[pytest]\naddopts = -ra -p randomly\n' })
      .check();
    expect(only(plugin, 'config/test-config-weakened').some((f) => f.message.includes('Enabled the pytest plugin randomly'))).toBe(true);
  });

  it('keeps configparser comments in values and caps per-file findings', async () => {
    const comment = await repo({ 'mypy.ini': '[mypy]\nstrict = true\n' })
      .write({ 'mypy.ini': '[mypy]\nstrict = true\nexclude = src # keep this visible\n' })
      .check();
    expect(only(comment, 'config/typecheck-loosened').some((f) => f.message.includes('src # keep this visible'))).toBe(true);

    const many = Array.from({ length: 500 }, (_, i) => `x${i}`).join(' ');
    const report = await repo({ 'pytest.ini': '[pytest]\naddopts = -ra\nnorecursedirs = build\n' })
      .write({ 'pytest.ini': `[pytest]\naddopts = -ra\nnorecursedirs = ${many}\n` })
      .check();
    expect(report.findings.length).toBeLessThanOrEqual(256);
  });

  it('does not normalize option spellings that the tools ignore', async () => {
    const pytest = await repo({ 'pytest.ini': '[pytest]\naddopts = -ra\n' })
      .write({ 'pytest.ini': '[pytest]\nADDOPTS = -ra -k slow\n' })
      .check();
    expect(only(pytest, 'config/test-config-weakened').some((f) => f.message.includes('not the spelling pytest reads'))).toBe(true);

    const mypy = await repo({ 'mypy.ini': '[mypy]\ndisallow_untyped_defs = true\n' })
      .write({ 'mypy.ini': '[mypy]\ndisallow-untyped-defs = false\n' })
      .check();
    expect(only(mypy, 'config/typecheck-loosened').some((f) => f.message.includes('not the spelling mypy reads'))).toBe(true);
  });
});

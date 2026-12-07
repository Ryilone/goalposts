import { describe, expect, it } from 'vitest';
import { only, repo, type Repo } from './helpers.js';

// A check that stalls is a check that doesn't run: hooks have a timeout, and a hook that times out
// lets the agent through. Each case here took from seconds to minutes before its scan was made linear.

// The time includes the git calls of a whole check, which take seconds on a busy Windows runner.
// A scan that is quadratic in these inputs takes minutes, so either limit still catches one.
const LIMIT_MS = process.platform === 'win32' ? 10_000 : 3000;

async function timed(r: Repo) {
  const started = Date.now();
  const report = await r.check();
  return { report, ms: Date.now() - started };
}

describe('input built to make a scan slow', () => {
  it('reads a quote followed by many backslashes quickly (suppressions)', async () => {
    const line = `// a stray quote: "${'\\'.repeat(44)}\n`;
    const { report, ms } = await timed(repo({ 'src/a.ts': 'export const a = 1;\n' }).write({ 'src/a.ts': `export const a = 1;\n${line}const b = c as any;\n` }));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(only(report, 'suppress/type-check').map((f) => f.line)).toEqual([3]);
  });

  it('splits a package.json script with a long run of spaces quickly', async () => {
    const pkg = (test: string) => JSON.stringify({ name: 'x', scripts: { test } }, null, 2);
    const { report, ms } = await timed(repo({ 'package.json': pkg('vitest run && tsc --noEmit') }).write({ 'package.json': pkg(`vitest${' '.repeat(120_000)}run`) }));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(only(report, 'config/script-weakened')[0]?.message).toContain('dropped `tsc --noEmit`');
  });

  it('reads a setup.cfg value with a long run of spaces quickly', async () => {
    const before = '[flake8]\nselect = E,F\nper-file-ignores =\n    tests/*: E501\n';
    const after = `[flake8]\nselect = E${' '.repeat(120_000)}x\nnote${' '.repeat(120_000)}x\nper-file-ignores =\n    tests/*: E501\n    a${' '.repeat(120_000)}b\n`;
    const { report, ms } = await timed(repo({ 'setup.cfg': before }).write({ 'setup.cfg': after }));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(only(report, 'config/lint-weakened').map((f) => f.message)).toEqual(['flake8 no longer checks F rules (select in setup.cfg).']);
  });

  it('trims a path made of many slashes quickly', async () => {
    const toml = (addopts: string) => `[tool.pytest.ini_options]\naddopts = "${addopts}"\n`;
    const { report, ms } = await timed(repo({ 'pyproject.toml': toml('-ra') }).write({ 'pyproject.toml': toml(`-ra --ignore=${'/'.repeat(80_000)}x`) }));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(only(report, 'config/test-config-weakened')).toHaveLength(1);
  });

  it('reads a lint config key holding a newline quickly', async () => {
    const rc = (extra: Record<string, string>) => JSON.stringify({ rules: { eqeqeq: 'error' }, ...extra });
    const { report, ms } = await timed(repo({ '.eslintrc.json': rc({}) }).write({ '.eslintrc.json': rc({ [`${'rules.'.repeat(50_000)}\n`]: 'off' }) }));
    expect(ms).toBeLessThan(LIMIT_MS);
    expect(report.verdict).not.toBe('fail');
  });
});

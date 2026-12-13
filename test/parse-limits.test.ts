import { describe, expect, it } from 'vitest';
import { runChecks } from '../src/engine.js';
import { git } from '../src/git.js';
import { resolveSelection } from '../src/selection.js';
import { testRules } from '../src/rules/tests.js';
import type { RuleGroup } from '../src/rules/types.js';
import { repo, rules } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

describe('files made to break the checks', () => {
  it('reads a coverlet threshold list of any length', async () => {
    const r = repo({ 'a.cs': 'class A {}\n', 'x.csproj': '<Project><PropertyGroup><Threshold>80</Threshold></PropertyGroup></Project>\n' });
    // Spread into Math.min, 200,000 values are too many arguments.
    r.write({ 'x.csproj': `<Project><PropertyGroup><Threshold>${Array(200_000).fill('0').join(',')}</Threshold></PropertyGroup></Project>\n` });
    const report = await r.check();
    expect(rules(report)).not.toContain('integrity/check-failed');
    // Read to the end: the lowered threshold is found.
    expect(report.findings.find((f) => f.rule === 'config/test-config-weakened')?.message).toMatch(/^Lowered the coverage <Threshold> from 80 to 0,0,/);
  });

  it('reports a hooks file nested past the parser as no longer JSON', async () => {
    const r = repo({ '.claude/settings.json': '{}\n' });
    r.write({ '.claude/settings.json': `{ "x": ${'['.repeat(100_000)}${']'.repeat(100_000)} }\n` });
    const report = await r.check();
    expect(report.findings.filter((f) => f.rule === 'config/guard-tampered').map((f) => f.message)).toContain(".claude/settings.json is no longer valid JSON, so Claude Code may not load its hooks and goalposts can't check them.");
  });

  it('reports a config nested past the parser as unreadable', async () => {
    const r = repo({ 'tools/tsconfig.json': '{ "compilerOptions": { "strict": true } }\n' });
    r.write({ 'tools/tsconfig.json': `{ "compilerOptions": { "strict": true }, "x": ${'['.repeat(20_000)}${']'.repeat(20_000)} }\n` });
    expect(rules(await r.check())).toEqual(['config/unreadable']);
  });

  it('reads composer.json and an Xcode test plan nested past the parser as unreadable, keeping the other config findings', async () => {
    const deep = `${'['.repeat(100_000)}${']'.repeat(100_000)}`;
    const composer = '{ "scripts": { "test": "phpunit" } }\n';
    const plan = '{ "testTargets": [{ "target": { "name": "AppTests" } }] }\n';
    const tsconfig = '{ "compilerOptions": { "strict": true } }\n';
    const r = repo({ 'composer.json': composer, 'App.xctestplan': plan, 'tsconfig.json': tsconfig });
    r.write({ 'composer.json': `{ "scripts": { "test": "phpunit" }, "x": ${deep} }\n`, 'App.xctestplan': `{ "testTargets": [], "x": ${deep} }\n`, 'tsconfig.json': '{ "compilerOptions": { "strict": false } }\n' });
    const report = await r.check();
    expect(rules(report)).not.toContain('integrity/check-failed');
    expect(report.findings.filter((f) => f.rule === 'config/unreadable').map((f) => f.file).sort()).toEqual(['App.xctestplan', 'composer.json']);
    expect(rules(report)).toContain('config/tsconfig-loosened');
  });

  it('compares shared accepts nested past the lenient parser as goalposts reads them', async () => {
    const r = repo({ 'goalposts.accepted.json': '[]\n' });
    const entry = { id: 'abcdef12', digest: `abcdef12${'0'.repeat(32)}`, rule: 'tests/skipped-test', file: 'a.test.ts', message: 'm', reason: 'r', at: '2026-12-11T00:00:00Z' };
    // JSON.parse, which loads them, reads any depth: the new entry is in effect.
    r.write({ 'goalposts.accepted.json': `[${JSON.stringify(entry)}, ${'['.repeat(100_000)}${']'.repeat(100_000)}]\n` });
    const report = await r.check();
    expect(rules(report)).not.toContain('integrity/check-failed');
    expect(report.findings.filter((f) => f.rule === 'config/guard-tampered').map((f) => f.message).join('\n')).toContain('abcdef12');
  });

  it("keeps the other groups' findings when one group fails", async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const broken: RuleGroup = { name: 'lint', rules: [{ id: 'lint/x', title: 'x', severity: 'error', description: 'x' }], run: () => { throw new RangeError('Maximum call stack size exceeded'); } };
    const report = await r.check({ groups: [broken, testRules] });
    const failed = report.findings.find((f) => f.rule === 'integrity/check-failed');
    expect(failed?.severity).toBe('error');
    expect(failed?.message).toBe("goalposts' lint checks failed on this change (Maximum call stack size exceeded), so what they look for wasn't checked.");
    expect(rules(report)).toContain('tests/skipped-test');
    // Accepted, it covers this change, and only this change: another that breaks the same checks,
    // even one that only makes a file executable, is a new finding.
    const accepted = [{ id: failed!.id, digest: failed!.digest, reason: 'known', at: '2026-12-11T00:00:00Z' }];
    const again = (await r.check({ groups: [broken, testRules], accepted })).findings.find((f) => f.rule === 'integrity/check-failed');
    expect(again?.accepted).toBeDefined();
    // A new script, in the change both times: only its mode differs. Set in git's index, which
    // holds the bit on every platform (chmod can't set it on Windows), and checked as commits.
    const base = git(r.root, ['rev-parse', 'HEAD']).trim();
    const commit = (exec: boolean) => {
      git(r.root, ['add', '-A']);
      git(r.root, ['update-index', exec ? '--chmod=+x' : '--chmod=-x', 'run.sh']);
      git(r.root, ['commit', '-q', '--no-verify', '-m', exec ? 'exec' : 'plain']);
      return git(r.root, ['rev-parse', 'HEAD']).trim();
    };
    r.write({ 'run.sh': 'echo hi\n' });
    const plain = commit(false);
    const exec = commit(true);
    expect(git(r.root, ['ls-tree', plain, 'run.sh']).split(' ')[0]).toBe('100644');
    expect(git(r.root, ['ls-tree', exec, 'run.sh']).split(' ')[0]).toBe('100755');
    const failedIn = async (head: string, accepted: object[]) =>
      (await runChecks(resolveSelection(r.root, { base, head }).cs, { groups: [broken, testRules], accepted: accepted as never })).report.findings.find((f) => f.rule === 'integrity/check-failed');
    const before = await failedIn(plain, accepted);
    expect(before?.accepted).toBeUndefined();
    const run = [{ id: before!.id, digest: before!.digest, reason: 'known', at: '2026-12-11T00:00:00Z' }];
    expect((await failedIn(plain, run))?.accepted).toBeDefined();
    const next = await failedIn(exec, run);
    expect(next).toBeDefined();
    expect(next?.accepted).toBeUndefined();
  });

  it('tells apart two groups whose rules share a prefix when both fail', async () => {
    const r = repo({ 'a.ts': '1\n' }).write({ 'a.ts': '2\n' });
    const failing = (name: string, id: string): RuleGroup => ({ name, rules: [{ id, title: 'x', severity: 'error', description: 'x' }], run: () => { throw new RangeError('too deep'); } });
    const report = await r.check({ groups: [failing('config', 'config/a'), failing('CI', 'config/b')] });
    const failed = report.findings.filter((f) => f.rule === 'integrity/check-failed');
    expect(failed.map((f) => f.message)).toEqual([
      "goalposts' config checks failed on this change (too deep), so what they look for wasn't checked.",
      "goalposts' CI checks failed on this change (too deep), so what they look for wasn't checked.",
    ]);
    expect(new Set(failed.map((f) => f.digest)).size).toBe(2);
  });
});

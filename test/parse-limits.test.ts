import { describe, expect, it } from 'vitest';
import { testRules } from '../src/rules/tests.js';
import type { RuleGroup } from '../src/rules/types.js';
import { repo, rules } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

describe('files made to break the checks', () => {
  it('reads a coverlet threshold list of any length', async () => {
    const r = repo({ 'a.cs': 'class A {}\n' });
    // Spread into Math.min, 200,000 values are too many arguments.
    r.write({ 'x.csproj': `<Project><PropertyGroup><Threshold>${Array(200_000).fill('0').join(',')}</Threshold></PropertyGroup></Project>\n` });
    expect(rules(await r.check())).not.toContain('integrity/check-failed');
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
    const found = rules(await r.check());
    expect(found).not.toContain('integrity/check-failed');
    expect(found.some((x) => x.startsWith('config/'))).toBe(true);
  });

  it("keeps the other groups' findings when one group fails", async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const broken: RuleGroup = { rules: [{ id: 'lint/x', title: 'x', severity: 'error', description: 'x' }], run: () => { throw new RangeError('Maximum call stack size exceeded'); } };
    const report = await r.check({ groups: [broken, testRules] });
    const failed = report.findings.find((f) => f.rule === 'integrity/check-failed');
    expect(failed?.severity).toBe('error');
    expect(failed?.message).toBe("goalposts' lint checks failed on this change (Maximum call stack size exceeded), so what they look for wasn't checked.");
    expect(rules(report)).toContain('tests/skipped-test');
    // Accepted, it covers this change only: another that breaks the same checks is a new finding.
    r.write({ 'a.test.ts': SKIPPED.replace('1 + 1', '2 + 2') });
    const next = (await r.check({ groups: [broken, testRules] })).findings.find((f) => f.rule === 'integrity/check-failed');
    expect(next?.id).not.toBe(failed?.id);
  });
});

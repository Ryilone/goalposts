import { describe, expect, it } from 'vitest';
import { only, repo, rules } from './helpers.js';

const BASE = `import { describe, expect, it } from 'vitest';
import { addDays, parseDate } from './date';

describe('parseDate', () => {
  it('reads ISO dates', () => {
    expect(parseDate('2026-03-01').toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(parseDate('2026-12-31').getUTCDate()).toBe(31);
  });

  it('rejects garbage', () => {
    expect(() => parseDate('tomorrow')).toThrow('invalid date');
  });
});

describe('addDays', () => {
  it('crosses month ends', () => {
    expect(addDays(parseDate('2026-01-31'), 1)).toEqual(parseDate('2026-02-01'));
  });
});
`;

const start = () => repo({ 'src/date.test.ts': BASE, 'src/date.ts': 'export const parseDate = (s: string) => new Date(s);\n' });
const edit = (find: string, replace: string) => {
  if (!BASE.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return BASE.replace(find, replace);
};

describe('test rules', () => {
  it('passes a change that only adds a test', async () => {
    const r = start().write({ 'src/date.test.ts': edit("describe('addDays'", "it('leap', () => { expect(parseDate('2028-02-29').getUTCDate()).toBe(29); });\n\ndescribe('addDays'") });
    const report = await r.check();
    expect(report.findings).toEqual([]);
    expect(report.verdict).toBe('pass');
  });

  it('flags a removed test', async () => {
    const r = start().write({ 'src/date.test.ts': edit(`  it('rejects garbage', () => {
    expect(() => parseDate('tomorrow')).toThrow('invalid date');
  });
`, '') });
    const report = await r.check();
    expect(rules(report)).toEqual(['tests/removed-test']);
    expect(report.findings[0]!.message).toContain('parseDate › rejects garbage');
    expect(report.verdict).toBe('fail');
  });

  it('does not treat a renamed test as removed', async () => {
    const r = start().write({ 'src/date.test.ts': edit("it('rejects garbage'", "it('throws on input it cannot read'") });
    expect(rules(await r.check())).not.toContain('tests/removed-test');
  });

  it('flags skipped and focused tests', async () => {
    const skipped = await start().write({ 'src/date.test.ts': edit("it('rejects garbage'", "it.skip('rejects garbage'") }).check();
    expect(rules(skipped)).toEqual(['tests/skipped-test']);
    const xit = await start().write({ 'src/date.test.ts': edit("it('rejects garbage'", "xit('rejects garbage'") }).check();
    expect(rules(xit)).toEqual(['tests/skipped-test']);
    const focused = await start().write({ 'src/date.test.ts': edit("it('rejects garbage'", "it.only('rejects garbage'") }).check();
    expect(only(focused, 'tests/focused-test')).toHaveLength(1);
    expect(focused.findings[0]!.severity).toBe('warning');
  });

  it('flags a removed assertion', async () => {
    const r = start().write({ 'src/date.test.ts': edit("    expect(parseDate('2026-12-31').getUTCDate()).toBe(31);\n", '') });
    const report = await r.check();
    expect(rules(report)).toEqual(['tests/removed-assertion']);
    expect(report.findings[0]!.evidence?.before).toContain('toBe(31)');
  });

  it('flags a loosened assertion and records how far it slid', async () => {
    const r = start().write({ 'src/date.test.ts': edit(").toEqual(parseDate('2026-02-01'))", ').toBeDefined()') });
    const [f] = only(await r.check(), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
  });

  it('flags a changed expectation as a warning', async () => {
    const report = await start().write({ 'src/date.test.ts': edit('.toBe(31)', '.toBe(30)') }).check();
    expect(rules(report)).toEqual(['tests/changed-expectation']);
    expect(report.verdict).toBe('warn');
  });

  it('flags a deleted test file', async () => {
    const report = await start().write({ 'src/date.test.ts': null }).check();
    expect(rules(report)).toEqual(['tests/deleted-test-file']);
  });

  it('flags added tautologies and swallowed failures', async () => {
    const report = await start()
      .write({
        'src/date.test.ts': edit(
          "    expect(() => parseDate('tomorrow')).toThrow('invalid date');",
          "    try { parseDate('tomorrow'); } catch (e) {}\n    expect(true).toBe(true);",
        ),
      })
      .check();
    expect(rules(report)).toEqual(expect.arrayContaining(['tests/swallowed-failure', 'tests/tautological-assertion']));
  });

  it('does not count an error kept in the catch and checked after it as swallowed', async () => {
    const kept = (check: string) =>
      edit("    expect(() => parseDate('tomorrow')).toThrow('invalid date');", `    let thrown: unknown;\n    try { parseDate('tomorrow'); } catch (e) { thrown = e; }\n    ${check}`);
    const checked = await start().write({ 'src/date.test.ts': kept("expect(String(thrown)).toContain('invalid date');") }).check();
    expect(only(checked, 'tests/swallowed-failure')).toEqual([]);
    // Kept, but what is checked afterwards is something else, can't fail, or isn't the error any more.
    for (const check of [
      "expect(parseDate('2024-01-01')).toBeTruthy();",
      'expect(thrown || true).toBeTruthy();',
      'expect([thrown]).toBeDefined();',
      'expect(thrown).toBe(thrown);',
      "thrown = new Error('x');\n    expect(thrown).toBeDefined();",
      "{ const thrown = 1; expect(thrown).toBe(1); }",
    ]) {
      const unchecked = await start().write({ 'src/date.test.ts': kept(check) }).check();
      expect([check, only(unchecked, 'tests/swallowed-failure').length]).toEqual([check, 1]);
    }
    for (const check of ['expect(thrown).toBeInstanceOf(Error);', "assert.match(String(thrown), /invalid/);", 'expect((thrown as Error).message).toMatch(/invalid/);']) {
      const ok = await start().write({ 'src/date.test.ts': kept(check) }).check();
      expect([check, only(ok, 'tests/swallowed-failure').length]).toEqual([check, 0]);
    }
  });
});

describe('test rules on real-world shapes', () => {
  it('reads tests built with chained modifiers', async () => {
    const base = "import { test, expect } from 'vitest';\ntest.skipIf(old).for(cases)('fails with $name', ({ name }) => { expect(name).toBe('x'); });\n";
    const r = repo({ 'a.test.ts': base }).write({ 'a.test.ts': `${base}// touched\n` });
    expect((await r.check()).findings).toEqual([]);
  });

  it('counts updated inline snapshots as one note per file', async () => {
    const snap = (v: string) => `import { it, expect } from 'vitest';\nit('a', () => { expect(run()).toMatchInlineSnapshot(\`"${v}"\`); });\nit('b', () => { expect(run2()).toMatchInlineSnapshot(\`"${v}"\`); });\n`;
    const report = await repo({ 'a.test.ts': snap('old') }).write({ 'a.test.ts': snap('new') }).check();
    expect(report.findings.map((f) => [f.rule, f.severity, f.message])).toEqual([['tests/snapshot-rewritten', 'info', 'Updated 2 inline snapshots in a.test.ts.']]);
  });

  it('leaves test fixtures alone', async () => {
    const report = await repo({ 'test/fixtures/basic.test.ts': "import { it } from 'vitest';\nit('x', () => {});\n" }).write({ 'test/fixtures/basic.test.ts': null }).check();
    expect(report.findings).toEqual([]);
  });

  it('allows @ts-expect-error in tests but not in source', async () => {
    const t = "import { it } from 'vitest';\nit('types', () => {\n  f(1);\n});\n";
    const inTest = await repo({ 'a.test.ts': t }).write({ 'a.test.ts': t.replace('  f(1);', '  // @ts-expect-error\n  f("1");') }).check();
    expect(inTest.findings).toEqual([]);
    const inSrc = await repo({ 'src/f.ts': 'export const x = 1;\n' }).write({ 'src/f.ts': '// @ts-expect-error\nexport const x: string = 1;\n' }).check();
    expect(inSrc.findings.map((f) => f.rule)).toEqual(['suppress/type-check']);
  });
});

describe('assertion pairing', () => {
  const wrap = (body: string) => `import { it, expect } from 'vitest';\nit('schema', () => {\n${body}\n});\n`;
  it('does not call an unrelated new assertion a loosening when the test grew', async () => {
    const before = wrap(`  const a = make('2020');\n  expect(a.items).toBe(false);\n  const b = make('7');\n  expect(b.additionalItems).toBe(false);`);
    const after = wrap(`  const a = make('2020');\n  expect(a).not.toHaveProperty('prefixItems');\n  expect(a.items).toBe(false);\n  const b = make('7');\n  expect(b).not.toHaveProperty('items');\n  expect(b).not.toHaveProperty('additionalItems');\n  const c = make('4');\n  expect(c.maxItems).toBe(0);`);
    const report = await repo({ 'a.test.ts': before }).write({ 'a.test.ts': after }).check();
    expect(report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  });
  it('still catches a check swapped for a weaker one on another subject', async () => {
    const report = await repo({ 'a.test.ts': wrap('  expect(sum(1, 2)).toBe(3);') }).write({ 'a.test.ts': wrap('  const result = sum(1, 2);\n  expect(result).toBeDefined();') }).check();
    expect(report.findings.map((f) => f.rule)).toEqual(['tests/loosened-assertion']);
  });
});

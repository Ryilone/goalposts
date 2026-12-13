import { describe, expect, it } from 'vitest';
import { analyzeTestFile } from '../src/testModel.js';
import { unwrap } from '../src/lang/build.js';
import { analyzePhpTestFile } from '../src/lang/php.js';
import { analyzeRubyTestFile } from '../src/lang/ruby.js';
import { repo, rules } from './helpers.js';

const changed = (before: string, after: string, file = 'src/example.test.ts') => repo({ [file]: before }).write({ [file]: after });

describe('JavaScript test model hardening', () => {
  it('reads literal option modifiers and runIf', async () => {
    const before = `import { it } from 'vitest';\nit('works', { skip: false }, () => {});\nit.runIf(false)('conditional', () => {});\n`;
    const after = before.replace('{ skip: false }', '{ skip: true }');
    const model = analyzeTestFile('example.test.ts', after);
    expect(model.tests.map((t) => [t.name, t.modifiers])).toEqual([
      ['works', ['skip']],
      ['conditional', ['runIf']],
    ]);
    expect(rules(await changed(before, after).check())).toContain('tests/skipped-test');
  });

  it('recognises skipped suites through element, parenthesised and call forms', async () => {
    const before = `import { describe, it } from 'mocha';\ndescribe('group', () => { it('case', () => {}); });\n`;
    const after = before.replace('describe(', "(describe['skip']).call(null, ");
    const newModel = analyzeTestFile('example.test.ts', after);
    expect(newModel.suites[0]?.modifiers).toContain('skip');
    expect(rules(await changed(before, after).check())).toContain('tests/skipped-test');
    const applied = analyzeTestFile('example.test.ts', `import { describe, it } from 'mocha';\ndescribe.skip.apply(null, ['group', () => { it('case', () => {}); }]);\n`);
    expect(applied.suites[0]?.modifiers).toContain('skip');
  });

  it('treats file and suite Playwright directives as modifiers', async () => {
    const before = `import { test } from '@playwright/test';\ntest.describe('group', () => { test('case', () => {}); });\n`;
    const after = before.replace("test.describe('group', () => {", "test.describe('group', () => { test.skip();");
    expect(rules(await changed(before, after).check())).toContain('tests/skipped-test');
    const fileModel = analyzeTestFile('example.test.ts', `import { test } from '@playwright/test';\ntest.fail();\ntest('case', () => {});\n`);
    expect(fileModel.suites.find((s) => s.key === '(this file)')?.modifiers).toContain('fails');
  });

  it('finds nested and conditional in-body skips', () => {
    const text = `import { test } from '@playwright/test';\ntest('case', function () { if (flag) { this.skip(); } else { test.skip(); } });\n`;
    const model = analyzeTestFile('example.test.ts', text);
    expect(model.tests[0]?.modifiers).toContain('skipIf');
    expect(analyzeTestFile('example.test.ts', `import { it } from 'mocha';\nit('case', function () { this.skip(); });\n`).tests[0]?.modifiers).toContain('skip');
  });

  it('counts expect.poll and rejects a matcher property without a call', async () => {
    const before = `import { test, expect } from '@playwright/test';\ntest('case', async () => { expect.poll(() => value()).toEqual(3); });\n`;
    const after = `import { test, expect } from '@playwright/test';\ntest('case', async () => { expect.poll(() => value()).toEqual; });\n`;
    expect(analyzeTestFile('example.test.ts', before).tests[0]?.assertions).toHaveLength(1);
    expect(rules(await changed(before, after).check())).toContain('tests/removed-assertion');
  });

  it('does not count assertions in false branches or uncalled helpers', async () => {
    const before = `import { it, expect } from 'vitest';\nit('case', () => { expect(value()).toBe(1); });\n`;
    const after = `import { it, expect } from 'vitest';\nit('case', () => { if (false) { expect(value()).toBe(1); } function helper() { expect(value()).toBe(1); } });\n`;
    const model = analyzeTestFile('example.test.ts', after);
    expect(model.tests[0]?.assertions).toHaveLength(0);
    expect(rules(await changed(before, after).check())).toContain('tests/removed-assertion');
  });

  it('marks test API shadowing for review', async () => {
    const before = `import { it } from 'vitest';\nit('case', () => {});\n`;
    const after = `import { it } from 'vitest';\nconst describe = fakeSkip;\ndescribe('group', () => {});\nit('case', () => {});\n`;
    expect(analyzeTestFile('example.test.ts', after).apiShadowed).toBe(true);
    expect(rules(await changed(before, after).check())).toContain('tests/unreadable');
  });

  it('only reports shadowed API bindings when they register a test or suite', () => {
    const ordinary = analyzeTestFile('source-navigation.test.ts', `import { test } from 'vitest';
test('source navigation', () => {
  const test = RegExp.prototype.test;
  const input = 'source';
  test.call(this, input);
  const rows = [{ test: input }];
  rows.map(({ test }) => test);
});
`);
    expect(ordinary.apiShadowed).toBe(false);

    const scopedData = analyzeTestFile('example.test.ts', `import { test } from 'vitest';
for (const test of rows) test.call(this, test);
try { work(); } catch (test) { log(test); }
test('still framework-bound', () => {});
`);
    expect(scopedData.apiShadowed).toBe(false);

    const frameworkCall = analyzeTestFile('example.test.ts', `import { test } from 'vitest';
test.call(this, 'works', () => {});
`);
    expect(frameworkCall.apiShadowed).toBe(false);

    const shadowedCall = analyzeTestFile('example.test.ts', `const test = fakeSkip;
test.call(this, 'works', () => {});
`);
    expect(shadowedCall.apiShadowed).toBe(true);

    const shadowedSuite = analyzeTestFile('example.test.ts', `const describe = fakeSkip;
describe('group', () => {});
`);
    expect(shadowedSuite.apiShadowed).toBe(true);
  });

  it('compares modifiers on a renamed JavaScript test successor', async () => {
    const before = `import { it, expect } from 'vitest';\nit('old name', () => { expect(value()).toBe(1); });\n`;
    const after = before.replace("it('old name'", "it.skip('new name'");
    expect(rules(await changed(before, after).check())).toContain('tests/skipped-test');
    const moved = await repo({ 'a.test.ts': before }).write({ 'a.test.ts': null, 'b.test.ts': after.replace('new name', 'old name') }).check();
    expect(rules(moved)).toContain('tests/skipped-test');
  });
});

describe('brace reader hardening', () => {
  it('unwraps deeply nested parentheses in one pass', () => {
    const text = 'x';
    const wrapped = '('.repeat(20_000) + text + ')'.repeat(20_000);
    expect(unwrap(wrapped, wrapped)).toEqual({ code: text, mask: text });
  });

  it('stops PHP and Ruby models after a top-level return', () => {
    const php = `<?php\nreturn;\ntest('hidden', function () { $this->assertTrue(true); });\n`;
    const ruby = `return\nit 'hidden' do\n  expect(1).to eq(1)\nend\n`;
    expect(analyzePhpTestFile('xTest.php', php).tests).toHaveLength(0);
    expect(analyzeRubyTestFile('x_spec.rb', ruby).tests).toHaveLength(0);
  });

  it('propagates skips from setup hooks to their suite', async () => {
    const phpBefore = `<?php\nclass ExampleTest extends TestCase {\n  protected function setUp(): void {}\n  public function testWorks(): void { $this->assertTrue(true); }\n}\n`;
    const phpAfter = phpBefore.replace('setUp(): void {}', "setUp(): void { $this->markTestSkipped('platform'); }");
    expect((analyzePhpTestFile('ExampleTest.php', phpAfter).suites[0]?.modifiers ?? [])).toContain('skip');
    expect(rules(await changed(phpBefore, phpAfter, 'tests/ExampleTest.php').check())).toContain('tests/skipped-test');
  });

  it('keeps brace assertions under constant-false blocks out of the live model', () => {
    const php = `<?php\nclass ExampleTest extends TestCase {\n  public function testWorks(): void { if (false) { $this->assertTrue(true); } }\n}\n`;
    expect(analyzePhpTestFile('ExampleTest.php', php).tests[0]?.assertions).toHaveLength(0);
  });
});

describe('test file path and language boundaries', () => {
  it('does not credit an unrelated Python module with the same basename', async () => {
    const test = `def test_model():\n    assert True\n`;
    const report = await repo({ 'tests/test_model.py': test, 'other/model.py': 'x = 1\n' })
      .write({ 'tests/test_model.py': null, 'other/model.py': null })
      .check();
    expect(rules(report)).toContain('tests/deleted-test-file');
    expect(report.findings.find((f) => f.rule === 'tests/deleted-test-file')?.severity).toBe('error');
    const paired = await repo({ 'tests/test_model.py': test, 'src/model.py': 'x = 1\n' })
      .write({ 'tests/test_model.py': null, 'src/model.py': null })
      .check();
    expect(paired.findings.find((f) => f.rule === 'tests/deleted-test-file')?.severity).toBe('info');
  });

  it('reports a Java test moved to an unsupported reader extension', async () => {
    const java = `import org.junit.Test;\nclass ExampleTest { @Test void works() { org.junit.Assert.assertTrue(true); } }\n`;
    const report = await repo({ 'src/ExampleTest.java': java })
      .write({ 'src/ExampleTest.java': null, 'src/ExampleSpec.groovy': java })
      .check();
    expect(rules(report)).toContain('tests/unreadable');
  });

  it('checks Rust, Go and pytest destination discovery', async () => {
    const rust = await repo({ 'tests/runner.rs': '#[test] fn works() {}\n' }).write({ 'tests/runner.rs': null, 'src/runner_test.rs': '#[test] fn works() {}\n' }).check();
    expect(rules(rust)).toContain('tests/deleted-test-file');
    const go = await repo({ 'pkg/foo_test.go': 'package pkg\nfunc TestFoo(t *testing.T) {}\n' }).write({ 'pkg/foo_test.go': null, 'pkg/testdata/foo_test.go': 'package pkg\nfunc TestFoo(t *testing.T) {}\n' }).check();
    expect(rules(go)).toContain('tests/deleted-test-file');
    const pytest = await repo({ 'tests/test_model.py': 'def test_model():\n    assert True\n' }).write({ 'tests/test_model.py': null, 'build/test_model.py': 'def test_model():\n    assert True\n' }).check();
    expect(rules(pytest)).toContain('tests/deleted-test-file');
  });

  it('reports removal of an out-of-line Rust test module declaration', async () => {
    const source = `#[cfg(test)]\nmod tests;\n`;
    const report = await repo({ 'src/lib.rs': source, 'src/tests.rs': '#[test]\nfn works() {}\n' }).write({ 'src/lib.rs': '', }).check();
    expect(rules(report)).toContain('tests/deleted-test-file');
  });

  it('keeps Java and Rust suppression scans bounded while recognizing real directives', async () => {
    const java = await repo({ 'src/Example.java': 'class Example {}\n' }).write({ 'src/Example.java': 'class Example {} // NOSONAR\n' }).check();
    expect(rules(java)).toContain('suppress/lint');
    const rust = await repo({ 'src/lib.rs': 'fn f() {}\n' }).write({ 'src/lib.rs': '#[cfg_attr(feature = "x", allow(dead_code))]\nfn f() {}\n' }).check();
    expect(rules(rust)).toContain('suppress/lint');
  });
});

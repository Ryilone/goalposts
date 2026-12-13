import { describe, expect, it } from 'vitest';
import { repo, rules } from './helpers.js';
import { cmakeArgumentWords } from '../src/rules/cppConfig.js';
import { compareFacts, MAX_FACTS_PER_FILE, noFacts, pushFact } from '../src/rules/buildFacts.js';
import { MAX_GRADLE_STATEMENTS } from '../src/rules/gradleConfig.js';
import { MAX_COVERAGE_SCOPES } from '../src/rules/elixirConfig.js';
import type { FileChange } from '../src/types.js';

const fakeChange = (path: string): FileChange => ({
  path,
  status: 'modified',
  before: null,
  after: null,
  binary: false,
  hunks: [],
  addedLines: new Set(),
  deletedLines: new Set(),
  additions: 0,
  deletions: 0,
});

describe('build configuration hardening', () => {
  it('fails closed when one file exceeds the fact budget', () => {
    const facts = noFacts();
    for (let i = 0; i <= MAX_FACTS_PER_FILE; i++) pushFact(facts, facts.weak, {
      key: `weak-${i}`,
      rule: 'config/test-config-weakened',
      line: i + 1,
      message: 'bounded fact',
      hint: 'keep the check strict',
    });
    expect(facts.incomplete).toBe(true);
    expect(facts.weak).toHaveLength(MAX_FACTS_PER_FILE);
    const findings = compareFacts([{ f: fakeChange('build.gradle'), before: null, after: facts }]);
    expect(findings.map((f) => f.rule)).toContain('config/unreadable');
  });

  it('tokenizes a long quoted CMake argument without regex backtracking', () => {
    const help = `${'x'.repeat(20000)}\\\"still-help`;
    expect(cmakeArgumentWords(`WARNINGS_AS_ERRORS "${help}" ON`)).toEqual(['WARNINGS_AS_ERRORS', `${help.replace('\\\"', '"')}`, 'ON']);
  });

  it('compares a newly added nested clang-tidy file with its parent', async () => {
    const parent = "Checks: 'bugprone-*,performance-*'\nWarningsAsErrors: '*'\n";
    const report = await repo({ '.clang-tidy': parent }).write({ 'src/.clang-tidy': "Checks: '-bugprone-*'\n" }).check();
    expect(rules(report)).toEqual(['config/lint-weakened', 'config/lint-weakened']);
    const narrowed = await repo({ '.clang-tidy': "Checks: '*'\n" }).write({ '.clang-tidy': "Checks: 'zz*'\n" }).check();
    expect(rules(narrowed)).toEqual(['config/lint-weakened']);
  });

  it('validates CMake clang-tidy values and ignores dead or unreferenced flag text', async () => {
    const base = 'cmake_minimum_required(VERSION 3.24)\nproject(x CXX)\nset(CMAKE_CXX_CLANG_TIDY clang-tidy)\ntarget_compile_options(x PRIVATE -Werror)\n';
    const invalid = await repo({ 'CMakeLists.txt': base }).write({ 'CMakeLists.txt': base.replace('clang-tidy', 'true') }).check();
    expect(rules(invalid)).toEqual(['config/lint-weakened']);
    const dead = await repo({ 'CMakeLists.txt': base }).write({ 'CMakeLists.txt': `${base.replace(' -Werror', '')}if(FALSE)\n  target_compile_options(x PRIVATE -Werror)\nendif()\n`, 'unused.cmake': 'set(UNUSED_FLAGS -Werror)\n' }).check();
    expect(rules(dead)).toEqual(['config/typecheck-loosened']);
  });

  it('reports Gradle coverage verification and include filters', async () => {
    const base = `tasks.test {\n}\ntasks.jacocoTestCoverageVerification {\n  violationRules {\n    rule {\n      limit { counter = "LINE"; minimum = 0.8 }\n    }\n  }\n}\n`;
    const weak = await repo({ 'build.gradle': base }).write({ 'build.gradle': base.replace('rule {', 'rule {\n      enabled = false\n      failOnViolation = false') }).check();
    expect(rules(weak)).toEqual(['config/test-config-weakened', 'config/test-config-weakened']);
    const include = await repo({ 'build.gradle': base }).write({ 'build.gradle': base.replace('tasks.test {', 'tasks.test {\n  includeTestsMatching "OnlyThisTest"') }).check();
    expect(rules(include)).toEqual(['config/test-config-weakened']);
  });

  it('keeps the cached Gradle limit label stable across many sibling statements', async () => {
    const siblings = ['counter = "LINE"', 'value = "COVEREDRATIO"', ...Array.from({ length: 300 }, (_, i) => `marker${i} = ${i}`)].join('\n');
    const before = `tasks.jacocoTestCoverageVerification {\n  violationRules {\n    rule {\n      ${siblings}\n      minimum = 0.9\n    }\n  }\n}\n`;
    const after = before.replace('minimum = 0.9', 'minimum = 0.8');
    const report = await repo({ 'build.gradle': before }).write({ 'build.gradle': after }).check();
    expect(report.findings.map((f) => f.message)).toContain('Lowered the JaCoCo minimum for LINE COVEREDRATIO from 0.9 to 0.8 in build.gradle.');
  });

  it('fails closed after the bounded Gradle statement walk', async () => {
    const many = Array.from({ length: MAX_GRADLE_STATEMENTS + 1 }, (_, i) => `marker${i} = ${i}`).join('\n');
    const report = await repo({ 'build.gradle': 'marker0 = 0\n' }).write({ 'build.gradle': many }).check();
    expect(rules(report)).toContain('config/unreadable');
  });

  it('reports added ktlint settings and weakened sbt test/compiler settings', async () => {
    const editor = await repo({ 'build.gradle': 'plugins { java }\n' }).write({ '.editorconfig': 'root = true\nktlint_standard_rule = disabled\n' }).check();
    expect(rules(editor)).toEqual(['config/lint-weakened']);
    const sbt = 'Test / sources := Nil\nTest / testFrameworks := Seq.empty\nscalacOptions := Seq("-deprecation")\nTest / testOptions += Tests.Argument(TestFrameworks.ScalaTest, "-n", "fast")\n';
    const report = await repo({ 'build.sbt': 'scalacOptions := Seq("-Xfatal-warnings")\n' }).write({ 'build.sbt': sbt }).check();
    expect(rules(report)).toEqual(['config/test-config-weakened', 'config/test-config-weakened', 'config/test-config-weakened', 'config/typecheck-loosened']);
  });

  it('fails closed at the bounded sbt setting-operator budget', async () => {
    const many = Array.from({ length: 4097 }, (_, i) => `setting${i} := ${i}\n`).join('');
    const report = await repo({ 'build.sbt': 'setting0 := 0\n' }).write({ 'build.sbt': many }).check();
    expect(rules(report)).toEqual(['config/unreadable']);
  });

  it('reads mix coverage from its list and bounds test pattern matching', async () => {
    const base = `def project do\n  [test_coverage: [summary: [threshold: 90]], elixirc_options: [warnings_as_errors: true]]\nend\n`;
    const decoy = await repo({ 'mix.exs': base }).write({ 'mix.exs': `threshold: 10\n${base.replace('threshold: 90', 'threshold: 80')}` }).check();
    expect(rules(decoy)).toEqual(['config/test-config-weakened']);
    const summary = await repo({ 'mix.exs': base }).write({ 'mix.exs': base.replace('summary: [threshold: 90]', 'summary: false') }).check();
    expect(rules(summary)).toEqual(['config/test-config-weakened']);
    const hostile = await repo({ 'mix.exs': base }).write({ 'mix.exs': base.replace('end\n', `test_pattern: "${'*'.repeat(300)}"\nend\n`) }).check();
    expect(rules(hostile)).toEqual(['config/test-config-weakened']);
    const hiddenTool = await repo({ 'mix.exs': base }).write({ 'mix.exs': `${base.replace('threshold: 90', 'threshold: 80')}\nmessage = "test_coverage: [tool: coveralls]"\n` }).check();
    expect(rules(hiddenTool)).toEqual(['config/test-config-weakened']);
  });

  it('fails closed after the bounded mix coverage-scope walk', async () => {
    const many = Array.from({ length: MAX_COVERAGE_SCOPES + 1 }, () => 'test_coverage: [summary: [threshold: 90]]').join('\n');
    const report = await repo({ 'mix.exs': 'test_coverage: [summary: [threshold: 90]]\n' }).write({ 'mix.exs': many }).check();
    expect(rules(report)).toContain('config/unreadable');
  });

  it('compares added Elixir config files and complete ignore lists', async () => {
    const credo = await repo({ 'README.md': 'x\n' }).write({ '.credo.exs': '[files: [included: ["lib", "test"]], strict: true]\n' }).check();
    expect(rules(credo)).toEqual([]);
    const narrowed = await repo({ '.credo.exs': '[files: [included: ["lib", "test"]]]\n' }).write({ '.credo.exs': '[files: [included: ["lib"]]]\n' }).check();
    expect(rules(narrowed)).toEqual(['config/lint-weakened']);
    const appended = await repo({ '.dialyzer_ignore.exs': '[]\n' }).write({ '.dialyzer_ignore.exs': '[] ++ [{"lib/a.ex", :call}]\n' }).check();
    expect(rules(appended)).toEqual(['config/unreadable']);
  });

  it('fails closed after the bounded Credo list-match budget', async () => {
    const manyLists = Array.from({ length: 4097 }, () => 'excluded: []').join('\n');
    const report = await repo({ '.credo.exs': 'strict: true\n' }).write({ '.credo.exs': `strict: true\n${manyLists}\n` }).check();
    expect(rules(report)).toContain('config/unreadable');
  });
});

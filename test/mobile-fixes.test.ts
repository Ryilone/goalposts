import { describe, expect, it, vi } from 'vitest';
import { runChecks } from '../src/engine.js';
import { resolveSelection } from '../src/selection.js';
import { analyzeDartTestFile } from '../src/lang/dart.js';
import { analyzeSwiftTestFile } from '../src/lang/swift.js';
import { repo, rules } from './helpers.js';

describe('mobile reader hardening', () => {
  it('only reads XCTest methods in XCTestCase descendants', () => {
    const m = analyzeSwiftTestFile('Tests/T.swift', `class Base: XCTestCase {}\nclass Child: Base {\n  func testInherited() { XCTAssertTrue(value) }\n}\nstruct Helpers {\n  func testNotA test() {}\n}\n`);
    expect(m.tests.map((t) => t.key)).toEqual(['Child › testInherited']);
    expect(analyzeSwiftTestFile('Tests/T.swift', `struct Value {}\nextension Value: XCTestCase { func testIgnored() { XCTAssertTrue(value) } }`).tests).toEqual([]);
  });

  it('propagates setup skips and empty invocation hooks to suite tests', () => {
    const setup = analyzeSwiftTestFile('Tests/T.swift', `final class T: XCTestCase {\n  override func setUpWithError() throws { throw XCTSkip.init("offline") }\n  func testOne() { XCTAssertTrue(value) }\n}\n`);
    expect(setup.tests[0]?.modifiers).toContain('skip');
    const invoke = analyzeSwiftTestFile('Tests/T.swift', `final class T: XCTestCase {\n  override func invokeTest() {}\n  func testOne() { XCTAssertTrue(value) }\n}\n`);
    expect(invoke.tests[0]?.modifiers).toContain('skip');
    const inherited = analyzeSwiftTestFile('Tests/T.swift', `class Base: XCTestCase { override func setUp() { throw XCTSkip("offline") } }\nclass Child: Base { func testOne() { XCTAssertTrue(value) } }\n`);
    expect(inherited.tests[0]?.modifiers).toContain('skip');
    const fallback = analyzeSwiftTestFile('Tests/T.swift', `final class T: XCTestCase {\n  func testEarlyThrow() { throw SomeError() }\n  func testLateThrow() { XCTAssertTrue(value); throw SomeError() }\n}\n`);
    expect(fallback.tests.map((t) => t.modifiers)).toEqual([['skipIf'], []]);
    const aliases = analyzeSwiftTestFile('Tests/T.swift', `typealias SkipError = XCTSkip\nfinal class T: XCTestCase {\n  func testAlias() { throw (SkipError.init("offline")) }\n}\n`);
    expect(aliases.tests[0]?.modifiers).toContain('skip');
  });

  it('gates Quick examples and recognises qualified conditional traits', () => {
    const m = analyzeSwiftTestFile('Tests/T.swift', `import Quick\nimport Testing\nfinal class Spec: QuickSpec {\n  override class func spec() {\n    describe("real") { it("runs") { expect(value).to(equal(1)) } }\n  }\n}\nclass NotQuick {\n  func spec() { describe("fake") { it("hidden") {} } }\n}\n@Suite struct SwiftTests {\n  @available(*, unavailable)\n  @Test(.ConditionTrait.disabled()) func unavailable() {}\n  @Test(.enabled { false }) func conditional() {}\n}\n`);
    expect(m.tests.map((t) => [t.key, t.modifiers])).toEqual([
      ['Spec › real › runs', []],
      ['SwiftTests › unavailable', ['skip', 'skipIf']],
      ['SwiftTests › conditional', ['skipIf']],
    ]);
  });

  it('reads wrappers and platform conditions in Dart', () => {
    const m = analyzeDartTestFile('test/wrappers_test.dart', `void main() {\n  testUsingContext('wrapped', () { expect(1, 1); }, skip: true, solo: true);\n  testWithoutContext('platform', () { expect(1, 1); }, testOn: 'chrome');\n  test('comments', () {\n    final x = '\\${/* a quote \' and a brace } */ 1}';\n    expect(x, isNotEmpty);\n  });\n}\n`);
    expect(m.tests.map((t) => [t.name, t.modifiers])).toEqual([
      ['wrapped', ['skip', 'only']],
      ['platform', ['skipIf']],
      ['comments', []],
    ]);
    const vm = analyzeDartTestFile('test/vm_test.dart', `void main() { test('vm', () { expect(1, 1); }, testOn: 'vm'); }\n`);
    expect(vm.tests[0]?.modifiers).toEqual([]);
  });

  it('classifies deep Swift inheritance iteratively and keeps VM timeouts safe', () => {
    const depth = 1400;
    let source = '';
    for (let i = 0; i < depth; i++) source += `class Deep${i}: ${i ? `Deep${i - 1}` : 'XCTestCase'} {}\n`;
    source += `class Leaf: Deep${depth - 1} { func testDeep() { XCTAssertTrue(value) } }\n`;
    expect(analyzeSwiftTestFile('Tests/Deep.swift', source).tests.map((t) => t.key)).toContain('Leaf › testDeep');

    const dart = (tail: string) => analyzeDartTestFile('test/platform_test.dart', `void main() { test('platform', () { expect(1, 1); }, ${tail}); }\n`);
    expect(dart("onPlatform: {'vm': const Timeout.factor(2)}").tests[0]?.modifiers).toEqual([]);
    expect(dart("onPlatform: {'vm': const Skip('offline')}").tests[0]?.modifiers).toEqual(['skipIf']);
    expect(dart("testOn: 'vm || chrome'").tests[0]?.modifiers).toEqual([]);
  });
});

describe('mobile config hardening', () => {
  it('checks a folder for SwiftLint references once and leaves unrelated files alone', async () => {
    const root = repo({ '.swiftlint.yml': 'child_config: lint/child.yml\n', 'lint/child.yml': 'strict: true\n' })
      .write({ 'lint/child.yml': 'strict: false\n', 'lint/other.yml': 'name: other\n', 'doc/a/b/notes.txt': 'text\n' });
    const { cs } = resolveSelection(root.root, {});
    const read = vi.spyOn(cs, 'readHead');
    const { report } = await runChecks(cs);
    const lookups = read.mock.calls.map(([p]) => p).filter((p) => p.endsWith('.swiftlint.yml') || p.endsWith('.swiftlint.yaml'));
    expect(lookups).toContain('.swiftlint.yml');
    expect(lookups.some((path) => path.startsWith('doc/'))).toBe(false);
    expect(lookups).toHaveLength(new Set(lookups).size);
    expect(report.findings.some((f) => f.file === 'lint/child.yml' && f.rule === 'config/lint-weakened')).toBe(true);
  });

  it('compares newly added SwiftLint narrowing and baselines', async () => {
    const r = await repo({ 'Sources/.swiftlint.yml': 'opt_in_rules: [empty_count]\n' }).write({
      'Sources/.swiftlint.yml': 'only_rules: [empty_count]\nbaseline: lint-baseline.json\n',
    }).check();
    expect(rules(r)).toHaveLength(3);
  });

  it('reads a changed SwiftLint child config even when the parent is unchanged', async () => {
    const parent = 'child_config: child.yml\n';
    const r = await repo({ '.swiftlint.yml': parent, 'child.yml': 'strict: true\n' }).write({ 'child.yml': 'strict: false\n' }).check();
    expect(rules(r)).toContain('config/lint-weakened');
  });

  it('compares selected whitelist narrowing and test-plan configuration retries', async () => {
    const scheme = `<Scheme><TestAction><Testables><TestableReference skipped="NO" useTestSelectionWhitelist="YES"><BuildableReference BlueprintName="Tests"/><SelectedTests><Test Identifier="A/testA()"/><Test Identifier="A/testB()"/></SelectedTests></TestableReference></Testables><TestPlanReference reference="Old.xctestplan" default="YES"/></TestAction></Scheme>`;
    const after = scheme.replace('A/testB()', 'A/testC()').replace('Old.xctestplan', 'New.xctestplan');
    const p = await repo({ 'App.xcscheme': scheme }).write({ 'App.xcscheme': after }).check();
    expect(rules(p)).toContain('config/test-config-weakened');
    const plan = JSON.stringify({ configurations: [{ options: { testRepetitionMode: 'retryOnFailure' } }], testTargets: [] });
    const planBase = JSON.stringify({ configurations: [{}], testTargets: [] });
    const retry = await repo({ 'App.xctestplan': planBase }).write({ 'App.xctestplan': plan }).check();
    expect(rules(retry)).toEqual(['config/test-config-weakened']);
  });

  it('compares SwiftPM test target source restrictions', async () => {
    const before = `// swift-tools-version:6.0\nimport PackageDescription\nlet package = Package(name: "P", targets: [.testTarget(name: "Tests", dependencies: ["P"])])\n`;
    const after = before.replace('dependencies: ["P"]', 'dependencies: ["P"], exclude: ["Slow.swift"], sources: ["Fast.swift"], path: "Tests"');
    const report = await repo({ 'Package.swift': before }).write({ 'Package.swift': after }).check();
    expect(rules(report)).toContain('config/test-config-weakened');
  });

  it('resolves nested Dart options and nested dart_test skips', async () => {
    const parent = 'include: package:lints/core.yaml\nlinter:\n  rules:\n    avoid_print: true\n';
    const r = await repo({ 'analysis_options.yaml': parent, 'dart_test.yaml': 'presets:\n  ci:\n    on_os:\n      windows:\n        skip: true\n' }).write({
      'packages/app/analysis_options.yaml': 'linter:\n  rules:\n    avoid_print: false\n',
      'dart_test.yaml': 'presets:\n  ci:\n    on_os:\n      windows:\n        skip: false\n    on_platform:\n      vm:\n        skip: true\n',
    }).check();
    expect(rules(r)).toContain('config/lint-weakened');
    expect(rules(r)).toContain('config/test-config-weakened');
  });

  it('uses resolvable local Dart includes without trusting an unresolved package', async () => {
    const before = 'include: package:lints/recommended.yaml\nlinter:\n  rules:\n    avoid_print: true\n';
    const local = 'linter:\n  rules:\n    avoid_print: false\n';
    const weakened = await repo({ 'analysis_options.yaml': before }).write({
      'analysis_options.yaml': 'include: local.yaml\n',
      'local.yaml': local,
    }).check();
    expect(rules(weakened)).toContain('config/lint-weakened');
    const unresolved = await repo({ 'analysis_options.yaml': before }).write({
      'analysis_options.yaml': 'include:\n  - package:lints/recommended.yaml\n  - package:third_party/unknown.yaml\n',
    }).check();
    expect(rules(unresolved)).toEqual([]);
  });

  it('caps per-entry Dart config drafts while retaining line locations', async () => {
    const many = Array.from({ length: 600 }, (_, i) => `    - lib/legacy-${i}.dart`).join('\n');
    const report = await repo({ 'analysis_options.yaml': 'analyzer:\n  exclude: []\n' }).write({
      'analysis_options.yaml': `analyzer:\n  exclude:\n${many}\n`,
    }).check();
    expect(report.findings.filter((f) => f.rule === 'config/typecheck-loosened')).toHaveLength(256);
    expect(report.findings[0]?.line).toBeGreaterThan(1);
  });
});

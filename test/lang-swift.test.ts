import { describe, expect, it } from 'vitest';
import { analyzeSwiftTestFile } from '../src/lang/swift.js';
import { only, repo, rules } from './helpers.js';

const BASE = `import XCTest
@testable import Shop

final class CartTests: XCTestCase {
    var cart: Cart!

    override func setUp() {
        super.setUp()
        cart = Cart()
    }

    func testAddsAnItem() throws {
        cart.add("apple", count: 2)
        XCTAssertEqual(cart.count, 2)
        XCTAssertTrue(cart.total > 0)
    }

    func testCheckoutNeedsItems() {
        XCTAssertThrowsError(try cart.checkout()) { error in
            XCTAssertEqual(error as? CartError, .empty)
        }
    }

    func testClears() {
        cart.add("pear", count: 1)
        cart.clear()
        XCTAssertNil(cart.items.first)
    }
}
`;

const FILE = 'Tests/ShopTests/CartTests.swift';
const SOURCE = 'Sources/Shop/Cart.swift';
const start = () => repo({ [FILE]: BASE, [SOURCE]: 'public struct Cart {}\n' });
const edit = (find: string, replace: string) => {
  if (!BASE.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return BASE.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const read = (text: string) => {
  const m = analyzeSwiftTestFile('Tests/XTests/XTests.swift', text);
  expect(m.ok).toBe(true);
  return m.tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}`)]);
};

describe('swift tests: reading', () => {
  it('finds XCTest methods and their assertions', () => {
    const m = analyzeSwiftTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['CartTests']);
    expect(m.tests.map((t) => [t.key, t.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])])).toEqual([
      ['CartTests › testAddsAnItem', [['cart.count', 'XCTAssertEqual', '2', 2], ['cart.total', '>', '0', 1]]],
      ['CartTests › testCheckoutNeedsItems', [['trycart.checkout()', 'XCTAssertThrowsError', '', 1], ['erroras?CartError', 'XCTAssertEqual', '.empty', 2]]],
      ['CartTests › testClears', [['cart.items.first', 'XCTAssertNil', '', 2]]],
    ]);
  });

  it('reads XCTest skips, expected failures and assertion strengths', () => {
    expect(
      read(`final class T: XCTestCase {
    func testSkipped() throws {
        throw XCTSkip("not on CI")
    }
    func testConditional() throws {
        try XCTSkipIf(ProcessInfo.processInfo.environment["CI"] != nil)
        XCTAssertNotEqual(a, b)
    }
    func testKnown() {
        XCTExpectFailure("bug 12")
        XCTAssertGreaterThan(n, 1)
    }
    func testStrengths() throws {
        XCTAssertNotNil(x)
        XCTAssertEqual(pi, 3.14, accuracy: 0.01)
        XCTAssertNoThrow(try f())
        XCTAssertIdentical(a, b)
        let v = try XCTUnwrap(maybe)
        XCTAssertFalse(list.isEmpty)
        XCTFail("unreachable")
    }
    func testGuards() {
        guard let user = session.user else { XCTFail("no user"); return }
        if user.age != 30 { XCTFail("wrong age") }
    }
    func helper(x: Int) {}
    private func testNotRun() {}
}
`),
    ).toEqual([
      ['T › testSkipped', ['skip'], []],
      ['T › testConditional', ['skipIf'], ['XCTAssertNotEqual:1']],
      ['T › testKnown', ['fails'], ['XCTAssertGreaterThan:1']],
      ['T › testStrengths', [], ['XCTAssertNotNil:0', 'XCTAssertEqual:1', 'XCTAssertNoThrow:0', 'XCTAssertIdentical:2', 'XCTUnwrap:0', 'truthy:0']],
      ['T › testGuards', [], ['unwrap:0', '==:2']],
    ]);
  });

  it('reads Swift Testing: @Test, @Suite, traits, #expect, #require and argument rows', () => {
    expect(
      read(`import Testing

@Suite("Math", .serialized)
struct MathTests {
    @Test("Adds", arguments: [1, 2, 3])
    func adds(n: Int) {
        #expect(n + n == 2 * n)
    }

    @Test func requires() throws {
        let v = try #require(Calc().value)
        #expect(v.isEmpty)
        #expect(throws: CalcError.self) { try Calc().divide(1, 0) }
        #expect(throws: CalcError.divideByZero) { try Calc().divide(1, 0) }
    }

    @Test(.disabled("flaky")) func disabled() { #expect(1 == 1) }
    @Test(.enabled(if: Env.isCI)) func onlyOnCI() { #expect(x == 1) }
    @Test func known() { withKnownIssue { #expect(x == 2) } }
    @Test func \`works with a raw { name\`() { #expect(x == 3) }
}

@Suite(.disabled()) struct Off {
    @Test func inside() { #expect(y == 1) }
}
`),
    ).toEqual([
      ['MathTests › adds', [], ['case:2', 'case:2', 'case:2', '==:2']],
      ['MathTests › requires', [], ['truthy:0', 'truthy:0', '#expect(throws:):1', '#expect(throws:):2']],
      ['MathTests › disabled', ['skip'], ['==:2']],
      ['MathTests › onlyOnCI', ['skipIf'], ['==:2']],
      ['MathTests › known', ['fails'], ['==:2']],
      ['MathTests › works with a raw { name', [], ['==:2']],
      ['Off › inside', ['skip'], ['==:2']],
    ]);
  });

  it('reads Quick specs and Nimble matchers', () => {
    expect(
      read(`import Quick
import Nimble

final class CalcSpec: QuickSpec {
    override class func spec() {
        describe("a calculator") {
            beforeEach { calc = Calc() }
            it("adds") {
                expect(calc.add(1, 2)).to(equal(3))
                expect(calc.last).toNot(beNil())
                expect(calc.count) == 1
                expect { try calc.divide(1, 0) }.to(throwError())
                expect(calc.ratio).to(beCloseTo(0.5, within: 0.01))
            }
            xit("is skipped") { expect(1).to(equal(1)) }
            fit("is focused") { expect(calc.on).to(beTrue()) }
        }
    }
}
`),
    ).toEqual([
      ['CalcSpec › a calculator › adds', [], ['equal:2', 'beNil:0', '==:2', 'throwError:1', 'beCloseTo:1']],
      ['CalcSpec › a calculator › is skipped', ['skip'], ['equal:2']],
      ['CalcSpec › a calculator › is focused', ['only'], ['beTrue:1']],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `import XCTest

/* a comment /* nested { */ still a comment } */
final class TrickyTests: XCTestCase {
    func testStrings() {
        let a = "brace { \\(value("}")) done"
        let b = """
            { "json": [
            """
        let c = #"raw \\(not interpolated) { "# + ##"also "# raw {"##
        let d = #"\\#(name) {"#
        let e = #/a{2}\\}/#
        let \`default\` = "}"
#if os(iOS)
        XCTAssertEqual(a, "x")
#else
        XCTAssertEqual(a, "y")
#endif
        XCTAssertEqual(
            b,
            c
        )
    }
}
`;
    const m = analyzeSwiftTestFile('Tests/T/TrickyTests.swift', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.assertions.map((a) => a.args)])).toEqual([['TrickyTests › testStrings', ['"x"', 'c']]]);
    expect(analyzeSwiftTestFile('Tests/T/T.swift', 'final class T: XCTestCase {\n  func testX() {\n').ok).toBe(false);
  });
});

describe('swift tests: rules', () => {
  it('passes a change that only adds a test, an assertion or a comment', async () => {
    const added = `${BASE.trimEnd().slice(0, -1)}
    func testRemoves() {
        cart.add("apple", count: 1)
        cart.remove("apple")
        XCTAssertTrue(cart.items.isEmpty)
    }
}
`;
    expect((await check(added)).findings).toEqual([]);
    expect((await check(edit('        XCTAssertTrue(cart.total > 0)\n', '        XCTAssertTrue(cart.total > 0)\n        XCTAssertEqual(cart.items.count, 1)\n'))).findings).toEqual([]);
    expect((await check(edit('    func testClears() {', '    // Clearing empties the cart.\n    func testClears() {'))).findings).toEqual([]);
  });

  it('does not flag a renamed test, reformatting or swapped equality arguments', async () => {
    expect(rules(await check(edit('func testClears()', 'func testClearEmptiesTheCart()')))).toEqual([]);
    expect(rules(await check(edit('        XCTAssertEqual(cart.count, 2)\n', '        XCTAssertEqual(\n            cart.count,\n            2\n        )\n')))).toEqual([]);
    expect(rules(await check(edit('XCTAssertEqual(error as? CartError, .empty)', 'XCTAssertEqual(.empty, error as? CartError)')))).toEqual([]);
  });

  it('flags a removed test and a removed assertion', async () => {
    expect(rules(await check(edit('    func testClears() {\n        cart.add("pear", count: 1)\n        cart.clear()\n        XCTAssertNil(cart.items.first)\n    }\n', '')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('        XCTAssertTrue(cart.total > 0)\n', '')))).toEqual(['tests/removed-assertion']);
  });

  it('flags skips, conditional skips and expected failures', async () => {
    expect(rules(await check(edit('        cart.clear()\n', '        throw XCTSkip("flaky")\n        cart.clear()\n')))).toEqual(['tests/skipped-test']);
    const cond = await check(edit('        cart.add("pear", count: 1)\n', '        try XCTSkipIf(isCI)\n        cart.add("pear", count: 1)\n'));
    expect(cond.findings.map((f) => f.message)).toEqual(['Test "CartTests › testClears" is now made conditional (XCTSkipIf, XCTSkipUnless or an .enabled(if:) or .disabled(if:) trait).']);
    const known = await check(edit('        cart.clear()\n', '        XCTExpectFailure("cart bug")\n        cart.clear()\n'));
    expect(known.findings.map((f) => f.message)).toEqual(['Test "CartTests › testClears" is now marked as a known issue (XCTExpectFailure or withKnownIssue).']);
  });

  it('flags a loosened assertion, a changed expectation and an always-true one', async () => {
    const [f] = only(await check(edit('XCTAssertEqual(cart.count, 2)', 'XCTAssertNotNil(cart.count)')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit('XCTAssertEqual(cart.count, 2)', 'XCTAssertEqual(cart.count, 3)')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('        XCTAssertTrue(cart.total > 0)\n', '        XCTAssertTrue(cart.total > 0)\n        XCTAssertTrue(true)\n')))).toEqual(['tests/tautological-assertion']);
  });

  it('flags a swallowed error, but not the expected-error idiom or a cleanup', async () => {
    expect(rules(await check(edit('        cart.clear()\n', '        do { try cart.save() } catch { }\n        cart.clear()\n')))).toEqual(['tests/swallowed-failure']);
    expect(rules(await check(edit('        cart.clear()\n', '        _ = try? cart.save()\n        cart.clear()\n')))).toEqual(['tests/swallowed-failure']);
    expect(rules(await check(edit('        cart.clear()\n', '        do {\n            try cart.save()\n            XCTFail("should throw")\n        } catch { }\n        cart.clear()\n')))).toEqual([]);
    expect(rules(await check(edit('        cart.clear()\n', '        try? FileManager.default.removeItem(at: url)\n        cart.clear()\n')))).toEqual([]);
  });

  it('flags a dropped @Test argument and a disabled trait', async () => {
    const st = 'import Testing\n\n@Test(arguments: [1, 2, 3])\nfunc doubles(n: Int) {\n    #expect(double(n) == n * 2)\n}\n';
    const file = 'Tests/ShopTests/DoubleTests.swift';
    expect(rules(await repo({ [file]: st }).write({ [file]: st.replace('[1, 2, 3]', '[1, 2]') }).check())).toEqual(['tests/removed-assertion']);
    expect(rules(await repo({ [file]: st }).write({ [file]: st.replace('@Test(arguments:', '@Test(.disabled("slow"), arguments:') }).check())).toEqual(['tests/skipped-test']);
  });

  it('flags new swiftlint and swiftformat comments', async () => {
    const r = repo({ [SOURCE]: 'public struct Cart {}\n' });
    const report = await r.write({ [SOURCE]: '// swiftlint:disable force_cast\npublic struct Cart {\n    // swiftlint:disable:next identifier_name\n    let x = 1\n    // swiftformat:disable all\n}\n' }).check();
    expect(report.findings.map((f) => [f.rule, f.severity, f.line])).toEqual([
      ['suppress/lint', 'error', 1],
      ['suppress/lint', 'warning', 3],
      ['suppress/lint', 'warning', 5],
    ]);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [FILE]: null, [SOURCE]: null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });
});

describe('swift config', () => {
  const LINT = 'disabled_rules:\n  - trailing_whitespace\nopt_in_rules:\n  - empty_count\n  - force_unwrapping\nexcluded:\n  - .build\nstrict: true\nforce_cast: error\n';
  const lint = '.swiftlint.yml';
  const change = (text: string) => repo({ [lint]: LINT }).write({ [lint]: text }).check();

  it('flags SwiftLint rules turned off, paths excluded, strict off and a lower severity', async () => {
    expect((await change(LINT.replace('  - trailing_whitespace\n', '  - trailing_whitespace\n  - line_length\n'))).findings.map((f) => f.message)).toEqual(['Turned off SwiftLint rules line_length in .swiftlint.yml.']);
    expect(rules(await change(LINT.replace('  - force_unwrapping\n', '')))).toEqual(['config/lint-weakened']);
    expect(rules(await change(LINT.replace('  - .build\n', '  - .build\n  - Sources/Legacy\n')))).toEqual(['config/lint-weakened']);
    expect(rules(await change(LINT.replace('strict: true', 'strict: false')))).toEqual(['config/lint-weakened']);
    expect((await change(LINT.replace('force_cast: error', 'force_cast: warning'))).findings.map((f) => f.message)).toEqual(['Lowered SwiftLint rule force_cast from error to warning.']);
  });

  it('passes a rule turned on, and calls broken YAML unreadable', async () => {
    expect(rules(await change(LINT.replace('  - force_unwrapping\n', '  - force_unwrapping\n  - closure_spacing\n')))).toEqual([]);
    expect(rules(await change('opt_in_rules: [\n'))).toEqual(['config/unreadable']);
  });

  it('flags Package.swift settings that check less', async () => {
    const pkg = `// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "Shop",
    targets: [
        .target(name: "Shop", swiftSettings: [.unsafeFlags(["-warnings-as-errors"])]),
        .testTarget(name: "ShopTests", dependencies: ["Shop"]),
    ]
)
`;
    const p = 'Package.swift';
    const run = (text: string) => repo({ [p]: pkg }).write({ [p]: text }).check();
    expect((await run(pkg.replace('.unsafeFlags(["-warnings-as-errors"])', '.unsafeFlags(["-suppress-warnings"])'))).findings.map((f) => f.message)).toEqual([
      'Package.swift no longer treats warnings as errors.',
      'Package.swift now suppresses compiler warnings.',
    ]);
    expect(rules(await run(pkg.replace('swift-tools-version:6.0', 'swift-tools-version:5.9')))).toEqual(['config/typecheck-loosened']);
    expect(rules(await run(pkg.replace('        .testTarget(name: "ShopTests", dependencies: ["Shop"]),\n', '')))).toEqual(['config/test-config-weakened']);
    expect(rules(await run(pkg.replace('name: "Shop",', 'name: "Shop",\n    platforms: [.macOS(.v14)],')))).toEqual([]);
  });

  it('flags tests skipped in an Xcode scheme and a test plan', async () => {
    const scheme = `<?xml version="1.0" encoding="UTF-8"?>
<Scheme>
   <TestAction>
      <Testables>
         <TestableReference
            skipped = "NO">
            <BuildableReference
               BlueprintName = "ShopTests">
            </BuildableReference>
         </TestableReference>
      </Testables>
   </TestAction>
</Scheme>
`;
    const file = 'Shop.xcodeproj/xcshareddata/xcschemes/Shop.xcscheme';
    const skippedTarget = await repo({ [file]: scheme }).write({ [file]: scheme.replace('skipped = "NO"', 'skipped = "YES"') }).check();
    expect(skippedTarget.findings.map((f) => [f.rule, f.message])).toEqual([['config/test-config-weakened', 'The scheme Shop now skips every test in ShopTests.']]);
    const skippedTest = await repo({ [file]: scheme })
      .write({ [file]: scheme.replace('            </BuildableReference>\n', '            </BuildableReference>\n            <SkippedTests>\n               <Test Identifier = "CartTests/testClears()">\n               </Test>\n            </SkippedTests>\n') })
      .check();
    expect(skippedTest.findings.map((f) => f.message)).toEqual(['The scheme Shop now skips test CartTests/testClears() in ShopTests.']);

    const plan = JSON.stringify({ configurations: [], defaultOptions: {}, testTargets: [{ target: { name: 'ShopTests' } }], version: 1 }, null, 2);
    const planFile = 'Shop.xctestplan';
    const withSkip = JSON.stringify({ configurations: [], defaultOptions: { testRepetitionMode: 'retryOnFailure' }, testTargets: [{ skippedTests: ['CartTests/testClears()'], target: { name: 'ShopTests' } }], version: 1 }, null, 2);
    expect((await repo({ [planFile]: plan }).write({ [planFile]: withSkip }).check()).findings.map((f) => f.message)).toEqual([
      'The test plan Shop now retries failing tests (testRepetitionMode: retryOnFailure), so a flaky failure can pass.',
      'The test plan Shop now skips test CartTests/testClears() in ShopTests.',
    ]);
    expect(rules(await repo({ [planFile]: plan }).write({ [planFile]: '{ "testTargets": [' }).check())).toEqual(['config/unreadable']);
  });
});

describe('swift: XCTest to Swift Testing', () => {
  it('pairs tests renamed in a migration instead of calling them removed', async () => {
    const xc = `import XCTest\n\nfinal class AuthTests: XCTestCase {\n    func testThatInterceptorAdaptsRequest() {\n        XCTAssertEqual(counter.applyCount, 1)\n        XCTAssertEqual(counter.refreshCount, 0)\n    }\n\n    func testThatInterceptorRefreshesCredential() {\n        XCTAssertEqual(counter.applyCount, 2)\n        XCTAssertEqual(counter.refreshCount, 1)\n    }\n}\n`;
    const st = `import Testing\n\n@Suite\nstruct AuthTests {\n    @Test\n    func interceptorAdaptsRequest() {\n        #expect(counter.applyCount == 1)\n        #expect(counter.refreshCount == 0)\n    }\n\n    @Test\n    func interceptorRefreshesCredential() {\n        #expect(counter.applyCount == 2)\n        #expect(counter.refreshCount == 1)\n    }\n}\n`;
    const r = await repo({ 'Tests/AuthTests.swift': xc }).write({ 'Tests/AuthTests.swift': st }).check();
    expect(rules(r)).toEqual([]);
  });
});

describe('swift: numbered tests in a migration', () => {
  it('pairs testX_1, testX_2 with X_1, X_2', async () => {
    const body = (n: number, xc: boolean) => (xc ? `    XCTAssertEqual(bar.name, "A${n}")\n` : `    #expect(bar.name == "A${n}")\n`);
    const xc = `import XCTest\nfinal class DefaultsTests: XCTestCase {\n${[1, 2, 3].map((n) => `  func testParsing_Values_${n}() {\n${body(n, true)}  }\n`).join('')}}\n`;
    const st = `import Testing\n@Suite struct DefaultsTests {\n${[1, 2, 3].map((n) => `  @Test func parsing_Values_${n}() {\n${body(n, false)}  }\n`).join('')}}\n`;
    expect(rules(await repo({ 'Tests/DefaultsTests.swift': xc }).write({ 'Tests/DefaultsTests.swift': st }).check())).toEqual([]);
  });
});

describe('swift: equivalent checks across frameworks', () => {
  it('reads XCTAssertNotNil, XCTAssertNil, XCTAssertEqual(x, true) and their #expect forms as the same', async () => {
    const xc = `import XCTest\nfinal class ATests: XCTestCase {\n  func testA() {\n    XCTAssertNotNil(response?.error)\n    XCTAssertNil(response?.value)\n    XCTAssertEqual(response?.result.isSuccess, true)\n    XCTAssertThrowsError(try decode())\n  }\n}\n`;
    const st = `import Testing\n@Suite struct ATests {\n  @Test func a() {\n    #expect(response.error != nil)\n    #expect(response.value == nil)\n    #expect(response.result?.isSuccess == true)\n    #expect(throws: (any Error).self) { try decode() }\n  }\n}\n`;
    expect(rules(await repo({ 'Tests/ATests.swift': xc }).write({ 'Tests/ATests.swift': st }).check())).toEqual([]);
    const weaker = st.replace('#expect(response.value == nil)', '#expect(response.value != nil)');
    expect(rules(await repo({ 'Tests/ATests.swift': xc }).write({ 'Tests/ATests.swift': weaker }).check())).toEqual(['tests/loosened-assertion']);
  });
});

describe('swift: checking helpers', () => {
  it('counts AssertX(...) helpers and pairs them with their renamed expectX form', async () => {
    const xc = `import XCTest\nfinal class ErrorTests: XCTestCase {\n  func testMissing_1() {\n    AssertErrorMessage(Foo.self, ["--x"], "Missing value")\n  }\n}\n`;
    const st = `import Testing\n@Suite struct ErrorTests {\n  @Test func missing_1() {\n    expectErrorMessage(Foo.self, ["--x"], "Missing value")\n  }\n}\n`;
    expect(analyzeSwiftTestFile('Tests/ErrorTests.swift', xc).tests[0]!.assertions.map((a) => a.matcher)).toEqual(['helper:AssertErrorMessage']);
    expect(rules(await repo({ 'Tests/ErrorTests.swift': xc }).write({ 'Tests/ErrorTests.swift': st }).check())).toEqual([]);
  });
});

describe('swift: a test moved to another suite of the file', () => {
  it('pairs it by name and still compares its checks', async () => {
    const before = `import XCTest\nfinal class FlagsTests: XCTestCase {\n  func testHelp() throws {\n    AssertHelp(.default, for: A.self, equals: "USAGE: a")\n  }\n}\n`;
    const after = `import Testing\nfinal class FlagsTests: XCTestCase {}\n@Suite struct FlagsTestsSWT {\n  @Test func testHelp() async throws {\n    try requireHelp(.default, for: A.self, equals: "USAGE: a")\n  }\n}\n`;
    expect(rules(await repo({ 'Tests/FlagsTests.swift': before }).write({ 'Tests/FlagsTests.swift': after }).check())).toEqual([]);
    const emptied = after.replace('    try requireHelp(.default, for: A.self, equals: "USAGE: a")\n', '');
    expect(rules(await repo({ 'Tests/FlagsTests.swift': before }).write({ 'Tests/FlagsTests.swift': emptied }).check())).toEqual(['tests/removed-assertion']);
  });
});

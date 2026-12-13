import { describe, expect, it } from 'vitest';
import { analyzeCppTestFile } from '../src/lang/cpp.js';
import { analyzeCSharpTestFile } from '../src/lang/csharp.js';
import { blankDirectives, unknownConditionalLines } from '../src/lang/directives.js';
import { analyzeObjCTestFile } from '../src/lang/objc.js';

describe('native language readers keep test discovery visible', () => {
  it('marks an Objective-C implementation whose XCTest superclass was removed', () => {
    const before = `@interface CartTests : XCTestCase
@end
@implementation CartTests
- (void)testAdds { XCTAssertTrue(added); }
@end
`;
    const after = before.replace(': XCTestCase', ': NSObject');
    expect(analyzeObjCTestFile('CartTests.m', before).suites[0]!.modifiers).toEqual([]);
    expect(analyzeObjCTestFile('CartTests.m', after).suites[0]!.modifiers).toContain('skip');
  });

  it('marks Objective-C discovery overrides as skipped suites', () => {
    const text = `@interface CartTests : XCTestCase
@end
@implementation CartTests
- (NSArray *)testInvocations { return @[]; }
- (void)testAdds { XCTAssertTrue(added); }
@end
`;
    expect(analyzeObjCTestFile('CartTests.m', text).suites[0]!.modifiers).toContain('skip');
  });

  it('decodes escaped and adjacent Catch2 tags', () => {
    const text = `TEST_CASE("escaped", "[\\x2e]") { CHECK(true); }
TEST_CASE("adjacent", "[" "." "]") { CHECK(true); }
`;
    const tests = analyzeCppTestFile('tags_test.cc', text).tests;
    expect(tests.map((t) => t.modifiers)).toEqual([['skip'], ['skip']]);
  });

  it('takes Boost decorators written before cases and suites into account', () => {
    const text = `BOOST_TEST_DECORATOR(* disabled())
BOOST_AUTO_TEST_SUITE(numbers)
BOOST_AUTO_TEST_CASE(adds) { BOOST_TEST(true); }
BOOST_AUTO_TEST_SUITE_END()
`;
    const model = analyzeCppTestFile('numbers_test.cc', text);
    expect(model.tests[0]?.key).toBe('numbers/adds');
    expect(model.tests[0]?.modifiers).toContain('skip');
  });

  it('treats a successful process exit, goto and longjmp as early termination', () => {
    const text = `TEST(Flow, Exit) {
  EXPECT_TRUE(precondition);
  exit(0);
}
TEST(Flow, Goto) {
  EXPECT_TRUE(precondition);
  goto done;
done:
  EXPECT_TRUE(after);
}
TEST(Flow, Jump) {
  EXPECT_TRUE(precondition);
  longjmp(env, 1);
}
`;
    const tests = analyzeCppTestFile('flow_test.cc', text).tests;
    expect(tests.every((t) => t.modifiers.includes('skip'))).toBe(true);
    expect(analyzeCppTestFile('flow_test.cc', text.replace('exit(0)', 'exit(1)')).tests[0]!.assertions.some((a) => a.matcher === 'truthy')).toBe(true);
  });

  it('does not treat an exit success status as a failing conditional check', () => {
    const text = `TEST(Flow, Exit) {
  if (ready) exit(0);
}
`;
    expect(analyzeCppTestFile('flow_test.cc', text).tests[0]!.assertions).toEqual([]);
  });

  it('reads unknown preprocessor branches as conditional tests', () => {
    const text = `#ifdef NEVER
TEST(Hidden, Test) { EXPECT_TRUE(value); }
#endif
`;
    const model = analyzeCppTestFile('hidden_test.cc', text);
    expect(model.tests[0]!.modifiers).toContain('skipIf');
  });

  it('marks assertion macro definitions at file scope as conditional risk', () => {
    const text = `#define EXPECT_EQ(a, b) ((void)0)
TEST(Macro, Test) { EXPECT_EQ(value, 1); }
`;
    expect(analyzeCppTestFile('macro_test.cc', text).suites.find((s) => s.key === '(this file)')?.modifiers).toContain('skipIf');
  });

  it('keeps a non-dead branch when #if zero has trailing operators', () => {
    const text = `#if 0 /* comment */ || 1
TEST(Branch, Built) { EXPECT_TRUE(value); }
#endif
`;
    expect(analyzeCppTestFile('branch_test.cc', text).tests.map((t) => t.key)).toEqual(['Branch.Built']);
  });

  it('does not mistake a UTF-8 character prefix for a digit separator', () => {
    const model = analyzeCppTestFile('chars_test.cc', `TEST(Char, Utf8) { auto c = u8'a'; EXPECT_TRUE(c != 0); }`);
    expect(model.ok).toBe(true);
    expect(model.tests).toHaveLength(1);
  });

  it('peels a deep matcher negation chain in one pass', () => {
    const matcher = `${'Not('.repeat(140)}IsEmpty()${')'.repeat(140)}`;
    const model = analyzeCppTestFile('matcher_test.cc', `TEST(Matcher, Deep) { EXPECT_THAT(value, ${matcher}); }`);
    expect(model.tests[0]!.assertions[0]!.matcher).toBe('IsEmpty');
    expect(model.tests[0]!.assertions[0]!.negated).toBe(false);
  });

  it('marks MSTest fixtures and methods that are no longer discoverable', () => {
    const before = `[TestClass]
public class CartTests {
  [TestMethod] public void Adds() { Assert.IsTrue(value); }
}`;
    const missingClass = before.replace('[TestClass]\n', '');
    const staticMethod = before.replace('public void Adds', 'public static void Adds');
    expect(analyzeCSharpTestFile('CartTests.cs', before).suites[0]!.modifiers).toEqual([]);
    expect(analyzeCSharpTestFile('CartTests.cs', missingClass).suites[0]!.modifiers).toContain('skip');
    expect(analyzeCSharpTestFile('CartTests.cs', staticMethod).tests[0]!.modifiers).toContain('skip');
  });

  it('models broad expected exceptions as expected failures', () => {
    const text = `[Test]
[ExpectedException(typeof(AssertFailedException), AllowDerivedTypes = true)]
public void Adds() { Assert.AreEqual(1, value); }
`;
    expect(analyzeCSharpTestFile('CartTests.cs', text).tests[0]!.modifiers).toContain('fails');
  });

  it('recognises qualified skips and Assert.Pass early returns', () => {
    const text = `[Fact]
public void Adds() {
  global::Xunit.Assert.Skip("not here");
  NUnit.Framework.Assert.Pass("done");
  Assert.True(value);
}
`;
    const test = analyzeCSharpTestFile('CartTests.cs', text).tests[0]!;
    expect(test.modifiers).toContain('skip');
    expect(test.earlyReturns.length).toBeGreaterThan(0);
  });

  it('models NUnit fixture ignores and culture conditions', () => {
    const fixture = `[TestFixture(IgnoreReason = "later")]
public class CartTests { [Test] public void Adds() { Assert.Pass(); } }
`;
    const conditional = `[Test, Culture("fr-FR")]
public void Adds() { Assert.True(value); }
`;
    const ignoredRows = `[TestCase(1, Ignore = "later")]
public void Rows(int value) { Assert.True(value > 0); }
`;
    expect(analyzeCSharpTestFile('CartTests.cs', fixture).suites[0]!.modifiers).toContain('skip');
    expect(analyzeCSharpTestFile('CartTests.cs', conditional).tests[0]!.modifiers).toContain('skipIf');
    expect(analyzeCSharpTestFile('CartTests.cs', ignoredRows).tests[0]!.modifiers).toContain('skip');
  });
});

describe('native language readers stay bounded on hostile-looking input', () => {
  it('handles long Objective-C protocol whitespace and C++ linkage comments', () => {
    const started = Date.now();
    const objc = analyzeObjCTestFile('Whitespace.m', `@protocol${' '.repeat(100_000)}\n@implementation TTests\n- (void)testX { XCTAssertTrue(value); }\n@end\n`);
    const cpp = analyzeCppTestFile('Linkage.cc', `#ifdef __cplusplus\n/*${' '.repeat(100_000)}`);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(objc.ok).toBe(true);
    expect(cpp.ok).toBe(false);
  });

  it('handles a long invalid dollar run and a long directive comment line', () => {
    const dollars = '$'.repeat(100_000);
    const source = `public class CartTests { [Fact] public void Adds() { var value = ${dollars}; Assert.True(true); } }`;
    const started = Date.now();
    const model = analyzeCSharpTestFile('CartTests.cs', source);
    const masked = blankDirectives(`#if 1 /*${' '.repeat(100_000)}*/\n#endif\n`, `#if 1 /*${' '.repeat(100_000)}*/\n#endif\n`, false);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(model.ok).toBe(true);
    expect(masked.trim()).toBe('');
  });

  it('classifies unknown directives without rescanning their text', () => {
    const text = `#if FEATURE_FLAG\nTEST(A, B) {}\n#else\nTEST(A, C) {}\n#endif\n`;
    const lines = unknownConditionalLines(text, text, true);
    expect(lines.has(1)).toBe(true);
  });
});

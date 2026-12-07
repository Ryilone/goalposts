import { describe, expect, it } from 'vitest';
import { analyzeObjCTestFile } from '../src/lang/objc.js';
import { only, repo, rules } from './helpers.js';

const BASE = `#import <XCTest/XCTest.h>
#import "Cart.h"

#define CHECK_COUNT(c, n) \\
    do { \\
        XCTAssertEqual([c count], n); \\
    } while (0)

@interface CartTests : XCTestCase
@property (nonatomic, strong) Cart *cart;
@end

@implementation CartTests

- (void)setUp {
    [super setUp];
    self.cart = [[Cart alloc] init];
}

#pragma mark - Adding

- (void)testAddsAnItem {
    [self.cart addItem:@"apple" count:2];
    XCTAssertEqual(self.cart.count, 2);
    XCTAssertTrue(self.cart.total > 0, @"total should be positive");
}

- (void)testName
{
    XCTAssertEqualObjects([self.cart name], @"My {cart}");
    XCTAssertNotNil(self.cart.items);
}

- (void)testClears {
    [self.cart clear];
    XCTAssertNil(self.cart.items.firstObject);
}

@end
`;

const FILE = 'ShopTests/CartTests.m';
const SOURCE = 'ShopTests/Cart.m';
const start = () => repo({ [FILE]: BASE, [SOURCE]: '#import "Cart.h"\n\n@implementation Cart\n@end\n' });
const edit = (find: string, replace: string) => {
  if (!BASE.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return BASE.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();

describe('objective-c tests: reading', () => {
  it('finds test methods inside @implementation and their XCTAssert macros', () => {
    const m = analyzeObjCTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['CartTests']);
    expect(m.tests.map((t) => [t.key, t.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])])).toEqual([
      ['CartTests › testAddsAnItem', [['self.cart.count', 'XCTAssertEqual', '2', 2], ['self.cart.total', '>', '0', 1]]],
      ['CartTests › testName', [['[self.cartname]', 'XCTAssertEqualObjects', '@"My{cart}"', 2], ['self.cart.items', 'XCTAssertNotNil', '', 0]]],
      ['CartTests › testClears', [['self.cart.items.firstObject', 'XCTAssertNil', '', 2]]],
    ]);
  });

  it('reads skips, expected failures, predicates and two classes in one file', () => {
    const text = `@implementation ATests
- (void)testSkipped {
    XCTSkip(@"not on CI");
}
- (void)testConditional {
    XCTSkipIf(isCI, @"slow");
    XCTAssertTrue([name isEqualToString:@"x"]);
}
- (void)testKnown {
    XCTExpectFailure(@"bug");
    XCTAssertThrows([parser parse:nil]);
}
- (void)testFailsInBranch {
    if (![result isEqual:expected]) {
        XCTFail(@"mismatch");
    }
}
- (void)helperWith:(id)x {
}
@end

@implementation BTests {
    NSString *_name;
}
- (void)testSkipped {
    XCTAssertFalse(NO);
}
@end
`;
    const m = analyzeObjCTestFile('ATests.m', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}${a.tautology ? ':always' : ''}`)])).toEqual([
      ['ATests › testSkipped', ['skip'], []],
      ['ATests › testConditional', ['skipIf'], ['isEqualToString:2']],
      ['ATests › testKnown', ['fails'], ['XCTAssertThrows:1']],
      ['ATests › testFailsInBranch', [], ['isEqual:2']],
      ['BTests › testSkipped', [], ['truthy:0:always']],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `#import <XCTest/XCTest.h>
#if TARGET_OS_IOS
@implementation TrickyTests
#else
@implementation TrickyTests (Mac)
#endif

- (void)testStrings {
    NSString *a = @"brace { \\" quote";
    char c = '{';
    char q = '\\'';
    NSDictionary *d = @{@"k": @[@1, @2]};
    void (^check)(id) = ^(id x) {
        XCTAssertNotNil(x);
    };
    XCTAssertEqualObjects(a, @"}");
}

@end
`;
    const m = analyzeObjCTestFile('TrickyTests.m', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.assertions.map((a) => a.matcher)])).toEqual([['TrickyTests › testStrings', ['XCTAssertNotNil', 'XCTAssertEqualObjects']]]);
    const mm = 'auto s = R"json({ "a": [ )json";\nint big = 1\'000\'000;\n@implementation XTests\n- (void)testX { if (big > 1\'000) { XCTAssertEqual(big, 1000000); } }\n@end\n';
    expect(analyzeObjCTestFile('XTests.mm', mm).ok).toBe(true);
    expect(analyzeObjCTestFile('XTests.m', '@implementation XTests\n- (void)testX {\n@end\n').ok).toBe(false);
  });
});

describe('objective-c tests: rules', () => {
  it('passes a new test, a new assertion and a comment', async () => {
    const added = edit('    XCTAssertNil(self.cart.items.firstObject);\n}\n\n@end\n', '    XCTAssertNil(self.cart.items.firstObject);\n}\n\n- (void)testRemoves {\n    [self.cart removeAll];\n    XCTAssertEqual(self.cart.count, 0);\n}\n\n@end\n');
    expect(analyzeObjCTestFile(FILE, added).tests.map((t) => t.name)).toEqual(['testAddsAnItem', 'testName', 'testClears', 'testRemoves']);
    expect((await check(added)).findings).toEqual([]);
    expect((await check(edit('    XCTAssertNotNil(self.cart.items);\n', '    XCTAssertNotNil(self.cart.items);\n    XCTAssertEqual(self.cart.items.count, 0);\n'))).findings).toEqual([]);
    expect((await check(edit('- (void)testClears {', '// Clearing empties the cart.\n- (void)testClears {'))).findings).toEqual([]);
  });

  it('flags a removed test, a removed assertion and a loosened one', async () => {
    expect(rules(await check(edit('- (void)testClears {\n    [self.cart clear];\n    XCTAssertNil(self.cart.items.firstObject);\n}\n', '')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('    XCTAssertTrue(self.cart.total > 0, @"total should be positive");\n', '')))).toEqual(['tests/removed-assertion']);
    const [f] = only(await check(edit('XCTAssertEqual(self.cart.count, 2);', 'XCTAssertNotNil(@(self.cart.count));')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
  });

  it('flags a skip, an always-true assertion and a swallowed exception', async () => {
    expect(rules(await check(edit('    [self.cart clear];\n', '    XCTSkip(@"flaky");\n    [self.cart clear];\n')))).toEqual(['tests/skipped-test']);
    expect(rules(await check(edit('    [self.cart clear];\n', '    [self.cart clear];\n    XCTAssertTrue(YES);\n')))).toEqual(['tests/tautological-assertion']);
    expect(rules(await check(edit('    [self.cart clear];\n', '    @try {\n        [self.cart clear];\n    }\n    @catch (NSException *e) {\n    }\n')))).toEqual(['tests/swallowed-failure']);
    expect(rules(await check(edit('    [self.cart clear];\n', '    @try {\n        [self.cart clear];\n        XCTFail(@"should throw");\n    }\n    @catch (NSException *e) {\n    }\n')))).toEqual([]);
  });

  it('flags a new clang diagnostic pragma', async () => {
    const r = repo({ [SOURCE]: '#import "Cart.h"\n\n@implementation Cart\n@end\n' });
    const report = await r.write({ [SOURCE]: '#import "Cart.h"\n\n#pragma clang diagnostic push\n#pragma clang diagnostic ignored "-Wdeprecated-declarations"\n@implementation Cart\n@end\n#pragma clang diagnostic pop\n' }).check();
    expect(report.findings.map((f) => [f.rule, f.line])).toEqual([['suppress/type-check', 4]]);
  });
});

describe('objc: Expecta', () => {
  it('reads expect(x).to.equal(y) and negated matchers', async () => {
    const { analyzeObjCTestFile } = await import('../src/lang/objc.js');
    const text = '@implementation ImageTests\n- (void)testLoad {\n  expect(image).notTo.beNil();\n  expect(size.width).to.equal(100);\n  expect(error).will.beNil();\n  expect(x).toNot.equal(y);\n}\n@end\n';
    const t = analyzeObjCTestFile('ImageTests.m', text).tests[0]!;
    expect(t.assertions.map((a) => `${a.matcher}:${a.strength}`)).toEqual(['beNil:0', 'equal:2', 'beNil:2', 'equal:1']);
  });
});

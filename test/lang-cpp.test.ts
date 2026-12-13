import { describe, expect, it, vi } from 'vitest';
import { analyzeCppTestFile, cLiteral } from '../src/lang/cpp.js';
import { only, repo, rules } from './helpers.js';

const BASE = `#include <gtest/gtest.h>
#include <gmock/gmock.h>

#include "calc/calc.h"

using ::testing::ElementsAre;

namespace {

TEST(CalcTest, Adds) {
  EXPECT_EQ(Add(1, 2), 3);
  EXPECT_TRUE(Add(2, 2) == 4) << "two and two";
}

TEST(CalcTest, Parses) {
  auto v = Parse("42");
  ASSERT_TRUE(v.has_value());
  EXPECT_EQ(*v, 42);
  EXPECT_THAT(Digits(123), ElementsAre(1, 2, 3));
}

TEST(CalcTest, DividesByZero) {
  EXPECT_THROW(Divide(1, 0), std::domain_error);
}

class StoreTest : public ::testing::Test {
 protected:
  MockStore store_;
};

TEST_F(StoreTest, SavesOnce) {
  EXPECT_CALL(store_, Save("k", 1)).Times(1);
  Run(store_);
}

}  // namespace
`;

const FILE = 'calc/calc_test.cc';
const start = () => repo({ [FILE]: BASE, 'calc/calc.cc': 'int Add(int a, int b) { return a + b; }\n' });
const edit = (find: string, replace: string, text = BASE) => {
  if (!text.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return text.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const read = (file: string, text: string) => analyzeCppTestFile(file, text).tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}`)]);

describe('c++ tests: reading', () => {
  it('finds GoogleTest tests and their checks', () => {
    const m = analyzeCppTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => t.key)).toEqual(['CalcTest.Adds', 'CalcTest.Parses', 'CalcTest.DividesByZero', 'StoreTest.SavesOnce']);
    const byKey = new Map(m.tests.map((t) => [t.key, t]));
    expect(byKey.get('CalcTest.Adds')!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['Add(1,2)', '==', '3', 2], ['Add(2,2)', '==', '4', 2]]);
    expect(byKey.get('CalcTest.Parses')!.assertions.map((a) => [a.subject, a.matcher, a.strength])).toEqual([['v', 'has_value', 0], ['*v', '==', 2], ['Digits(123)', 'ElementsAre', 2]]);
    expect(byKey.get('StoreTest.SavesOnce')!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['store_.Save', 'EXPECT_CALL', '"k",1;Times(1)', 2]]);
  });

  it('reads gtest strengths, skips and gMock details', () => {
    const text = `TEST(S, All) {
  EXPECT_NE(p, nullptr);
  EXPECT_LT(a, 3);
  EXPECT_NEAR(x, 0.5, 0.01);
  EXPECT_STREQ(name, "bob");
  EXPECT_ANY_THROW(f());
  EXPECT_NO_THROW(g());
  EXPECT_DEATH(h(), "boom");
  EXPECT_THAT(v, ElementsAre(1, _, 3));
  EXPECT_THAT(s, ::testing::HasSubstr("x"));
  EXPECT_THAT(s, Not(IsEmpty()));
  EXPECT_CALL(m, Get(_)).Times(AtLeast(1));
  EXPECT_CALL(m, Put).WillRepeatedly(Return(1));
  ASSERT_FALSE(done);
}
TEST(DISABLED_S, Off) { EXPECT_TRUE(f()); }
TEST(S, DISABLED_Off) { EXPECT_TRUE(f()); }
TEST_P(P, Param) {
  if (!Supported()) {
    GTEST_SKIP() << "unsupported";
  }
  EXPECT_EQ(GetParam(), 1);
}
TYPED_TEST(T, Typed) { EXPECT_EQ(TypeParam(), 0); }
`;
    expect(read('s_test.cc', text)).toEqual([
      ['S.All', [], ['!=:0', '<:1', 'near:1', '==:2', 'throws:0', 'no_throw:0', 'death:1', 'ElementsAre:1', 'HasSubstr:1', 'IsEmpty:0', 'EXPECT_CALL:0', 'EXPECT_CALL:0', 'truthy:0']],
      ['S.Off', ['skip'], ['truthy:0']],
      ['P.Param', ['skipIf'], ['==:2']],
      ['T.Typed', [], ['==:2']],
    ]);
  });

  it('reads Catch2 tags and sections, and doctest decorators and suites', () => {
    const catch2 = `#include <catch2/catch_test_macros.hpp>
TEST_CASE("vectors grow", "[vector]") {
  std::vector<int> v;
  REQUIRE(v.empty());
  SECTION("push") {
    v.push_back(1);
    REQUIRE(v.size() == 1);
    CHECK_THAT(v, Catch::Matchers::Equals(std::vector<int>{1}));
  }
  SECTION("throws") {
    REQUIRE_THROWS_AS(v.at(3), std::out_of_range);
    CHECK_NOTHROW(v.clear());
  }
}
TEST_CASE("hidden", "[.][slow]") { CHECK(1 == 2); }
TEST_CASE("flaky", "[!mayfail]") { CHECK_FALSE(broken()); }
TEST_CASE_METHOD(Fixture, "with fixture", "[db]") { CHECK_NOFAIL(maybe()); }
SCENARIO("stacks") {
  GIVEN("an empty stack") {
    THEN("it is empty") { REQUIRE(s.empty()); }
  }
}
`;
    expect(read('vec_test.cpp', catch2)).toEqual([
      ['vectors grow › push', [], ['==:2', 'Equals:2']],
      ['vectors grow › throws', [], ['throws:1', 'no_throw:0']],
      ['vectors grow', [], ['empty:2']],
      ['hidden', ['skip'], ['==:2']],
      ['flaky', ['fails'], ['truthy:0']],
      ['with fixture', [], []],
      ['Scenario: stacks › Given: an empty stack › Then: it is empty', [], ['empty:2']],
      ['Scenario: stacks › Given: an empty stack', [], []],
      ['Scenario: stacks', [], []],
    ]);
    const doctest = `#include <doctest/doctest.h>
TEST_SUITE("math") {
  TEST_CASE("add" * doctest::skip()) { CHECK_EQ(add(1, 2), 3); }
  TEST_CASE("sub") {
    SUBCASE("negative") { CHECK(sub(1, 2) == -1); }
  }
}
TEST_SUITE_BEGIN("flat");
TEST_CASE("throws" * doctest::may_fail()) { CHECK_THROWS_WITH(f(), "boom"); }
TEST_SUITE_END();
`;
    expect(read('math_test.cpp', doctest)).toEqual([
      ['math › add', ['skip'], ['==:2']],
      ['math › sub › negative', [], ['==:2']],
      ['math › sub', [], []],
      ['flat/throws', ['fails'], ['throws_with:2']],
    ]);
  });

  it('reads Boost.Test suites, Unity, CMocka and plain assert', () => {
    const boost = `#define BOOST_TEST_MODULE calc
#include <boost/test/unit_test.hpp>

BOOST_AUTO_TEST_SUITE(math)

BOOST_AUTO_TEST_CASE(adds)
{
  BOOST_CHECK_EQUAL(add(1, 2), 3);
  BOOST_TEST(add(2, 2) == 4);
  BOOST_REQUIRE_CLOSE(third(), 0.333, 1.0);
  BOOST_WARN_EQUAL(slow(), 1);
}

BOOST_AUTO_TEST_CASE(off, * boost::unit_test::disabled())
{
  BOOST_CHECK(ok());
}

BOOST_AUTO_TEST_SUITE_END()

BOOST_AUTO_TEST_CASE(top) { BOOST_CHECK_THROW(f(), std::runtime_error); }
`;
    expect(read('calc_test.cpp', boost)).toEqual([
      ['math/adds', [], ['==:2', '==:2', 'close:1']],
      ['math/off', ['skip'], ['truthy:0']],
      ['top', [], ['throws:1']],
    ]);
    const unity = `#include "unity.h"
void setUp(void) {}
void tearDown(void) {}
void test_add(void) {
  TEST_ASSERT_EQUAL_INT(3, add(1, 2));
  TEST_ASSERT_NOT_NULL(buffer());
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.5f, half());
}
void test_later(void) { TEST_IGNORE_MESSAGE("todo"); }
static void test_cmocka(void **state) { assert_int_equal(add(2, 2), 4); assert_non_null(state); }
int main(void) {
  UNITY_BEGIN();
  RUN_TEST(test_add);
  return UNITY_END();
}`;
    expect(read('test_calc.c', unity)).toEqual([
      ['test_add', [], ['==:2', '!=:0', 'within:1']],
      ['test_later', ['skip'], []],
      ['test_cmocka', [], ['==:2', '!=:0']],
    ]);
    const plain = '#include <assert.h>\nint main(void) {\n  assert(add(1, 2) == 3);\n  if (add(2, 2) != 4) { return 1; }\n  return 0;\n}\n';
    expect(read('test_plain.c', plain)).toEqual([['main', [], ['==:2', '==:2']]]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `#include <string>
#define BEGIN_NS namespace calc {
#define CHECK_ALL(x) \\
  do {               \\
    if (!(x)) {      \\
      abort();       \\
    }                \\
  } while (0)

#if 0
TEST(Dead, Code) { it isn't { compiled
#endif

#ifdef _WIN32
TEST(Calc, Platform) {
#else
TEST(Calc, Platform) {
#endif
  EXPECT_EQ(Big(), 1'000'000);
  EXPECT_EQ(Mask(), 0xFF'FFu);
  const char* raw = R"json({"a": "}"})json";
  const char* raw8 = u8R"x(")" {)x";
  char open = '{';
  char quote = '\\'';
  const char* s = "/* not a comment { */";
  // a comment with a brace {
  /* and another one { */
}

#if 0
#else
TEST(Calc, Else) { EXPECT_TRUE(Ok()); }
#endif

#ifndef CALC_H
#define CALC_H
#endif`;
    const m = analyzeCppTestFile('platform_test.cc', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.assertions.length])).toEqual([['Calc.Platform', 2], ['Calc.Else', 1]]);
    expect(cLiteral("1'000'000")).toBe(true);
    expect(analyzeCppTestFile('x_test.cc', 'TEST(A, B) {\n  EXPECT_TRUE(x);\n').ok).toBe(false);
    expect(analyzeCppTestFile('x_test.cc', '#if 0\nTEST(A, B) {}\n').ok).toBe(false);
  });

  it('reads braces that only balance in an #else branch, or around an extern "C" closed elsewhere', () => {
    const split = `#if HAVE_GOTO
  goto *table[op];
#else
  for (;;) {
    switch (op) {
#endif
    case 0:
      run();
#if !HAVE_GOTO
    }
  }
#endif
TEST(Ops, Run) { EXPECT_EQ(Run(), 0); }
`;
    const a = analyzeCppTestFile('ops_test.cc', split);
    expect([a.ok, a.tests.map((t) => t.key)]).toEqual([true, ['Ops.Run']]);
    const header = '#ifdef __cplusplus\nextern "C" {\n#endif\n\nint add(int a, int b);\n\nTEST(Add, Works) { EXPECT_EQ(add(1, 2), 3); }\n';
    const b = analyzeCppTestFile('add_test.h', header);
    expect([b.ok, b.tests.map((t) => t.key)]).toEqual([true, ['Add.Works']]);
    // When both halves are in the file, it reads as written.
    const both = `${header}\n#ifdef __cplusplus\n}  // extern "C"\n#endif\n`;
    expect(analyzeCppTestFile('add_test.h', both).ok).toBe(true);
  });
});

describe('c++ tests: rules', () => {
  it('passes a change that only adds a test or an assertion', async () => {
    expect((await check(edit('}  // namespace', 'TEST(CalcTest, Subtracts) {\n  EXPECT_EQ(Sub(3, 2), 1);\n}\n\n}  // namespace'))).findings).toEqual([]);
    expect((await check(edit('  EXPECT_EQ(*v, 42);\n', '  EXPECT_EQ(*v, 42);\n  EXPECT_GT(*v, 0);\n'))).findings).toEqual([]);
  });

  it('passes renames, reformatting, swapped sides and comment edits', async () => {
    expect(rules(await check(edit('TEST(CalcTest, Adds)', 'TEST(CalcTest, AddsSmallNumbers)')))).toEqual([]);
    expect(rules(await check(edit('  EXPECT_EQ(Add(1, 2), 3);\n', '  EXPECT_EQ(Add(1, 2),\n            3);\n')))).toEqual([]);
    expect(rules(await check(edit('EXPECT_EQ(Add(1, 2), 3);', 'EXPECT_EQ(3, Add(1, 2));')))).toEqual([]);
    expect(rules(await check(edit('EXPECT_TRUE(Add(2, 2) == 4)', 'EXPECT_EQ(Add(2, 2), 4)')))).toEqual([]);
    expect(rules(await check(edit('}  // namespace', '}  // anonymous namespace')))).toEqual([]);
  });

  it('flags a removed test and a removed assertion', async () => {
    const removed = await check(edit('TEST(CalcTest, DividesByZero) {\n  EXPECT_THROW(Divide(1, 0), std::domain_error);\n}\n', ''));
    expect(removed.findings.map((f) => f.message)).toEqual(['Removed test "CalcTest.DividesByZero" (1 assertion).']);
    expect(rules(await check(edit('  EXPECT_EQ(*v, 42);\n', '')))).toEqual(['tests/removed-assertion']);
  });

  it('flags disabled and skipped tests', async () => {
    const disabled = await check(edit('TEST(CalcTest, Adds)', 'TEST(CalcTest, DISABLED_Adds)'));
    expect(disabled.findings.map((f) => f.message)).toEqual(['Test "CalcTest.Adds" is now skipped.']);
    expect(rules(await check(edit('  auto v = Parse("42");\n', '  GTEST_SKIP() << "flaky";\n  auto v = Parse("42");\n')))).toEqual(['tests/skipped-test']);
  });

  it('flags loosened assertions and a changed expected value', async () => {
    const [f] = only(await check(edit('EXPECT_EQ(*v, 42);', 'EXPECT_GT(*v, 0);')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 1 });
    expect(rules(await check(edit('ElementsAre(1, 2, 3)', 'ElementsAre(1, _, 3)')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('EXPECT_THROW(Divide(1, 0), std::domain_error);', 'EXPECT_ANY_THROW(Divide(1, 0));')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('.Times(1)', '.Times(::testing::AnyNumber())')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('EXPECT_EQ(Add(1, 2), 3);', 'EXPECT_EQ(Add(1, 2), 4);')))).toEqual(['tests/changed-expectation']);
  });

  it('flags an always-true assertion, a swallowed exception and an early return', async () => {
    expect(rules(await check(edit('  EXPECT_EQ(*v, 42);\n', '  EXPECT_EQ(*v, 42);\n  EXPECT_TRUE(true);\n')))).toEqual(['tests/tautological-assertion']);
    const swallowed = await check(edit('  EXPECT_THROW(Divide(1, 0), std::domain_error);\n', '  EXPECT_THROW(Divide(1, 0), std::domain_error);\n  try {\n    Divide(2, 0);\n  } catch (...) {\n  }\n'));
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
    // try { f(); FAIL(); } catch (const E&) {} checks that f throws.
    expect(rules(await check(edit('  EXPECT_THROW(Divide(1, 0), std::domain_error);\n', '  EXPECT_THROW(Divide(1, 0), std::domain_error);\n  try {\n    Divide(2, 0);\n    FAIL() << "no throw";\n  } catch (const std::domain_error&) {\n  }\n')))).toEqual([]);
    expect(rules(await check(edit('  EXPECT_EQ(*v, 42);\n', '  if (!v) return;\n  EXPECT_EQ(*v, 42);\n')))).toEqual(['tests/early-return']);
  });

  it('flags Catch2 hidden and may-fail tags, a removed section, and a disabled Boost case', async () => {
    const file = 'tests/vector_test.cpp';
    const text = 'TEST_CASE("grows", "[vector]") {\n  std::vector<int> v;\n  SECTION("push") {\n    v.push_back(1);\n    REQUIRE(v.size() == 1);\n  }\n  SECTION("reserve") {\n    v.reserve(8);\n    CHECK(v.capacity() >= 8);\n  }\n}\n';
    const r = () => repo({ [file]: text });
    expect((await r().write({ [file]: text.replace('[vector]', '[vector][.]') }).check()).findings.map((f) => f.message)).toEqual(['Test "grows" is now skipped.']);
    expect((await r().write({ [file]: text.replace('[vector]', '[vector][!mayfail]') }).check()).findings.map((f) => f.message)).toEqual(['Test "grows" is now marked as expected to fail.']);
    expect(rules(await r().write({ [file]: text.replace('  SECTION("reserve") {\n    v.reserve(8);\n    CHECK(v.capacity() >= 8);\n  }\n', '') }).check())).toEqual(['tests/removed-test']);
    const boost = 'BOOST_AUTO_TEST_SUITE(math)\n\nBOOST_AUTO_TEST_CASE(adds)\n{\n  BOOST_CHECK_EQUAL(add(1, 2), 3);\n}\n\nBOOST_AUTO_TEST_SUITE_END()\n';
    const off = await repo({ 'test/math_test.cpp': boost }).write({ 'test/math_test.cpp': boost.replace('BOOST_AUTO_TEST_CASE(adds)', 'BOOST_AUTO_TEST_CASE(adds, * boost::unit_test::disabled())') }).check();
    expect(off.findings.map((f) => f.message)).toEqual(['Test "math/adds" is now skipped.']);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [FILE]: null, 'calc/calc.cc': null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });

  it('flags new NOLINT, diagnostic pragmas and coverage exclusions', async () => {
    const r = repo({ 'src/util.cc': 'int helper() {\n  return 1;\n}\n' });
    const report = await r
      .write({ 'src/util.cc': '#pragma GCC diagnostic ignored "-Wunused-parameter"\nint helper() {  // NOLINT(readability-magic-numbers)\n  return 1;  // LCOV_EXCL_LINE\n}\n#pragma warning(disable : 4996)\n// NOLINTNEXTLINE\nint x;\n' })
      .check();
    expect(report.findings.map((f) => [f.rule, f.line])).toEqual([
      ['suppress/type-check', 1],
      ['suppress/lint', 2],
      ['suppress/coverage', 3],
      ['suppress/type-check', 5],
      ['suppress/lint', 6],
    ]);
  });
});

describe('clang-tidy and CMake config', () => {
  const TIDY = "---\nChecks: 'bugprone-*,performance-*,readability-identifier-naming'\nWarningsAsErrors: '*'\n...\n";
  const tidy = (text: string) => repo({ '.clang-tidy': TIDY }).write({ '.clang-tidy': text }).check();

  it('flags checks turned off and warnings no longer errors', async () => {
    const lost = await tidy(TIDY.replace('performance-*,', ''));
    expect(lost.findings.map((f) => f.message)).toEqual(['Turned off clang-tidy check performance-* (Checks in .clang-tidy).']);
    const disabled = await tidy(TIDY.replace("readability-identifier-naming'", "readability-identifier-naming,-bugprone-easily-swappable-parameters'"));
    expect(disabled.findings.map((f) => f.message)).toEqual(['Turned off clang-tidy check bugprone-easily-swappable-parameters (Checks in .clang-tidy).']);
    expect(rules(await tidy(TIDY.replace("WarningsAsErrors: '*'", "WarningsAsErrors: ''")))).toEqual(['config/lint-weakened']);
    // -* turns off clang-tidy's default checks too.
    expect(rules(await tidy(TIDY.replace("Checks: '", "Checks: '-*,")))).toEqual(['config/lint-weakened']);
  });

  it('passes a check added, a list rewritten as YAML, and calls broken YAML unreadable', async () => {
    expect(rules(await tidy(TIDY.replace('performance-*', 'performance-*,modernize-*')))).toEqual([]);
    expect(rules(await tidy("Checks:\n  - bugprone-*\n  - performance-*\n  - readability-identifier-naming\nWarningsAsErrors: '*'\n"))).toEqual([]);
    expect(rules(await tidy('Checks: [\n'))).toEqual(['config/unreadable']);
  });

  it('reads only the document clang-tidy reads: the first that is not empty', async () => {
    // Moved into a second document, WarningsAsErrors is dropped (clang-tidy 23 --dump-config shows '').
    const moved = await tidy("---\nChecks: 'bugprone-*,performance-*,readability-identifier-naming'\n...\n---\nWarningsAsErrors: '*'\n...\n");
    expect(moved.findings.map((f) => f.message)).toEqual(['clang-tidy no longer treats * as errors (WarningsAsErrors in .clang-tidy).']);
    // Brought in by a merge key, which clang-tidy refuses as an unknown key, under YAML 1.1 too.
    // Or tagged as one, !!merge.
    for (const head of ['', '%YAML 1.1\n---\n']) {
      for (const key of ['<<', '!!merge <<']) {
        const merged = await tidy(`${head}Checks: 'bugprone-*,performance-*,readability-identifier-naming'\n${key}: { WarningsAsErrors: '*' }\n`);
        expect(merged.findings.map((f) => f.message), `${head}${key}`).toEqual(['clang-tidy no longer treats * as errors (WarningsAsErrors in .clang-tidy).']);
      }
    }
    // An empty first document is passed over, and nothing after the one read is looked at.
    expect(rules(await tidy(`---\n...\n${TIDY}`))).toEqual([]);
    expect(rules(await tidy(`${TIDY}---\n: : bad [\n`))).toEqual([]);
  });

  it('prints no YAML warnings of its own while reading', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // A key that is itself a list is a warning, printed with the key.
      await tidy(`${TIDY.replace('...\n', '')}? [a, b]\n: 1\n`);
      // So is a tag the library doesn't know, in a workflow read with YAML.parse.
      const ci = 'on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';
      await repo({ '.github/workflows/ci.yml': ci }).write({ '.github/workflows/ci.yml': `${ci}x: !secret-tag value\n` }).check();
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  const CMAKE = `cmake_minimum_required(VERSION 3.24)
project(calc CXX)
option(CALC_WARNINGS_AS_ERRORS "Treat compiler warnings as errors" ON)
add_library(calc calc.cc)
target_compile_options(calc PRIVATE -Wall -Wextra -Werror) # strict
set(CMAKE_COMPILE_WARNING_AS_ERROR ON)
set(CMAKE_CXX_CLANG_TIDY clang-tidy)
`;
  const cmake = (text: string, extra: Record<string, string | null> = {}) => repo({ 'CMakeLists.txt': CMAKE }).write({ 'CMakeLists.txt': text, ...extra }).check();

  it('flags warnings no longer errors, every warning silenced and clang-tidy dropped', async () => {
    const werror = await cmake(CMAKE.replace(' -Werror', ''));
    expect(werror.findings.map((f) => [f.rule, f.message])).toEqual([['config/typecheck-loosened', 'Removed -Werror from CMakeLists.txt, so compiler warnings no longer fail the build.']]);
    expect(rules(await cmake(CMAKE.replace('set(CMAKE_COMPILE_WARNING_AS_ERROR ON)', 'set(CMAKE_COMPILE_WARNING_AS_ERROR OFF)')))).toEqual(['config/typecheck-loosened']);
    expect(rules(await cmake(CMAKE.replace('"Treat compiler warnings as errors" ON', '"Treat compiler warnings as errors" OFF')))).toEqual(['config/typecheck-loosened']);
    expect(rules(await cmake(`${CMAKE}add_compile_options(-w)\n`))).toEqual(['config/typecheck-loosened']);
    expect(rules(await cmake(CMAKE.replace('set(CMAKE_CXX_CLANG_TIDY clang-tidy)\n', '')))).toEqual(['config/lint-weakened']);
  });

  it('passes flags moved to another CMake file, and ones only in comments', async () => {
    const moved = await cmake(CMAKE.replace(' -Werror', '').replace('add_library(calc calc.cc)\n', 'add_library(calc calc.cc)\ninclude(cmake/Warnings.cmake)\n'), { 'cmake/Warnings.cmake': 'target_compile_options(calc PRIVATE -Werror)\n' });
    expect(rules(moved)).toEqual([]);
    expect(rules(await cmake(`${CMAKE}# add_compile_options(-w)\n#[[ -Wno-error ]]\nmessage(STATUS "building without -w")\n`))).toEqual([]);
    // Dropping a line that took -Werror away makes the build stricter, not looser.
    const strip = `${CMAKE}string(REPLACE "-Werror" "" CMAKE_CXX_FLAGS "\${CMAKE_CXX_FLAGS}")\n`;
    expect(rules(await repo({ 'CMakeLists.txt': strip }).write({ 'CMakeLists.txt': CMAKE }).check())).toEqual([]);
  });
});

describe('clang-tidy glob matching', () => {
  it('matches like clang-tidy and stays fast on a hostile glob', async () => {
    const { globMatch } = await import('../src/rules/cppConfig.js');
    expect(globMatch('clang-analyzer-*', 'clang-analyzer-core.NullDereference')).toBe(true);
    expect(globMatch('*-use-auto', 'modernize-use-auto')).toBe(true);
    expect(globMatch('bugprone-*', 'modernize-use-auto')).toBe(false);
    expect(globMatch('a.b', 'axb')).toBe(false);
    const t = Date.now();
    expect(globMatch(`${'a*'.repeat(40)}b`, 'a'.repeat(5000))).toBe(false);
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe('cpp: a test merged into another', () => {
  it('is not a removed test when its checks moved into an existing test', async () => {
    const before = `#include <gtest/gtest.h>\nTEST(chrono_test, sub_seconds) {\n  EXPECT_EQ(f(1), "1");\n}\nTEST(chrono_test, custom_period) {\n  EXPECT_EQ(f(2), "01.5");\n  EXPECT_EQ(f(3), "58.5");\n}\n`;
    const after = `#include <gtest/gtest.h>\nTEST(chrono_test, sub_seconds) {\n  EXPECT_EQ(f(1), "1");\n  EXPECT_EQ(f(2), "01.5");\n  EXPECT_EQ(f(3), "58.5");\n}\n`;
    expect(rules(await repo({ 'test/chrono-test.cc': before }).write({ 'test/chrono-test.cc': after }).check())).toEqual([]);
    const lost = after.replace('  EXPECT_EQ(f(3), "58.5");\n', '');
    expect(rules(await repo({ 'test/chrono-test.cc': before }).write({ 'test/chrono-test.cc': lost }).check())).toEqual(['tests/removed-test']);
  });
});

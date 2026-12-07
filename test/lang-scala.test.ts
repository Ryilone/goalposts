import { describe, expect, it } from 'vitest';
import { analyzeScalaTestFile } from '../src/lang/scala.js';
import { only, repo, rules } from './helpers.js';

const BASE = `package calc

import org.scalatest.funsuite.AnyFunSuite
import org.scalatest.matchers.should.Matchers
import org.scalatest.prop.TableDrivenPropertyChecks._

class CalcSuite extends AnyFunSuite with Matchers {
  val calc = new Calc

  test("adds two numbers") {
    assert(calc.add(1, 2) == 3) // a brace in a comment: {
  }

  test("divides") {
    calc.divide(6, 3) shouldBe 2
    val e = intercept[ArithmeticException] {
      calc.divide(1, 0)
    }
    e.getMessage shouldBe "/ by zero"
  }

  test("sums a table") {
    val cases = Table(
      ("a", "b", "sum"),
      (1, 1, 2),
      (2, 3, 5)
    )
    forAll(cases) { (a, b, sum) =>
      calc.add(a, b) shouldBe sum
    }
  }

  test("describes") {
    val label = s"sum: \${calc.add(1, 2)} of \${Map("a" -> "}").size}"
    label should equal ("sum: 3 of 1")
  }
}
`;

const SPEC = `package calc

import org.scalatest.flatspec.AnyFlatSpec
import org.scalatest.matchers.should.Matchers

class CalcSpec extends AnyFlatSpec with Matchers {
  "A calculator" should "add" in {
    new Calc().add(1, 2) shouldBe 3
  }

  it should "keep a history" in {
    new Calc().history should have size 0
  }

  it should "reject null" in {
    an [IllegalArgumentException] should be thrownBy {
      new Calc().record(null)
    }
  }
}
`;

const FILE = 'src/test/scala/calc/CalcSuite.scala';
const SPEC_FILE = 'src/test/scala/calc/CalcSpec.scala';
const SUBJECT = 'src/main/scala/calc/Calc.scala';
const start = () => repo({ [FILE]: BASE, [SPEC_FILE]: SPEC, [SUBJECT]: 'package calc\n\nclass Calc {\n  def add(a: Int, b: Int): Int = a + b\n}\n' });
const edit = (find: string, replace: string, base = BASE) => {
  if (!base.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return base.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const checkSpec = (text: string) => start().write({ [SPEC_FILE]: text }).check();
const facts = (text: string, file = 'XSpec.scala') => analyzeScalaTestFile(file, text).tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}`)]);

describe('scala tests: reading', () => {
  it('finds FunSuite tests, table rows, interpolated strings and ScalaTest matchers', () => {
    const m = analyzeScalaTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(facts(BASE, FILE)).toEqual([
      ['CalcSuite › adds two numbers', [], ['==:2']],
      ['CalcSuite › divides', [], ['shouldBe:2', 'intercept:1', 'shouldBe:2']],
      ['CalcSuite › sums a table', [], ['case:2', 'case:2', 'shouldBe:2']],
      ['CalcSuite › describes', [], ['equal:2']],
    ]);
  });

  it('reads FlatSpec, WordSpec, FreeSpec, FunSpec, munit and specs2', () => {
    expect(facts(SPEC, SPEC_FILE)).toEqual([
      ['CalcSpec › A calculator should add', [], ['shouldBe:2']],
      ['CalcSpec › A calculator should keep a history', [], ['have:2']],
      ['CalcSpec › A calculator should reject null', [], ['thrownBy:1']],
    ]);
    const styles = `class Words extends AnyWordSpec {
  "A Set" when {
    "empty" should {
      "have size 0" in { Set.empty.size shouldBe 0 }
      "fail on head" ignore { Set.empty.head }
    }
  }
}

class Free extends AnyFreeSpec {
  "A Set" - {
    "is empty" in { assert(Set.empty.isEmpty) }
    "is pending" in pending
  }
}

class Fun extends AnyFunSpec {
  describe("A Set") {
    it("has no head") { assertThrows[NoSuchElementException] { Set.empty.head } }
    it("is cancelled") { assume(sys.env.contains("CI")); Set.empty.size shouldBe 0 }
  }
}

class Munit extends munit.FunSuite {
  test("adds") { assertEquals(1 + 1, 2) }
  test("broken".ignore) { assertNoDiff("a", "b") }
  test("known bug".fail) { assertEquals(1, 2) }
  test("focused".only) { assert(true) }
}

class Spec2 extends Specification {
  "A calculator" >> {
    "adds" >> { 1 + 1 must_== 2 }
    "compares" >> { 1 must beEqualTo(1) }
  }
}
`;
    expect(facts(styles)).toEqual([
      ['Words › A Set › empty › have size 0', [], ['shouldBe:2']],
      ['Words › A Set › empty › fail on head', ['skip'], []],
      ['Free › A Set › is empty', [], ['truthy:0']],
      ['Free › A Set › is pending', ['skip'], []],
      ['Fun › A Set › has no head', [], ['assertThrows:1']],
      ['Fun › A Set › is cancelled', ['skipIf'], ['shouldBe:2']],
      ['Munit › adds', [], ['assertEquals:2']],
      ['Munit › broken', ['skip'], ['assertNoDiff:2']],
      ['Munit › known bug', ['fails'], ['assertEquals:2']],
      ['Munit › focused', ['only'], ['truthy:0']],
      ['Spec2 › A calculator › adds', [], ['must_==:2']],
      ['Spec2 › A calculator › compares', [], ['beEqualTo:2']],
    ]);
  });

  it('reads thrownBy without a block and async exception checks', () => {
    const text = `class AsyncSpec extends AsyncFlatSpec with Matchers {
  "An item" should "reject negative quantities" in {
    val thrown = the[IllegalArgumentException] thrownBy Item("apple", -1)
    thrown.getMessage should include("quantity")
  }

  it should "fail on unknown names" in {
    recoverToSucceededIf[NoSuchElementException] {
      Item.lookup("durian")
    }
  }
}
`;
    expect(analyzeScalaTestFile('AsyncSpec.scala', text).tests.map((t) => t.assertions.map((a) => [a.subject, a.matcher, a.strength]))).toEqual([
      [
        ['Item("apple",-1)', 'thrownBy', 1],
        ['thrown.getMessage', 'include', 1],
      ],
      [['Item.lookup("durian")', 'recoverTo', 1]],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `/* a /* nested */ comment with { */
class TrickySuite extends AnyFunSuite {
  val sym = 'sym
  val ch = '{'
  val raw = """ { "not a block" """
  val json = s"""{"a": \${x}, "b": "$$}"}"""

  test("weird \${1}") {
    val f: Int => Int = { x => x + 1 }
    val r = List(1, 2) match {
      case List(a, _) => a
      case _ => 0
    }
    assert(f(r) === 2)
  }
}
`;
    const m = analyzeScalaTestFile('TrickySuite.scala', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.assertions.length])).toEqual([['TrickySuite › weird ${1}', 1]]);
    expect(analyzeScalaTestFile('XSuite.scala', 'class XSuite extends AnyFunSuite {\n  test("x") {\n').ok).toBe(false);
  });
});

describe('scala tests: rules', () => {
  it('passes added tests and assertions, renames, reformatting and swapped sides', async () => {
    expect(rules(await check(edit('  test("describes")', '  test("subtracts") {\n    calc.sub(3, 2) shouldBe 1\n  }\n\n  test("describes")')))).toEqual([]);
    expect(rules(await check(edit('test("divides")', 'test("divides whole numbers")')))).toEqual([]);
    expect(rules(await check(edit('assert(calc.add(1, 2) == 3) // a brace in a comment: {', 'assert(\n      calc.add(1, 2) == 3\n    )')))).toEqual([]);
    expect(rules(await check(edit('assert(calc.add(1, 2) == 3)', 'assert(3 == calc.add(1, 2))')))).toEqual([]);
    expect(rules(await checkSpec(edit('new Calc().add(1, 2) shouldBe 3', 'new Calc().add(1, 2) shouldBe 3\n    new Calc().add(0, 0) shouldBe 0', SPEC)))).toEqual([]);
  });

  it('flags removed tests, assertions and table rows', async () => {
    expect(rules(await check(edit('  test("describes") {\n    val label = s"sum: ${calc.add(1, 2)} of ${Map("a" -> "}").size}"\n    label should equal ("sum: 3 of 1")\n  }\n', '')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('    e.getMessage shouldBe "/ by zero"\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit('      (2, 3, 5)\n', '').replace('(1, 1, 2),', '(1, 1, 2)')))).toEqual(['tests/removed-assertion']);
    expect(rules(await checkSpec(edit('  it should "keep a history" in {\n    new Calc().history should have size 0\n  }\n', '', SPEC)))).toEqual(['tests/removed-test']);
  });

  it('flags ignored, pending and cancelled tests', async () => {
    expect(rules(await check(edit('test("divides")', 'ignore("divides")')))).toEqual(['tests/skipped-test']);
    expect(rules(await checkSpec(edit('"A calculator" should "add" in {', '"A calculator" should "add" ignore {', SPEC)))).toEqual(['tests/skipped-test']);
    expect(rules(await check(edit('    calc.divide(6, 3) shouldBe 2\n', '    pending\n    calc.divide(6, 3) shouldBe 2\n')))).toEqual(['tests/skipped-test']);
    const assumed = await check(edit('    calc.divide(6, 3) shouldBe 2\n', '    assume(isLinux)\n    calc.divide(6, 3) shouldBe 2\n'));
    expect(assumed.findings.map((f) => f.message)).toEqual(['Test "CalcSuite › divides" is now made conditional.']);
  });

  it('flags loosened and changed assertions', async () => {
    const [f] = only(await check(edit('calc.divide(6, 3) shouldBe 2', 'calc.divide(6, 3) should not be null')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit('intercept[ArithmeticException]', 'intercept[Exception]')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('calc.divide(6, 3) shouldBe 2', 'calc.divide(6, 3) shouldBe 3')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('(2, 3, 5)', '(2, 3, 6)')))).toEqual(['tests/changed-expectation']);
  });

  it('flags an always-true assertion and a swallowed failure', async () => {
    expect(rules(await check(edit('    calc.divide(6, 3) shouldBe 2\n', '    calc.divide(6, 3) shouldBe 2\n    assert(true)\n')))).toEqual(['tests/tautological-assertion']);
    const swallowed = await check(edit('    assert(calc.add(1, 2) == 3) // a brace in a comment: {\n', '    try {\n      assert(calc.add(1, 2) == 3)\n    } catch {\n      case e: Throwable => println(e)\n    }\n'));
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
  });

  it('flags new suppressions in Scala sources', async () => {
    const src = 'package calc\n\nclass Calc {\n  def add(a: Int, b: Int): Int = a + b\n}\n';
    const report = await repo({ [SUBJECT]: src })
      .write({ [SUBJECT]: 'package calc\n\n// $COVERAGE-OFF$\nclass Calc {\n  @nowarn("cat=deprecation")\n  def add(a: Int, b: Int): Int = a + b // scalastyle:off\n}\n' })
      .check();
    expect(rules(report)).toEqual(['suppress/coverage', 'suppress/lint', 'suppress/type-check']);
  });
});

describe('sbt config', () => {
  const SBT = `ThisBuild / scalaVersion := "2.13.14"

lazy val root = (project in file("."))
  .settings(
    name := "calc",
    scalacOptions ++= Seq("-deprecation", "-Xfatal-warnings"),
    coverageMinimumStmtTotal := 80,
    coverageFailOnMinimum := true,
    libraryDependencies += "org.scalatest" %% "scalatest" % "3.2.19" % Test
  )
`;
  const change = async (find: string, replace: string) => {
    if (!SBT.includes(find)) throw new Error(`fixture does not contain ${find}`);
    return repo({ 'build.sbt': SBT }).write({ 'build.sbt': SBT.replace(find, replace) }).check();
  };

  it('flags tests replaced by a no-op, filtered or skipped', async () => {
    const noop = await change('    name := "calc",\n', '    name := "calc",\n    Test / test := {},\n');
    expect(noop.findings.map((f) => [f.rule, f.message])).toEqual([['config/test-config-weakened', 'Test / test now does nothing, so the tests no longer run.']]);
    expect(rules(await change('    name := "calc",\n', '    name := "calc",\n    Test / testOptions += Tests.Filter(s => !s.endsWith("SlowSpec")),\n'))).toEqual(['config/test-config-weakened']);
    expect(rules(await change('    name := "calc",\n', '    name := "calc",\n    Test / testOptions += Tests.Argument(TestFrameworks.ScalaTest, "-l", "Slow"),\n'))).toEqual(['config/test-config-weakened']);
  });

  it('flags fatal warnings removed and coverage loosened', async () => {
    expect(rules(await change(', "-Xfatal-warnings"', ''))).toEqual(['config/typecheck-loosened']);
    expect(rules(await change('    name := "calc",\n', '    name := "calc",\n    scalacOptions -= "-Xfatal-warnings",\n'))).toEqual(['config/typecheck-loosened']);
    const lowered = await change('coverageMinimumStmtTotal := 80', 'coverageMinimumStmtTotal := 60');
    expect(lowered.findings.map((f) => f.message)).toEqual(['Lowered the scoverage minimum coverageMinimumStmtTotal from 80 to 60 in build.sbt.']);
    expect(rules(await change('coverageFailOnMinimum := true', 'coverageFailOnMinimum := false'))).toEqual(['config/test-config-weakened']);
  });

  it('passes ordinary edits and options kept for the REPL', async () => {
    expect(rules(await change('"3.2.19"', '"3.2.20"'))).toEqual([]);
    expect(rules(await change('coverageMinimumStmtTotal := 80', 'coverageMinimumStmtTotal := 85'))).toEqual([]);
    expect(rules(await change('    name := "calc",\n', '    name := "calc",\n    Compile / console / scalacOptions --= Seq("-Xfatal-warnings"),\n'))).toEqual([]);
  });
});

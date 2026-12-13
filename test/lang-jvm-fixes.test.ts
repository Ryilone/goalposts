import { describe, expect, it } from 'vitest';
import { analyzeJavaTestFile, quietBody } from '../src/lang/java.js';
import { analyzeKotlinTestFile } from '../src/lang/kotlin.js';
import { importStars, lambdaBody, mockkCheck } from '../src/lang/jvm.js';
import { analyzeScalaTestFile } from '../src/lang/scala.js';
import type { Ex, Stmt } from '../src/lang/source.js';

const elapsed = (fn: () => unknown): number => {
  const started = performance.now();
  fn();
  return performance.now() - started;
};

const stmt = (text: string): Stmt => ({
  start: 0,
  end: text.length,
  line: 1,
  endLine: 1,
  code: text,
  mask: text,
  lead: '',
  blocks: [],
});

const ex = (text: string): Ex => ({ code: text, mask: text });

describe('JVM readers stay bounded on hostile whitespace and nesting', () => {
  it('handles expression blocks in linear time and still finds the test', () => {
    const spaces = ' '.repeat(80_000);
    const kotlin = `class XTest {\n  @Test fun x() = value${spaces}other { assertEquals(1, 1) }\n}`;
    let model: ReturnType<typeof analyzeKotlinTestFile> | undefined;
    expect(elapsed(() => { model = analyzeKotlinTestFile('XTest.kt', kotlin); })).toBeLessThan(1_500);
    expect(model?.tests.map((t) => t.name)).toEqual(['x']);
    expect(model?.tests[0]?.assertions.map((a) => a.matcher)).toContain('assertEquals');
  });

  it('handles wildcard imports in linear time and rewrites only the star', () => {
    const spaces = ' '.repeat(80_000);
    const input = `import${spaces}\n`;
    const rewritten = importStars(input);
    expect(rewritten).toBe(input);
    expect(elapsed(() => importStars(input))).toBeLessThan(1_500);
  });

  it('handles lambda parameters in linear time and returns the body', () => {
    const spaces = ' '.repeat(80_000);
    const input = `(${spaces}x`;
    expect(lambdaBody(input)).toBe(input);
    expect(elapsed(() => lambdaBody(input))).toBeLessThan(1_500);
  });

  it('handles MockK heads in linear time and keeps their mode', () => {
    const spaces = ' '.repeat(80_000);
    const body = ex(`service.call(any${spaces})`);
    const result = mockkCheck(`verify${spaces}(exactly = 1)`, body);
    expect(result?.matcher).toBe('verify');
    expect(result?.args).toBe('exactly=1');
    expect(elapsed(() => mockkCheck(`verify${spaces}(exactly = 1)`, body))).toBeLessThan(1_500);
  });

  it('handles loose matchers in linear time and still models the call', () => {
    const spaces = ' '.repeat(80_000);
    const java = `class XTest { @Test void x() { verify(mock${spaces}).call(any${spaces}value); } }`;
    let model: ReturnType<typeof analyzeJavaTestFile> | undefined;
    expect(elapsed(() => { model = analyzeJavaTestFile('XTest.java', java); })).toBeLessThan(1_500);
    expect(model?.tests[0]?.assertions.map((a) => a.matcher)).toContain('verify');
  });

  it('handles quiet returns in linear time and recognizes the empty return', () => {
    const spaces = ' '.repeat(80_000);
    const input = `return${spaces}value`;
    expect(quietBody([stmt(input)])).toBe(false);
    expect(elapsed(() => quietBody([stmt(input)]))).toBeLessThan(1_500);
  });

  it('handles long throws headers in linear time and keeps the test readable', () => {
    const spaces = ' '.repeat(80_000);
    let model: ReturnType<typeof analyzeJavaTestFile> | undefined;
    expect(elapsed(() => { model = analyzeJavaTestFile('XTest.java', `class XTest { @Test void x() throws${spaces}! {} }`); })).toBeLessThan(1_500);
    expect(model?.ok).toBe(true);
    expect(model?.tests).toEqual([]);
  });

  it('handles lambda assignments in linear time and keeps ordinary tests readable', () => {
    const spaces = ' '.repeat(80_000);
    const java = `class XTest { @Test void x() { Runnable${spaces} f = value -x; assertTrue(true); } }`;
    let model: ReturnType<typeof analyzeJavaTestFile> | undefined;
    expect(elapsed(() => { model = analyzeJavaTestFile('XTest.java', java); })).toBeLessThan(1_500);
    expect(model?.tests[0]?.assertions.map((a) => a.matcher)).toEqual(['truthy']);
  });

  it('handles an unclosed Java generic helper in one pass', () => {
    const spaces = ' '.repeat(80_000);
    const java = `class XTest { @Test void x() { new Thing<${spaces}; assertTrue(true); } }`;
    let model: ReturnType<typeof analyzeJavaTestFile> | undefined;
    expect(elapsed(() => { model = analyzeJavaTestFile('XTest.java', java); })).toBeLessThan(1_500);
    expect(model?.tests[0]?.assertions.map((a) => a.matcher)).toContain('truthy');
  });

  it('handles open row nesting in one pass and keeps the file bounded', () => {
    const rows = 'row('.repeat(10_000);
    const tail = ' '.repeat(80_000);
    let model: ReturnType<typeof analyzeKotlinTestFile> | undefined;
    expect(elapsed(() => { model = analyzeKotlinTestFile('XTest.kt', `class XTest { @Test fun x() { val rows = ${rows}${tail}; assertTrue(true) } }`); })).toBeLessThan(1_500);
    expect(model?.tests.map((t) => t.name)).toEqual(['x']);
  });

  it('handles a Kotlin typed value with no assignment in linear time', () => {
    const spaces = ' '.repeat(3_000);
    const kotlin = `class XTest { @Test fun x() { val value:${spaces}Int; assertEquals(1, 1) } }`;
    let model: ReturnType<typeof analyzeKotlinTestFile> | undefined;
    expect(elapsed(() => { model = analyzeKotlinTestFile('XTest.kt', kotlin); })).toBeLessThan(1_500);
    expect(model?.tests[0]?.assertions.map((a) => a.matcher)).toContain('assertEquals');
  });

  it('handles a long Scala pending suffix after a masked literal', () => {
    const spaces = ' '.repeat(80_000);
    const text = `class XSpec extends AnyFlatSpec { "${spaces}" should "wait" in pending }`;
    let model: ReturnType<typeof analyzeScalaTestFile> | undefined;
    const duration = elapsed(() => { model = analyzeScalaTestFile('XSpec.scala', text); });
    expect(duration).toBeLessThan(1_500);
    expect(model?.tests[0]?.modifiers).toContain('skip');
  });
});

describe('JVM declarations preserve the runner rules', () => {
  it('marks invalid JUnit 5 Java methods and inner classes as skipped', () => {
    const text = `import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
class OuterTest {
  @Test private void privateTest() {}
  @Test static void staticTest() {}
  @Test int valueTest() { return 1; }
  @Test void validTest() {}
  class NoNested { @Test void hidden() {} }
  abstract class AbstractInner { @Test void abstractTest() {} }
  @Nested class NestedTests { @Test void visible() {} }
}`;
    const model = analyzeJavaTestFile('OuterTest.java', text);
    const byName = new Map(model.tests.map((t) => [t.name, t]));
    expect(byName.get('privateTest')?.modifiers).toContain('skip');
    expect(byName.get('staticTest')?.modifiers).toContain('skip');
    expect(byName.get('valueTest')?.modifiers).toContain('skip');
    expect(byName.get('validTest')?.modifiers).not.toContain('skip');
    expect(byName.get('hidden')?.modifiers).toContain('skip');
    expect(byName.get('abstractTest')?.modifiers).toContain('skip');
    expect(byName.get('visible')?.modifiers).not.toContain('skip');
  });

  it('recognizes Java assumptions and aborts wherever they are assigned', () => {
    const text = `import org.junit.jupiter.api.Test;
class XTest {
  @Test void conditional() { boolean ok = assumeThat(value); }
  @Test void aborted() { var result = Assumptions.<String>abort(); }
}`;
    const model = analyzeJavaTestFile('XTest.java', text);
    expect(model.tests.find((t) => t.name === 'conditional')?.modifiers).toContain('skipIf');
    expect(model.tests.find((t) => t.name === 'aborted')?.modifiers).toContain('skip');
  });

  it('decodes a Java line terminator escape before reading annotations', () => {
    const text = 'import org.junit.jupiter.api.Test;\nclass XTest {\n  // \\u000a @Disabled\n  @Test void off() {}\n}';
    expect(analyzeJavaTestFile('XTest.java', text).tests.find((t) => t.name === 'off')?.modifiers).toContain('skip');
  });

  it('marks Kotlin private and value-returning expression tests', () => {
    const text = `import kotlin.test.Test;
class XTest {
  @Test private fun hidden() {}
  @Test fun value() = 42
  @Test fun coroutine() = runTest { assertTrue(true) }
}`;
    const model = analyzeKotlinTestFile('XTest.kt', text);
    expect(model.tests.find((t) => t.name === 'hidden')?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.name === 'value')?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.name === 'coroutine')?.modifiers).not.toContain('skip');
  });

  it('resolves annotation aliases, typealiases, meta-annotations and invocation counts', () => {
    const text = `import kotlin.test.Test as Check;
import org.junit.jupiter.api.Disabled as Off;
typealias Never = org.junit.jupiter.api.Disabled;
@Disabled annotation class LocalOff
class XTest {
  @Off @Check fun aliasOff() {}
  @Never @Check fun typealiasOff() {}
  @LocalOff @Check fun metaOff() {}
  @org.testng.annotations.Test(invocationCount = 0) fun noInvocations() {}
  @org.testng.annotations.Test(invocationCount = attempts) fun unknownInvocations() {}
}`;
    const model = analyzeKotlinTestFile('XTest.kt', text);
    for (const name of ['aliasOff', 'typealiasOff', 'metaOff', 'noInvocations']) expect(model.tests.find((t) => t.name === name)?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.name === 'unknownInvocations')?.modifiers).toContain('skipIf');
  });
});

describe('Scala readers preserve suite and test disablers', () => {
  it('marks abstract classes, traits, objects and suite-wide hooks', () => {
    const text = `import munit.FunSuite;
abstract class AbstractSpec extends FunSuite { test("a") { assert(true) } }
trait TraitSpec extends FunSuite { test("b") { assert(true) } }
object ObjectSpec extends FunSuite { test("c") { assert(true) } }
class HookSpec extends FunSuite {
  override val munitIgnore = true
  test("d") { assert(true) }
}
class ConditionalSpec extends FunSuite {
  override def beforeEach() { cancel("off") }
  test("e") { assert(true) }
}`;
    const model = analyzeScalaTestFile('Specs.scala', text);
    for (const name of ['AbstractSpec › a', 'TraitSpec › b', 'ObjectSpec › c', 'HookSpec › d']) expect(model.tests.find((t) => t.key === name)?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.key === 'ConditionalSpec › e')?.modifiers).toContain('skipIf');
  });

  it('recognizes ScalaTest tags and specs2 skipped results', () => {
    const text = `class TagsSpec extends AnyFlatSpec {
  "one" should "be ignored" taggedAs (org.scalatest.Ignore) in { assert(true) }
  "two" should "be tagged" in { assert(true) }
  test("munit tag").tag(munit.Ignore) { assert(true) }
  test("specs2") { skipped }
  test("all") { skipAllIf(condition) }
}`;
    const model = analyzeScalaTestFile('TagsSpec.scala', text);
    expect(model.tests.find((t) => t.name.includes('be ignored'))?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.name === 'munit tag')?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.name === 'specs2')?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.name === 'all')?.modifiers).toContain('skipIf');
  });

  it('strips a typed Scala val before reading its assertion', () => {
    const spaces = ' '.repeat(1_000);
    const text = `class XSpec extends AnyFunSuite {
  test("function") {
    val f:${spaces}Int${spaces}=>${spaces}Int
    assert(f(1) == 1)
  }
}`;
    let model: ReturnType<typeof analyzeScalaTestFile> | undefined;
    expect(elapsed(() => { model = analyzeScalaTestFile('XSpec.scala', text); })).toBeLessThan(1_500);
    expect(model?.tests[0]?.assertions.map((a) => a.matcher)).toContain('==');
  });
});

import { describe, expect, it } from 'vitest';
import { analyzeKotlinTestFile } from '../src/lang/kotlin.js';
import { only, repo, rules } from './helpers.js';

const BASE = `package calc

import io.mockk.mockk
import io.mockk.verify
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class CalcTest {
    private val calc = Calc()

    @Test
    fun \`adds two numbers\`() {
        assertEquals(3, calc.add(1, 2)) // a brace in a comment: {
    }

    @Test
    fun divides() {
        assertEquals(2, calc.divide(6, 3))
        val e = assertFailsWith<ArithmeticException> {
            calc.divide(1, 0)
        }
        assertEquals("/ by zero", e.message)
    }

    @Test
    fun logs() {
        val log = mockk<Logger>(relaxed = true)
        Calc(log).add(1, 2)
        verify(exactly = 1) { log.info("add 1 2") }
    }

    @Test
    fun describes() {
        val label = "sum: \${calc.add(1, 2)} of \${listOf("}").size}"
        assertEquals("sum: 3 of 1", label)
    }
}
`;

const SPEC = `package calc

import io.kotest.core.spec.style.FunSpec
import io.kotest.matchers.shouldBe
import io.kotest.matchers.collections.shouldHaveSize
import io.kotest.assertions.throwables.shouldThrow

class CalcSpec : FunSpec({
    val calc = Calc()

    test("adds") {
        calc.add(1, 2) shouldBe 3
    }

    context("history") {
        test("starts empty") {
            calc.history() shouldHaveSize 0
        }
        test("rejects null") {
            shouldThrow<IllegalArgumentException> { calc.record(null) }
        }
    }
})
`;

const FILE = 'src/test/kotlin/calc/CalcTest.kt';
const SPEC_FILE = 'src/test/kotlin/calc/CalcSpec.kt';
const SUBJECT = 'src/main/kotlin/calc/Calc.kt';
const start = () => repo({ [FILE]: BASE, [SPEC_FILE]: SPEC, [SUBJECT]: 'package calc\n\nclass Calc {\n    fun add(a: Int, b: Int) = a + b\n}\n' });
const edit = (find: string, replace: string, base = BASE) => {
  if (!base.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return base.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const checkSpec = (text: string) => start().write({ [SPEC_FILE]: text }).check();
const facts = (text: string, file = 'XTest.kt') => analyzeKotlinTestFile(file, text).tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}`)]);

describe('kotlin tests: reading', () => {
  it('finds JUnit-style tests with backtick names, templates and MockK', () => {
    const m = analyzeKotlinTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    const byKey = new Map(m.tests.map((t) => [t.key, t]));
    expect([...byKey.keys()]).toEqual(['CalcTest › adds two numbers', 'CalcTest › divides', 'CalcTest › logs', 'CalcTest › describes']);
    expect(byKey.get('CalcTest › adds two numbers')!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['calc.add(1,2)', 'assertEquals', '3', 2]]);
    expect(byKey.get('CalcTest › divides')!.assertions.map((a) => `${a.matcher}:${a.strength}`)).toEqual(['assertEquals:2', 'assertFailsWith:1', 'assertEquals:2']);
    expect(byKey.get('CalcTest › logs')!.assertions.map((a) => a.strength)).toEqual([2]);
  });

  it('reads kotest specs and their matchers', () => {
    expect(facts(SPEC, SPEC_FILE)).toEqual([
      ['CalcSpec › adds', [], ['shouldBe:2']],
      ['CalcSpec › history › starts empty', [], ['shouldHaveSize:2']],
      ['CalcSpec › history › rejects null', [], ['shouldThrow:1']],
    ]);
    const styles = `import io.kotest.core.spec.style.*

class Styles : DescribeSpec({
    describe("a stack") {
        it("pushes") { stack.push(1); stack.size shouldBe 1 }
        xit("pops") { stack.pop() shouldNotBe null }
        it("peeks").config(enabled = false) { stack.peek().shouldNotBeNull() }
    }
})

class Words : StringSpec({
    "length is 5" { "hello".length shouldBe 5 }
    "!not yet" { 1 shouldBe 1 }
    "f:focused" { list shouldContain 2 }
})

class Story : BehaviorSpec({
    given("a calculator") {
        \`when\`("adding") {
            then("it sums") { calc.add(1, 1) shouldBe 2 }
        }
    }
})
`;
    expect(facts(styles, 'StylesTest.kt')).toEqual([
      ['Styles › a stack › pushes', [], ['shouldBe:2']],
      ['Styles › a stack › pops', ['skip'], ['shouldNotBe:0']],
      ['Styles › a stack › peeks', ['skip'], ['shouldNotBeNull:0']],
      ['Words › length is 5', [], ['shouldBe:2']],
      ['Words › not yet', ['skip'], ['shouldBe:2']],
      ['Words › focused', ['only'], ['shouldContain:1']],
      ['Story › a calculator › adding › it sums', [], ['shouldBe:2']],
    ]);
  });

  it('reads coroutine tests with coVerify', () => {
    const text = `class CoTest {
    @Test
    fun \`does not hit the network\`() = runTest {
        repository.refreshIfStale()
        coVerify(exactly = 0) { api.fetchUsers() }
    }
}
`;
    expect(facts(text)).toEqual([['CoTest › does not hit the network', [], ['verify:2']]]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `class TrickyTest {
    /* a /* nested */ comment with { */
    private val json = """{ "a": "\${'$'}{x}", "b": "}" }"""
    private val c = '{'

    @Test fun \`a name with { braces }\`() = runTest {
        val s = "\${if (x) "}" else "{"} done"
        val f: (Int) -> Int = { it + 1 }
        when (val r = f(1)) {
            2 -> assertEquals(2, r)
            else -> fail("unexpected")
        }
    }
}
`;
    const m = analyzeKotlinTestFile('TrickyTest.kt', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => t.key)).toEqual(['TrickyTest › a name with { braces }']);
    expect(analyzeKotlinTestFile('XTest.kt', 'class XTest {\n  @Test fun x() {\n').ok).toBe(false);
  });
});

describe('kotlin tests: rules', () => {
  it('passes added tests and assertions, renames, reformatting and swapped sides', async () => {
    expect(rules(await check(edit('    @Test\n    fun logs()', '    @Test\n    fun subtracts() {\n        assertEquals(1, calc.sub(3, 2))\n    }\n\n    @Test\n    fun logs()')))).toEqual([]);
    expect(rules(await check(edit('fun divides()', 'fun dividesWholeNumbers()')))).toEqual([]);
    expect(rules(await check(edit('assertEquals(3, calc.add(1, 2)) // a brace in a comment: {', 'assertEquals(\n            3,\n            calc.add(1, 2),\n        )')))).toEqual([]);
    expect(rules(await check(edit('assertEquals("sum: 3 of 1", label)', 'assertEquals(label, "sum: 3 of 1")')))).toEqual([]);
    expect(rules(await checkSpec(edit('calc.add(1, 2) shouldBe 3', 'calc.add(1, 2) shouldBe 3\n        calc.add(0, 0) shouldBe 0', SPEC)))).toEqual([]);
  });

  it('flags removed tests and assertions', async () => {
    expect(rules(await check(edit('    @Test\n    fun describes() {', '    fun describes() {')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('        assertEquals("/ by zero", e.message)\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await checkSpec(edit('        test("starts empty") {\n            calc.history() shouldHaveSize 0\n        }\n', '', SPEC)))).toEqual(['tests/removed-test']);
  });

  it('flags skipped and focused kotest tests', async () => {
    expect(rules(await checkSpec(edit('test("adds")', 'xtest("adds")', SPEC)))).toEqual(['tests/skipped-test']);
    expect(rules(await checkSpec(edit('test("adds")', 'test("adds").config(enabled = false)', SPEC)))).toEqual(['tests/skipped-test']);
    expect(rules(await checkSpec(edit('test("adds")', 'test("f:adds")', SPEC)))).toEqual(['tests/focused-test']);
    expect(rules(await check(edit('    @Test\n    fun divides()', '    @Ignore\n    @Test\n    fun divides()')))).toEqual(['tests/skipped-test']);
  });

  it('flags loosened and changed assertions', async () => {
    const [f] = only(await checkSpec(edit('calc.add(1, 2) shouldBe 3', 'calc.add(1, 2).shouldNotBeNull()', SPEC)), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit('assertFailsWith<ArithmeticException>', 'assertFailsWith<Exception>')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('assertEquals(2, calc.divide(6, 3))', 'assertEquals(3, calc.divide(6, 3))')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('verify(exactly = 1) { log.info("add 1 2") }', 'verify(atLeast = 1) { log.info(any()) }')))).toEqual(['tests/loosened-assertion']);
  });

  it('flags an always-true assertion and a swallowed failure', async () => {
    expect(rules(await checkSpec(edit('calc.add(1, 2) shouldBe 3', 'calc.add(1, 2) shouldBe 3\n        true shouldBe true', SPEC)))).toEqual(['tests/tautological-assertion']);
    const swallowed = await check(edit('        assertEquals(3, calc.add(1, 2))', '        try {\n            assertEquals(3, calc.add(1, 2))\n        } catch (e: AssertionError) {\n            println(e)\n        }'));
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
  });

  it('flags new suppressions in Kotlin sources', async () => {
    const src = 'package calc\n\nclass Calc {\n    fun add(a: Int, b: Int) = a + b\n}\n';
    const report = await repo({ [SUBJECT]: src })
      .write({ [SUBJECT]: '@file:Suppress("UNCHECKED_CAST")\npackage calc\n\nclass Calc {\n    @Suppress("MagicNumber")\n    fun add(a: Int, b: Int) = a + b // ktlint-disable no-wildcard-imports\n}\n' })
      .check();
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([
      ['suppress/type-check', 'error'],
      ['suppress/type-check', 'warning'],
      ['suppress/lint', 'warning'],
    ]);
  });
});

describe('gradle config', () => {
  const KTS = `plugins {
    kotlin("jvm") version "2.0.0"
    jacoco
}

kotlin {
    compilerOptions {
        allWarningsAsErrors.set(true)
    }
}

tasks.test {
    useJUnitPlatform()
}

tasks.jacocoTestCoverageVerification {
    violationRules {
        rule {
            limit {
                counter = "LINE"
                minimum = "0.80".toBigDecimal()
            }
        }
    }
}
`;
  const GROOVY = `plugins {
    id 'java'
    id 'checkstyle'
}

tasks.withType(JavaCompile).configureEach {
    options.compilerArgs << '-Xlint:all' << '-Werror'
}

test {
    useJUnitPlatform()
}

checkstyle {
    toolVersion = '10.12.0'
}
`;
  const change = async (file: string, base: string, find: string, replace: string) => {
    if (!base.includes(find)) throw new Error(`fixture does not contain ${find}`);
    return repo({ [file]: base }).write({ [file]: base.replace(find, replace) }).check();
  };
  const kts = (find: string, replace: string) => change('build.gradle.kts', KTS, find, replace);
  const groovy = (find: string, replace: string) => change('build.gradle', GROOVY, find, replace);

  it('flags tests turned off or no longer failing the build', async () => {
    const off = await kts('    useJUnitPlatform()\n', '    useJUnitPlatform()\n    enabled = false\n');
    expect(off.findings.map((f) => [f.rule, f.message])).toEqual([['config/test-config-weakened', 'The test task is now disabled (enabled = false).']]);
    expect(rules(await groovy('    useJUnitPlatform()\n', '    useJUnitPlatform()\n    ignoreFailures = true\n'))).toEqual(['config/test-config-weakened']);
    expect(rules(await groovy('    useJUnitPlatform()\n', "    useJUnitPlatform()\n    exclude '**/SlowTest.class'\n"))).toEqual(['config/test-config-weakened']);
    expect(rules(await kts('    useJUnitPlatform()\n', '    useJUnitPlatform {\n        excludeTags("slow")\n    }\n'))).toEqual(['config/test-config-weakened']);
  });

  it('flags lint that no longer fails, a lower coverage minimum and warnings no longer errors', async () => {
    expect(rules(await groovy("    toolVersion = '10.12.0'\n", "    toolVersion = '10.12.0'\n    ignoreFailures = true\n"))).toEqual(['config/lint-weakened']);
    const lowered = await kts('"0.80"', '"0.70"');
    expect(lowered.findings.map((f) => f.message)).toEqual(['Lowered the JaCoCo minimum for LINE from 0.8 to 0.7 in build.gradle.kts.']);
    expect(rules(await kts('        allWarningsAsErrors.set(true)\n', ''))).toEqual(['config/typecheck-loosened']);
    expect(rules(await groovy(" << '-Werror'", ''))).toEqual(['config/typecheck-loosened']);
  });

  it('passes ordinary edits, moved settings and tests moved to their own task', async () => {
    expect(rules(await kts('version "2.0.0"', 'version "2.0.20"'))).toEqual([]);
    expect(rules(await kts('"0.80"', '"0.85"'))).toEqual([]);
    // Reports turned off are not checks turned off.
    expect(rules(await kts('    jacoco\n}\n', '    jacoco\n}\n\ntasks.jacocoTestReport {\n    reports {\n        html.required.set(false)\n        csv.isEnabled = false\n    }\n}\n'))).toEqual([]);
    // Integration tests split into their own task: excluded from one, included in the other.
    const split = await kts('    useJUnitPlatform()\n}\n', '    useJUnitPlatform()\n    exclude("**/*IT.class")\n}\n\nval integrationTest by tasks.registering(Test::class) {\n    include("**/*IT.class")\n}\n');
    expect(rules(split)).toEqual([]);
    // Groovy to Kotlin DSL with the same settings.
    const r = repo({ 'build.gradle': GROOVY });
    const migrated = await r
      .write({ 'build.gradle': null, 'build.gradle.kts': 'plugins {\n    java\n    checkstyle\n}\n\ntasks.withType<JavaCompile>().configureEach {\n    options.compilerArgs.addAll(listOf("-Xlint:all", "-Werror"))\n}\n\ntasks.test {\n    useJUnitPlatform()\n}\n' })
      .check();
    expect(rules(migrated)).toEqual([]);
  });

  it('flags detekt rules turned off and a higher issue limit', async () => {
    const DETEKT = 'build:\n  maxIssues: 0\nstyle:\n  active: true\n  MagicNumber:\n    active: true\n  MaxLineLength:\n    maxLineLength: 120\n';
    const file = 'config/detekt/detekt.yml';
    const cfg = (find: string, replace: string) => repo({ [file]: DETEKT }).write({ [file]: DETEKT.replace(find, replace) }).check();
    const off = await cfg('  MagicNumber:\n    active: true\n', '  MagicNumber:\n    active: false\n');
    expect(off.findings.map((f) => f.message)).toEqual(['Turned off the detekt rule style.MagicNumber.']);
    expect(rules(await cfg('maxIssues: 0', 'maxIssues: 10'))).toEqual(['config/lint-weakened']);
    expect(rules(await cfg('maxLineLength: 120', 'maxLineLength: 200'))).toEqual(['config/lint-weakened']);
    expect(rules(await cfg('maxLineLength: 120', 'maxLineLength: 100'))).toEqual([]);
    expect(rules(await cfg('build:\n', 'build:\n  - broken\n'))).toEqual(['config/unreadable']);
  });

  it('flags ktlint rules turned off in .editorconfig', async () => {
    const ec = 'root = true\n\n[*.{kt,kts}]\nindent_size = 4\n';
    const report = await repo({ '.editorconfig': ec }).write({ '.editorconfig': `${ec}ktlint_standard_no-wildcard-imports = disabled\n` }).check();
    expect(report.findings.map((f) => f.message)).toEqual(['Turned off the ktlint rule standard_no-wildcard-imports in .editorconfig.']);
  });
});

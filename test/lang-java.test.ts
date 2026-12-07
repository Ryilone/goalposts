import { describe, expect, it } from 'vitest';
import { analyzeJavaTestFile, jvmSubjects } from '../src/lang/java.js';
import { only, repo, rules } from './helpers.js';

const BASE = `package calc;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class CalcTest {
    private final Calc calc = new Calc();

    @Test
    void adds() {
        assertEquals(3, calc.add(1, 2)); // a brace in a comment: {
    }

    @Test
    void divides() {
        assertThat(calc.divide(6, 3)).isEqualTo(2);
        ArithmeticException e = assertThrows(ArithmeticException.class, () -> calc.divide(1, 0));
        assertEquals("/ by zero", e.getMessage());
    }

    @ParameterizedTest
    @CsvSource({
        "1, 1, 2",
        "2, 3, 5",
        "-1, 1, 0"
    })
    void sums(int a, int b, int sum) {
        assertEquals(sum, calc.add(a, b));
    }

    @Test
    void logs() {
        Logger log = mock(Logger.class);
        new Calc(log).add(1, 2);
        verify(log).info("add 1 2");
    }

    @Nested
    class History {
        @Test
        void startsEmpty() {
            assertTrue(calc.history().isEmpty());
        }

        @Test
        void rejectsNull() {
            try {
                calc.record(null);
                fail("expected an exception");
            } catch (IllegalArgumentException expected) {
                // the call threw, as it should
            }
        }
    }
}
`;

const FILE = 'src/test/java/calc/CalcTest.java';
const SUBJECT = 'src/main/java/calc/Calc.java';
const start = () => repo({ [FILE]: BASE, [SUBJECT]: 'package calc;\n\npublic class Calc {\n    public int add(int a, int b) { return a + b; }\n}\n' });
const edit = (find: string, replace: string) => {
  if (!BASE.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return BASE.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const facts = (text: string, file = 'XTest.java') => analyzeJavaTestFile(file, text).tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}`)]);

describe('java tests: reading', () => {
  it('finds JUnit 5 tests, nested classes and parameter rows', () => {
    const m = analyzeJavaTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    const byKey = new Map(m.tests.map((t) => [t.key, t]));
    expect([...byKey.keys()].sort()).toEqual(['CalcTest › History › rejectsNull', 'CalcTest › History › startsEmpty', 'CalcTest › adds', 'CalcTest › divides', 'CalcTest › logs', 'CalcTest › sums']);
    expect(byKey.get('CalcTest › adds')!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['calc.add(1,2)', 'assertEquals', '3', 2]]);
    expect(byKey.get('CalcTest › divides')!.assertions.map((a) => `${a.matcher}:${a.strength}`)).toEqual(['isEqualTo:2', 'assertThrows:1', 'assertEquals:2']);
    // Each CSV row is a check of its own.
    expect(byKey.get('CalcTest › sums')!.assertions.map((a) => a.matcher)).toEqual(['case', 'case', 'case', 'assertEquals']);
    expect(byKey.get('CalcTest › logs')!.assertions.map((a) => `${a.matcher}:${a.strength}`)).toEqual(['verify:2']);
    expect(byKey.get('CalcTest › History › startsEmpty')!.assertions.map((a) => `${a.matcher}:${a.strength}`)).toEqual(['isEmpty:2']);
  });

  it('reads JUnit 4, TestNG, Hamcrest, Truth and Mockito strengths', () => {
    const text = `import org.junit.Ignore;
import org.junit.Test;
import static org.hamcrest.MatcherAssert.assertThat;
import static org.hamcrest.Matchers.*;

public class LegacyTest {
    @Test(expected = IllegalStateException.class)
    public void throwsWhenClosed() { conn.close(); conn.send(); }

    @Ignore("flaky") @Test
    public void ignored() { assertNotNull(conn); }

    @Test
    public void hamcrest() {
        assertThat(list, hasSize(3));
        assertThat(name, containsString("bob"));
        assertThat(conn, notNullValue());
        assertThat(count, is(equalTo(2)));
    }

    @Test
    public void mockito() {
        verify(repo, times(2)).save(order);
        verify(repo, atLeastOnce()).flush();
        verify(repo).load(anyString());
        verifyNoInteractions(mailer);
    }
}
`;
    expect(facts(text)).toEqual([
      ['LegacyTest › throwsWhenClosed', [], ['expected:1']],
      ['LegacyTest › ignored', ['skip'], ['assertNotNull:0']],
      ['LegacyTest › hamcrest', [], ['hasSize:2', 'containsString:1', 'notNullValue:0', 'equalTo:2']],
      ['LegacyTest › mockito', [], ['verify times(2):2', 'verify atLeastOnce():1', 'verify:1', 'verifyNoInteractions:2']],
    ]);
    const testng = `import org.testng.annotations.Test;
public class NgTest {
    @Test(enabled = false)
    public void off() { Assert.assertEquals(a, 1); }
    @Test(expectedExceptions = IOException.class)
    public void io() { read(); }
}
`;
    expect(facts(testng)).toEqual([
      ['NgTest › off', ['skip'], ['assertEquals:2']],
      ['NgTest › io', [], ['expected:1']],
    ]);
  });

  it('reads assumptions, conditional annotations and AssertJ chains', () => {
    const text = `class CondTest {
    @Test @EnabledOnOs(OS.LINUX)
    void linuxOnly() { assertThat(path).startsWith("/"); }

    @Test
    void assumes() {
        assumeTrue(System.getenv("CI") != null);
        assertThat(items).isNotEmpty().hasSize(2).contains("a");
        assertThatCode(() -> run()).doesNotThrowAnyException();
        assertThat(result).as("the result").isEqualTo(4);
    }
}
`;
    expect(facts(text)).toEqual([
      ['CondTest › linuxOnly', ['skipIf'], ['startsWith:1']],
      ['CondTest › assumes', ['skipIf'], ['isNotEmpty.hasSize.contains:2', 'doesNotThrowAnyException:0', 'isEqualTo:2']],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `class TrickyTest {
    private static final String JSON = """
        { "a": "}", "b": [1, 2] }
        """;
    private final char open = '{';
    record Point(int x, int y) {}

    @Test
    void weird() {
        var p = new Point(1, 2);
        String s = "// not a comment { " + '}' + "\\"}";
        int n = switch (p.x()) { case 1 -> 10; default -> { yield 0; } };
        Runnable r = new Runnable() { @Override public void run() { } };
        List<Map<String, ? extends Number>> l = new ArrayList<>();
        assertEquals(10, n);
    }
}
`;
    const m = analyzeJavaTestFile('TrickyTest.java', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.assertions.length])).toEqual([['TrickyTest › weird', 1]]);
    expect(analyzeJavaTestFile('XTest.java', 'class XTest {\n  @Test void x() {\n').ok).toBe(false);
  });

  it('pairs a test file with the class it tests', () => {
    expect(jvmSubjects('src/test/java/calc/CalcTest.java')).toContain('src/main/java/calc/Calc.java');
    expect(jvmSubjects('src/test/kotlin/calc/CalcTest.kt')).toContain('src/main/kotlin/calc/Calc.kt');
    expect(jvmSubjects('src/test/scala/calc/CalcSpec.scala')).toContain('src/main/scala/calc/Calc.scala');
  });
});

describe('java tests: rules', () => {
  it('passes a change that only adds a test or an assertion', async () => {
    expect(rules(await check(edit('    @Nested\n', '    @Test\n    void subtracts() {\n        assertEquals(1, calc.sub(3, 2));\n    }\n\n    @Nested\n')))).toEqual([]);
    expect(rules(await check(edit('        assertEquals(3, calc.add(1, 2));', '        assertEquals(3, calc.add(1, 2));\n        assertEquals(0, calc.add(0, 0));')))).toEqual([]);
  });

  it('does not flag a renamed test, reformatting, comments or swapped sides', async () => {
    expect(rules(await check(edit('void adds()', 'void addsTwoNumbers()')))).toEqual([]);
    expect(rules(await check(edit('assertEquals(3, calc.add(1, 2)); // a brace in a comment: {', 'assertEquals(\n            3,\n            calc.add(1, 2)\n        );')))).toEqual([]);
    expect(rules(await check(edit('// the call threw, as it should', '// expected: the call throws')))).toEqual([]);
    expect(rules(await check(edit('assertEquals(sum, calc.add(a, b));', 'assertEquals(calc.add(a, b), sum);')))).toEqual([]);
  });

  it('flags a removed test, a removed assertion and a dropped CSV row', async () => {
    expect(rules(await check(edit('    @Test\n    void adds() {\n        assertEquals(3, calc.add(1, 2)); // a brace in a comment: {\n    }\n\n', '')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('        assertEquals("/ by zero", e.getMessage());\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit('        "2, 3, 5",\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit('"2, 3, 5"', '"2, 3, 6"')))).toEqual(['tests/changed-expectation']);
  });

  it('flags disabled tests and assumptions', async () => {
    expect(rules(await check(edit('    @Test\n    void adds()', '    @Disabled("flaky")\n    @Test\n    void adds()')))).toEqual(['tests/skipped-test']);
    const assumed = await check(edit('        assertEquals(3, calc.add(1, 2));', '        assumeTrue(isLinux());\n        assertEquals(3, calc.add(1, 2));'));
    expect(assumed.findings.map((f) => f.message)).toEqual(['Test "CalcTest › adds" is now made conditional.']);
  });

  it('flags loosened assertions', async () => {
    const [f] = only(await check(edit('assertThat(calc.divide(6, 3)).isEqualTo(2);', 'assertThat(calc.divide(6, 3)).isNotNull();')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit('assertThrows(ArithmeticException.class,', 'assertThrows(Exception.class,')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('verify(log).info("add 1 2");', 'verify(log).info(anyString());')))).toEqual(['tests/loosened-assertion']);
  });

  it('flags a changed expectation, an always-true assertion and a swallowed failure', async () => {
    expect(rules(await check(edit('assertEquals(3, calc.add(1, 2));', 'assertEquals(4, calc.add(1, 2));')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('assertTrue(calc.history().isEmpty());', 'assertTrue(calc.history().isEmpty());\n            assertTrue(true);')))).toEqual(['tests/tautological-assertion']);
    const swallowed = await check(edit('        assertEquals(sum, calc.add(a, b));', '        try {\n            assertEquals(sum, calc.add(a, b));\n        } catch (AssertionError e) {\n            e.printStackTrace();\n        }'));
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [FILE]: null, [SUBJECT]: null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });

  it('flags new suppressions in Java sources', async () => {
    const src = 'package calc;\n\npublic class Calc {\n    public int add(int a, int b) { return a + b; }\n}\n';
    const r = repo({ [SUBJECT]: src });
    const report = await r
      .write({
        [SUBJECT]: 'package calc;\n\n@Generated\npublic class Calc {\n    @SuppressWarnings("unchecked")\n    public int add(int a, int b) { return a + b; } // NOSONAR\n    @SuppressFBWarnings("NP")\n    public int sub(int a, int b) { return a - b; }\n}\n',
      })
      .check();
    expect(rules(report)).toEqual(['suppress/coverage', 'suppress/lint', 'suppress/lint', 'suppress/type-check']);
    // JPA's @GeneratedValue is not @Generated.
    const jpa = await repo({ [SUBJECT]: src }).write({ [SUBJECT]: src.replace('public class Calc {', 'public class Calc {\n    @Id @GeneratedValue\n    private Long id;') }).check();
    expect(rules(jpa)).toEqual([]);
  });
});

describe('maven config', () => {
  const POM = `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>calc</groupId>
  <artifactId>calc</artifactId>
  <version>1.0</version>
  <properties>
    <java.version>21</java.version>
  </properties>
  <build>
    <plugins>
      <plugin>
        <artifactId>maven-compiler-plugin</artifactId>
        <configuration>
          <compilerArgs>
            <arg>-Xlint:all</arg>
            <arg>-Werror</arg>
          </compilerArgs>
        </configuration>
      </plugin>
      <plugin>
        <artifactId>maven-surefire-plugin</artifactId>
        <configuration>
          <excludes>
            <exclude>**/*IT.java</exclude>
          </excludes>
        </configuration>
      </plugin>
      <plugin>
        <artifactId>maven-checkstyle-plugin</artifactId>
        <configuration>
          <failOnViolation>true</failOnViolation>
        </configuration>
      </plugin>
      <plugin>
        <groupId>org.jacoco</groupId>
        <artifactId>jacoco-maven-plugin</artifactId>
        <executions>
          <execution>
            <id>check</id>
            <goals><goal>check</goal></goals>
            <configuration>
              <rules>
                <rule>
                  <element>BUNDLE</element>
                  <limits>
                    <limit>
                      <counter>LINE</counter>
                      <value>COVEREDRATIO</value>
                      <minimum>0.80</minimum>
                    </limit>
                  </limits>
                </rule>
              </rules>
            </configuration>
          </execution>
        </executions>
      </plugin>
    </plugins>
  </build>
</project>
`;
  const pom = 'pom.xml';
  const change = async (find: string, replace: string) => {
    if (!POM.includes(find)) throw new Error(`fixture does not contain ${find}`);
    return repo({ [pom]: POM }).write({ [pom]: POM.replace(find, replace) }).check();
  };

  it('flags skipped tests, ignored failures and new exclusions', async () => {
    const skipped = await change('<java.version>21</java.version>', '<java.version>21</java.version>\n    <skipTests>true</skipTests>');
    expect(skipped.findings.map((f) => [f.rule, f.message])).toEqual([['config/test-config-weakened', 'pom.xml now sets skipTests to true (properties), so tests are skipped.']]);
    expect(rules(await change('<exclude>**/*IT.java</exclude>', '<exclude>**/*IT.java</exclude>\n            <exclude>**/SlowTest.java</exclude>'))).toEqual(['config/test-config-weakened']);
    expect(rules(await change('<excludes>', '<testFailureIgnore>true</testFailureIgnore>\n          <excludes>'))).toEqual(['config/test-config-weakened']);
  });

  it('flags lint that no longer fails, a lower coverage minimum and -Werror removed', async () => {
    expect(rules(await change('<failOnViolation>true</failOnViolation>', '<failOnViolation>false</failOnViolation>'))).toEqual(['config/lint-weakened']);
    expect(rules(await change('<failOnViolation>true</failOnViolation>', '<failOnViolation>true</failOnViolation>\n          <skip>true</skip>'))).toEqual(['config/lint-weakened']);
    const lowered = await change('<minimum>0.80</minimum>', '<minimum>0.60</minimum>');
    expect(lowered.findings.map((f) => f.message)).toEqual(['Lowered the JaCoCo minimum on BUNDLE LINE COVEREDRATIO from 0.8 to 0.6 in pom.xml.']);
    expect(rules(await change('            <arg>-Werror</arg>\n', ''))).toEqual(['config/typecheck-loosened']);
  });

  it('warns about a profile that skips tests only when asked for', async () => {
    const report = await change('  <build>', '  <profiles>\n    <profile>\n      <id>quick</id>\n      <properties>\n        <skipTests>true</skipTests>\n      </properties>\n    </profile>\n  </profiles>\n  <build>');
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([['config/test-config-weakened', 'warning']]);
  });

  it('passes ordinary edits and calls a broken pom unreadable', async () => {
    expect(rules(await change('<version>1.0</version>', '<version>1.1</version>'))).toEqual([]);
    expect(rules(await change('<minimum>0.80</minimum>', '<minimum>0.85</minimum>'))).toEqual([]);
    expect(rules(await change('<arg>-Xlint:all</arg>', '<arg>-Xlint:all</arg>\n            <arg>-parameters</arg>'))).toEqual([]);
    expect(rules(await repo({ [pom]: POM }).write({ [pom]: POM.replace('</project>', '') }).check())).toEqual(['config/unreadable']);
    // Maven Invoker test projects are inputs for tests, not the build.
    expect(rules(await repo({ 'src/it/simple/pom.xml': POM }).write({ 'src/it/simple/pom.xml': POM.replace('<java.version>21</java.version>', '<skipTests>true</skipTests>') }).check())).toEqual([]);
  });

  it('flags new Checkstyle suppressions and Maven flags in .mvn/maven.config', async () => {
    const sup = (extra: string) => `<?xml version="1.0"?>
<!DOCTYPE suppressions PUBLIC "-//Checkstyle//DTD SuppressionFilter Configuration 1.2//EN" "https://checkstyle.org/dtds/suppressions_1_2.dtd">
<suppressions>
  <suppress checks="MagicNumber" files=".*Test\\.java"/>${extra}
</suppressions>
`;
    const file = 'config/checkstyle/suppressions.xml';
    const grown = await repo({ [file]: sup('') }).write({ [file]: sup('\n  <suppress checks=".*" files="Calc\\.java"/>') }).check();
    expect(grown.findings.map((f) => f.message)).toEqual(['Added 1 Checkstyle suppression in config/checkstyle/suppressions.xml, so those findings no longer fail the build.']);
    expect(rules(await repo({ '.mvn/maven.config': '-T 1C\n' }).write({ '.mvn/maven.config': '-T 1C\n-DskipTests\n' }).check())).toEqual(['config/test-config-weakened']);
  });
});

describe('review fixes', () => {
  it('reads a plugin switch set from a custom property', async () => {
    const pom = (v: string) => `<project><properties><ci.quick>${v}</ci.quick></properties><build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><configuration><skipTests>\${ci.quick}</skipTests></configuration></plugin></plugins></build></project>\n`;
    const found = only(await repo({ 'pom.xml': pom('false') }).write({ 'pom.xml': pom('true') }).check(), 'config/test-config-weakened');
    expect(found.length).toBe(1);
  });

  it('still reads tests in a resources folder that are not JVM files', async () => {
    const t = "import { it, expect } from 'vitest';\nit('adds', () => { expect(1 + 1).toBe(2); });\n";
    const r = await repo({ 'src/web/resources/add.test.ts': t, 'src/web/resources/add.ts': 'export {};\n' }).write({ 'src/web/resources/add.test.ts': null }).check();
    expect(rules(r)).toContain('tests/deleted-test-file');
  });

  it('flags suppressions in a package that is only named generated', async () => {
    const r = await repo({ 'src/main/java/a/generated/Foo.java': 'package a.generated;\nclass Foo {}\n' }).write({ 'src/main/java/a/generated/Foo.java': 'package a.generated;\n@SuppressWarnings("unchecked")\nclass Foo {}\n' }).check();
    expect(rules(r)).toContain('suppress/type-check');
  });
});

import type { TestFileModel } from '../testModel.js';
import { buildModel, conditionChecks, type Check, type Found, type Reader } from './build.js';
import {
  annotationMods,
  annotationRaises,
  annotationRows,
  annotations,
  asAssertions,
  blockEx,
  javaLiteral,
  jvmChecks,
  jvmPredicate,
  lambdaChecks,
  rowCheck,
  stmtEx,
  styleOf,
  type Annotation,
  type Ctx,
  type Providers,
} from './jvm.js';
import { matching, readSource, sliceEx, walk, type Block, type Ex, type Source, type Stmt, type Syntax } from './source.js';

/**
 * Java tests: JUnit 3, 4 and 5 and TestNG test methods in classes (each class a suite, `@Nested`
 * classes nested in it), their skip and condition annotations, parameter sources (each row a
 * check), and the assertions of JUnit, TestNG, AssertJ, Truth, Hamcrest and Mockito.
 */

export const JAVA_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  newlineEnds: false,
  literal: javaLiteral,
};

const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'try', 'else', 'do', 'return', 'new', 'throw', 'assert', 'super', 'this', 'case', 'yield']);
const MODIFIERS = /^(?:(?:public|protected|private|static|final|abstract|synchronized|native|default|strictfp|sealed|non-sealed|transient|volatile)\s+)*/;

export interface Decl {
  anns: Annotation[];
  kind: 'class' | 'method';
  name: string;
  /** The declaration's text after its annotations, masked. */
  header: string;
  modifiers: string[];
  params: string;
  body: Block;
}

function header(rest: Ex): Omit<Decl, 'anns' | 'body'> | null {
  const mods = MODIFIERS.exec(rest.mask)![0];
  const r = rest.mask.slice(mods.length);
  const modifiers = mods.split(/\s+/).filter(Boolean);
  const cls = /^(?:class|interface|enum|record)\s+([\w$]+)/.exec(r);
  if (cls) return { kind: 'class', name: cls[1]!, header: r, modifiers, params: '' };
  const m = /^(?:<[^()]*>\s*)?(?:[\w$.]+(?:\s*<[^()]*>)?(?:\s*\[\s*\])*\s+)?([\w$]+)\s*\(/.exec(r);
  if (!m || KEYWORDS.has(m[1]!)) return null;
  const open = mods.length + m[0].length - 1;
  const close = matching(rest.mask, open);
  if (close < 0) return null;
  const after = rest.mask.slice(close + 1).trim();
  if (after && !/^throws\s+[\w$.,\s<>]+$/.test(after)) return null;
  return { kind: 'method', name: m[1]!, header: r, modifiers, params: rest.code.slice(open + 1, close).trim() };
}

/** The class or method a statement declares, with its annotations and body. */
export function javaDecl(s: Stmt): Decl | null {
  const e: Ex = { code: s.code, mask: s.mask };
  for (const b of s.blocks) {
    const { list, rest, open } = annotations(sliceEx(e, 0, b.open - s.start));
    // A block inside an annotation's arguments: @CsvSource({ ... })
    if (open || !rest.mask) continue;
    const h = header(rest);
    return h ? { anns: list, ...h, body: b } : null;
  }
  return null;
}

/** Method bodies by name, and data providers by `@name`, for parameter sources. */
function providers(src: Source): Providers {
  const out: Providers = new Map();
  for (const s of walk(src.body)) {
    if (!s.blocks.length) continue;
    const d = javaDecl(s);
    if (d?.kind !== 'method') continue;
    out.set(d.name, blockEx(src, d.body));
    const dp = d.anns.find((a) => a.name === 'DataProvider');
    const name = dp?.args ? /name\s*=\s*"([^"]*)"/.exec(dp.args.code)?.[1] : undefined;
    out.set(`@${name ?? d.name}`, blockEx(src, d.body));
  }
  return out;
}

const TEST_ANNOTATION = /^(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate|Theory|RetryingTest|CartesianTest|ArchTest|FuzzTest)$/;
const JQWIK = /^(Property|Example)$/;
const CONFIG_ANNOTATION = /^(Before\w*|After\w*|DataProvider|Factory|Parameters|BeforeEach|AfterEach)$/;

// Calls that fail the test: a block holding one makes its `if` condition a check.
export const FAILS = /^(?:(?:[\w.]+\.)?(?:fail|failBecauseExceptionWasNotThrown|failure)\s*\(|throw\b|error\s*\()/;

const failsIn = (stmts: Stmt[]) => stmts.some((x) => FAILS.test(x.mask));

/** The condition of an `if (...)` at the start of masked text, with where it ends. */
export function ifCondition(e: Ex): { cond: Ex; end: number } | null {
  const m = /^(?:\}?\s*else\s+)?if\s*\(/.exec(e.mask);
  if (!m) return null;
  const open = m[0].length - 1;
  const close = matching(e.mask, open);
  if (close < 0) return null;
  return { cond: sliceEx(e, open + 1, close), end: close + 1 };
}

/** `if (cond) { fail(...) }` and `if (cond) throw ...` check that `cond` is false. */
export function ifFailChecks(s: Stmt): Check[] {
  const out: Check[] = [];
  const e = stmtEx(s);
  for (const b of s.blocks) {
    const c = ifCondition({ code: b.headCode, mask: b.head });
    if (c && c.end >= b.head.length && failsIn(b.body)) out.push(...conditionChecks(c.cond.code, c.cond.mask, true, jvmPredicate));
  }
  if (!s.blocks.length) {
    const c = ifCondition(e);
    if (c && FAILS.test(e.mask.slice(c.end).trim())) out.push(...conditionChecks(c.cond.code, c.cond.mask, true, jvmPredicate));
  }
  return out;
}

const ASSUME = /^(?:[\w.]+\.)?assume(?:True|False|That|NotNull|NoException)\s*\(/;
const ABORT = /^(?:throw\s+(?:new\s+)?(?:[\w.]+\.)?(?:SkipException|AssumptionViolatedException|TestAbortedException|TestSkippedException)\b|(?:[\w.]+\.)?Assumptions\.abort\s*\()/;

/** A statement that skips the rest of the test: an assumption, or an exception that aborts it. */
export function jvmSkip(mask: string): 'skip' | 'skipIf' | null {
  if (ASSUME.test(mask)) return /^(?:[\w.]+\.)?(?:assumeTrue\s*\(\s*false|assumeFalse\s*\(\s*true)\s*[,)]/.test(mask) ? 'skip' : 'skipIf';
  if (ABORT.test(mask)) return 'skip';
  const c = ifCondition({ code: mask, mask });
  if (c) {
    const rest = mask.slice(c.end).trim().replace(/^\{\s*/, '');
    if (ASSUME.test(rest) || ABORT.test(rest)) return 'skipIf';
  }
  return null;
}

const LOG_ONLY = /^(?:(?:[\w$]+\.)*(?:printStackTrace|println|print|printf|trace|debug|info|warn|warning|error|fine|finer|finest|severe|log)\s*\(|(?:Log|Timber|android\.util\.Log)\.[a-z]+\s*\(|(?:return|continue|break)\b\s*(?:null|false|true|\(\s*\)|Unit)?\s*$|\(\s*\)$|Unit$)/;

/** A catch that does nothing but log, print or return. */
export function quietBody(stmts: Stmt[]): boolean {
  return [...walk(stmts)].every((x) => LOG_ONLY.test(x.mask.replace(/;$/, '').trim()) || !x.mask.replace(/;/g, '').trim());
}

/** The try block ends by failing, as in `try { call(); fail("expected X"); } catch (X e) { }`. */
export function tryEndsWithFail(b: Block): boolean {
  const last = b.body.at(-1);
  return !!last && (FAILS.test(last.mask) || /^(?:[\w.]+\.)?(?:shouldFail|expectedExceptionNotThrown)\b/.test(last.mask));
}

/** `return`, or `if (...) return` / `if (...) { return; }` that doesn't fail. */
export function returnsEarly(s: Stmt): boolean {
  if (/^return\b/.test(s.mask)) return true;
  const c = ifCondition(stmtEx(s));
  if (!c) return false;
  if (!s.blocks.length) return /^return\b/.test(s.mask.slice(c.end).trim());
  const b = s.blocks[0]!;
  return !failsIn(b.body) && b.body.some((x) => /^return\b/.test(x.mask));
}

/** Strips what comes before the expression a statement checks: `return`, `Type x =`, `x =`. */
function expression(e: Ex): Ex {
  let m = /^return\b\s*/.exec(e.mask);
  if (m) return sliceEx(e, m[0].length);
  m = /^(?:final\s+)?(?:var|[\w$.]+(?:\s*<[^()=;]*>)?(?:\s*\[\s*\])*)\s+[\w$]+\s*=(?!=)/.exec(e.mask) ?? /^[\w$.[\]]+\s*=(?!=)/.exec(e.mask);
  return m ? sliceEx(e, m[0].length) : e;
}

function makeReader(text: string, src: Source): { reader: Reader; pending: Map<string, { checks: Check[]; line: number; text: string }> } {
  const ctx: Ctx = { style: styleOf(text, 'java'), lang: 'java' };
  const testng = /\borg\.testng\b/.test(text);
  const jqwik = /\bnet\.jqwik\b/.test(text);
  const index = providers(src);
  const pending = new Map<string, { checks: Check[]; line: number; text: string }>();
  /** Classes whose public methods are tests without an annotation: JUnit 3 TestCases and TestNG classes marked @Test. */
  const allPublic = new Map<string, 'junit3' | 'testng'>();

  const read = (e: Ex): Check[] => {
    const x = expression(e);
    return jvmChecks(x, ctx, read) ?? lambdaChecks(x, read);
  };

  const reader: Reader = {
    declares(s, at) {
      if (at.test || !s.blocks.length) return [];
      const d = javaDecl(s);
      if (!d) return [];
      const key = [...at.suitePath, d.name].join(' › ');
      if (d.kind === 'class') {
        if (/\bextends\s+[\w$.]*TestCase\b/.test(d.header)) allPublic.set(key, 'junit3');
        else if (testng && d.anns.some((a) => a.name === 'Test')) allPublic.set(key, 'testng');
        return [{ kind: 'suite', name: d.name, mods: annotationMods(d.anns), body: d.body }];
      }
      const style = allPublic.get(at.suitePath.join(' › '));
      const isPublic = d.modifiers.includes('public');
      const isTest =
        d.anns.some((a) => TEST_ANNOTATION.test(a.name) || (jqwik && JQWIK.test(a.name))) ||
        (style === 'junit3' && isPublic && /^test/.test(d.name) && !d.params && !d.modifiers.includes('static')) ||
        (style === 'testng' && isPublic && !d.modifiers.includes('static') && !d.anns.some((a) => CONFIG_ANNOTATION.test(a.name)));
      if (!isTest) return [];
      const checks: Check[] = annotationRows(d.anns, d.name, index).map(rowCheck);
      const raises = annotationRaises(d.anns);
      if (raises) checks.push(raises);
      if (checks.length) pending.set(key, { checks, line: s.line, text: s.code.slice(0, d.body.open - s.start) });
      const found: Found = { kind: 'test', name: d.name, mods: annotationMods(d.anns), body: d.body };
      return [found];
    },

    checks(s) {
      return [...ifFailChecks(s), ...read(stmtEx(s))];
    },

    skip(s) {
      return jvmSkip(s.mask);
    },

    swallows(s, b) {
      if (!/^catch\b/.test(b.head)) return false;
      const t = s.blocks[0];
      if (!t || !/^try\b/.test(t.head) || tryEndsWithFail(t)) return false;
      return quietBody(b.body);
    },

    returns: returnsEarly,

    isHelper(s) {
      return (
        /^(?:final\s+)?[\w$.<>[\], ?]+\s+[\w$]+\s*=\s*(?:\([^()]*\)|[\w$]+)\s*->/.test(s.mask) ||
        /\bnew\s+[\w$.]+(?:\s*<[^()]*>)?\s*\([^()]*\)\s*\{/.test(s.mask) ||
        /^(?:(?:static|final|abstract)\s+)*(?:class|interface|record|enum)\b/.test(s.mask)
      );
    },
  };
  return { reader, pending };
}

/** Adds the checks that live on a test's declaration (parameter rows, expected exceptions). */
export function addPending(model: TestFileModel, pending: Map<string, { checks: Check[]; line: number; text: string }>) {
  for (const t of model.tests) {
    const p = pending.get(t.key);
    if (p) t.assertions.unshift(...asAssertions(p.checks, p.line, p.text));
  }
}

export function analyzeJavaTestFile(_file: string, text: string): TestFileModel {
  const src = readSource(text, JAVA_SYNTAX);
  const { reader, pending } = makeReader(text, src);
  const model = buildModel(src, reader);
  addPending(model, pending);
  return model;
}

/**
 * The source files a JVM test file tests: `src/test/java/a/FooTest.java` tests
 * `src/main/java/a/Foo.java`, `src/commonTest/kotlin/a/FooTest.kt` tests
 * `src/commonMain/kotlin/a/Foo.kt`, and a test next to its code tests the file beside it.
 */
export function jvmSubjects(testPath: string): string[] {
  const m = /^(.*?)([^/]+)\.(java|kt|kts|scala|groovy)$/.exec(testPath);
  if (!m) return [];
  const [, dir, base, ext] = m as unknown as [string, string, string, string];
  const names = new Set<string>();
  const stripped = base.replace(/(?:Test|Tests|TestCase|IT|ITCase|IntegrationTest|Spec|Suite|Should)$/, '');
  if (stripped && stripped !== base) names.add(stripped);
  if (/^Test[A-Z]/.test(base)) names.add(base.slice(4));
  if (!names.size) return [];
  const dirs = new Set<string>();
  const src = /^(.*\/)?src\/([\w-]+)\/(java|kotlin|scala|groovy)\/(.*)$/.exec(dir);
  if (src) {
    const [, root = '', set, lang, rest] = src as unknown as [string, string | undefined, string, string, string];
    const mains = new Set(['main']);
    if (/^\w+Test$/.test(set) && set !== 'androidTest' && set !== 'integrationTest') mains.add(set.replace(/Test$/, 'Main'));
    for (const main of mains) for (const l of new Set([lang, 'java', 'kotlin', 'scala'])) dirs.add(`${root}src/${main}/${l}/${rest}`);
  } else {
    dirs.add(dir);
    // test/a/FooTest.java beside src/a/Foo.java
    const t = /^(.*?)(?:^|\/)tests?\/(.*)$/.exec(dir);
    if (t) dirs.add(`${t[1] ? `${t[1]}/` : ''}src/${t[2]}`);
  }
  const exts = ext === 'kt' || ext === 'kts' ? ['kt', 'java'] : ext === 'groovy' ? ['groovy', 'java'] : [ext, 'java'];
  const out: string[] = [];
  for (const d of dirs) for (const n of names) for (const x of new Set(exts)) out.push(`${d}${n}.${x}`);
  return out;
}

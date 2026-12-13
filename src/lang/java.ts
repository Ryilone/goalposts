import type { TestFileModel } from '../testModel.js';
import { buildModel, conditionChecks, type Check, type Found, type Reader } from './build.js';
import {
  annotationMods,
  annotationContext,
  annotationHasName,
  annotationRaises,
  annotationRows,
  annotations,
  asAssertions,
  blockEx,
  javaLiteral,
  jvmChecks,
  jvmPredicate,
  lambdaChecks,
  isTestAnnotation,
  rowCheck,
  stmtEx,
  styleOf,
  type AnnotationContext,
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
  /** Return type before a method name, empty for a constructor. */
  returnType: string;
  params: string;
  body: Block;
}

function header(rest: Ex): Omit<Decl, 'anns' | 'body'> | null {
  const mods = MODIFIERS.exec(rest.mask)![0];
  const r = rest.mask.slice(mods.length);
  const modifiers = mods.split(/\s+/).filter(Boolean);
  const cls = /^(?:class|interface|enum|record)\s+([\w$]+)/.exec(r);
  if (cls) return { kind: 'class', name: cls[1]!, header: r, modifiers, returnType: '', params: '' };
  const m = /^(?:<[^()]*>\s*)?(?:[\w$.]+(?:\s*<[^()]*>)?(?:\s*\[\s*\])*\s+)?([\w$]+)\s*\(/.exec(r);
  if (!m || KEYWORDS.has(m[1]!)) return null;
  const open = mods.length + m[0].length - 1;
  const close = matching(rest.mask, open);
  if (close < 0) return null;
  const after = rest.mask.slice(close + 1).trim();
  if (after && !isThrowsClause(after)) return null;
  const nameAt = m[0].lastIndexOf(m[1]!);
  const returnType = nameAt > 0 ? r.slice(0, nameAt).trim().replace(/^<[^>]*>\s*/, '') : '';
  return { kind: 'method', name: m[1]!, header: r, modifiers, returnType, params: rest.code.slice(open + 1, close).trim() };
}

function isThrowsClause(text: string): boolean {
  let k = 0;
  if (!text.startsWith('throws', k) || /[\w$]/.test(text[6] ?? '')) return false;
  k += 6;
  while (k < text.length && /\s/.test(text[k]!)) k++;
  if (k >= text.length || !/[\w$.,<>]/.test(text[k]!)) return false;
  for (; k < text.length; k++) if (!/[\w$.,<>\s]/.test(text[k]!)) return false;
  return true;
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

const ASSUME_NAME = /^assume[\w$]*/;

interface CallAt {
  name: string;
  open: number;
  at: number;
}

/** Find a call by its method name, accepting Java type witnesses without regex backtracking. */
function callNamed(mask: string, wanted: (name: string) => boolean): CallAt | null {
  for (let i = 0; i < mask.length; i++) {
    if (/[\w$]/.test(mask[i - 1] ?? '') || !/[\w$]/.test(mask[i]!)) continue;
    let k = i;
    while (k < mask.length && /[\w$]/.test(mask[k]!)) k++;
    if (k === i) continue;
    const name = mask.slice(i, k);
    if (!wanted(name)) continue;
    let j = k;
    while (j < mask.length && /\s/.test(mask[j]!)) j++;
    if (mask[j] === '<') {
      j++;
      while (j < mask.length && mask[j] !== '>') j++;
      if (j >= mask.length) return null;
      j++;
      while (j < mask.length && /\s/.test(mask[j]!)) j++;
    }
    if (mask[j] === '(') return { name, open: j, at: i };
  }
  return null;
}

function hasAssumptionsAbort(mask: string): CallAt | null {
  const call = callNamed(mask, (name) => name === 'abort');
  if (!call) return null;
  let k = call.at - 1;
  while (k >= 0 && /\s/.test(mask[k]!)) k--;
  if (mask[k] === '>') {
    let depth = 1;
    for (k--; k >= 0 && depth > 0; k--) {
      if (mask[k] === '>') depth++;
      else if (mask[k] === '<') depth--;
    }
    while (k >= 0 && /\s/.test(mask[k]!)) k--;
  }
  if (mask[k] !== '.') return null;
  k--;
  while (k >= 0 && /\s/.test(mask[k]!)) k--;
  const end = k + 1;
  while (k >= 0 && /[\w$.]/.test(mask[k]!)) k--;
  return /(?:^|\.)Assumptions$/.test(mask.slice(k + 1, end)) ? call : null;
}

const ABORT_EXCEPTION = /\bthrow\s+(?:new\s+)?(?:[\w.]+\.)?(?:SkipException|AssumptionViolatedException|TestAbortedException|TestSkippedException)\b/;

/** A statement that skips the rest of the test: an assumption, or an exception that aborts it. */
export function jvmSkip(mask: string): 'skip' | 'skipIf' | null {
  const assume = callNamed(mask, (name) => ASSUME_NAME.test(name));
  if (assume) {
    const close = matching(mask, assume.open);
    const first = close < 0 ? '' : mask.slice(assume.open + 1, close).split(',')[0]!.trim();
    return (assume.name === 'assumeTrue' && first === 'false') || (assume.name === 'assumeFalse' && first === 'true') ? 'skip' : 'skipIf';
  }
  if (hasAssumptionsAbort(mask) || ABORT_EXCEPTION.test(mask)) return 'skip';
  const c = ifCondition({ code: mask, mask });
  if (c) {
    const rest = mask.slice(c.end).trim().replace(/^\{\s*/, '');
    if (callNamed(rest, (name) => ASSUME_NAME.test(name)) || hasAssumptionsAbort(rest) || ABORT_EXCEPTION.test(rest)) return 'skipIf';
  }
  return null;
}

const LOG_ONLY = /^(?:(?:[\w$]+\.)*(?:printStackTrace|println|print|printf|trace|debug|info|warn|warning|error|fine|finer|finest|severe|log)\s*\(|(?:Log|Timber|android\.util\.Log)\.[a-z]+\s*\(|\(\s*\)$|Unit$)/;

function quietReturn(text: string): boolean {
  let k = 0;
  const m = /^(return|continue|break)\b/.exec(text);
  if (!m) return false;
  k = m[0].length;
  while (k < text.length && /\s/.test(text[k]!)) k++;
  if (k === text.length) return true;
  for (const value of ['null', 'false', 'true', 'Unit']) {
    if (text.startsWith(value, k) && !/[\w$]/.test(text[k + value.length] ?? '')) {
      k += value.length;
      while (k < text.length && /\s/.test(text[k]!)) k++;
      return k === text.length;
    }
  }
  if (text[k] === '(') {
    const close = matching(text, k);
    if (close < 0 || text.slice(k + 1, close).trim()) return false;
    k = close + 1;
    while (k < text.length && /\s/.test(text[k]!)) k++;
    return k === text.length;
  }
  return false;
}

/** A catch that does nothing but log, print or return. */
export function quietBody(stmts: Stmt[]): boolean {
  return [...walk(stmts)].every((x) => {
    const text = x.mask.replace(/;$/, '').trim();
    return !text || LOG_ONLY.test(text) || quietReturn(text);
  });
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

function isLambdaAssignment(mask: string): boolean {
  let k = 0;
  if (mask.startsWith('final') && !/[\w$]/.test(mask[5] ?? '')) {
    k = 5;
    while (k < mask.length && /\s/.test(mask[k]!)) k++;
  }
  let eq = -1;
  let depth = 0;
  for (let i = k; i < mask.length; i++) {
    const ch = mask[i]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '=' && mask[i + 1] !== '=') {
      eq = i;
      break;
    }
  }
  if (eq < 0) return false;
  const left = mask.slice(k, eq).trim();
  const name = /[\w$]+$/.exec(left)?.[0];
  if (!name) return false;
  const type = left.slice(0, left.length - name.length).trim();
  if (!type || !/^[\w$.<>[\],?\s]+$/.test(type)) return false;
  k = eq + 1;
  while (k < mask.length && /\s/.test(mask[k]!)) k++;
  if (mask[k] === '(') {
    k++;
    while (k < mask.length && mask[k] !== ')') {
      if (mask[k] === '(') return false;
      k++;
    }
    if (k >= mask.length) return false;
    k++;
  } else {
    const start = k;
    while (k < mask.length && /[\w$]/.test(mask[k]!)) k++;
    if (k === start) return false;
  }
  while (k < mask.length && /\s/.test(mask[k]!)) k++;
  return mask.startsWith('->', k);
}

/** True for `new Type<Args>(args) { ... }`, using one balanced scan per candidate. */
function hasAnonymousClass(mask: string): boolean {
  for (let i = 0; i + 3 <= mask.length; i++) {
    if (mask.slice(i, i + 3) !== 'new' || /[\w$]/.test(mask[i - 1] ?? '') || /[\w$]/.test(mask[i + 3] ?? '')) continue;
    let k = i + 3;
    while (k < mask.length && /\s/.test(mask[k]!)) k++;
    const type = k;
    while (k < mask.length && /[\w$.]/.test(mask[k]!)) k++;
    if (k === type) continue;
    while (k < mask.length && /\s/.test(mask[k]!)) k++;
    if (mask[k] === '<') {
      const close = matching(mask, k);
      if (close < 0) return false;
      k = close + 1;
      while (k < mask.length && /\s/.test(mask[k]!)) k++;
    }
    if (mask[k] !== '(') continue;
    const close = matching(mask, k);
    if (close < 0) return false;
    k = close + 1;
    while (k < mask.length && /\s/.test(mask[k]!)) k++;
    if (mask[k] === '{') return true;
    i = k - 1;
  }
  return false;
}

/** Whether a Java statement defines a helper whose failures do not belong to the enclosing test. */
function isJavaHelperStatement(s: Stmt): boolean {
  return isLambdaAssignment(s.mask) || hasAnonymousClass(s.mask) || /^(?:(?:static|final|abstract)\s+)*(?:class|interface|record|enum)\b/.test(s.mask);
}

function makeReader(text: string, src: Source): { reader: Reader; pending: Map<string, { checks: Check[]; line: number; text: string }> } {
  const ctx: Ctx = { style: styleOf(text, 'java'), lang: 'java' };
  const annCtx: AnnotationContext = annotationContext(text);
  const junit5 = ctx.style === 'junit5' && !/\bimport\s+org\.junit\.Test\b/.test(text);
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
        const mods = annotationMods(d.anns, annCtx);
        const nested = at.suitePath.length > 0;
        const nestedAnnotation = d.anns.some((a) => a.name === 'Nested' || annCtx.aliases.get(a.name)?.endsWith('.Nested') || annCtx.typeAliases.get(a.name)?.endsWith('.Nested'));
        if (d.modifiers.includes('abstract') || d.modifiers.includes('private') || (junit5 && nested && (!nestedAnnotation || d.modifiers.includes('static')))) mods.push('skip');
        return [{ kind: 'suite', name: d.name, mods: [...new Set(mods)], body: d.body }];
      }
      const style = allPublic.get(at.suitePath.join(' › '));
      const isPublic = d.modifiers.includes('public');
      const isTest =
        d.anns.some((a) => isTestAnnotation(a, annCtx) || (jqwik && JQWIK.test(a.name))) ||
        (style === 'junit3' && isPublic && /^test/.test(d.name) && !d.params && !d.modifiers.includes('static')) ||
        (style === 'testng' && isPublic && !d.modifiers.includes('static') && !d.anns.some((a) => CONFIG_ANNOTATION.test(a.name)));
      if (!isTest) return [];
      const checks: Check[] = annotationRows(d.anns, d.name, index).map(rowCheck);
      const raises = annotationRaises(d.anns);
      if (raises) checks.push(raises);
      if (checks.length) pending.set(key, { checks, line: s.line, text: s.code.slice(0, d.body.open - s.start) });
      const mods = annotationMods(d.anns, annCtx);
      const j5Annotation = d.anns.some((a) => isTestAnnotation(a, annCtx) && !annotationHasName(a, 'TestFactory', annCtx));
      if (junit5 && j5Annotation && (d.modifiers.includes('private') || d.modifiers.includes('static') || d.modifiers.includes('abstract') || (!!d.returnType && d.returnType !== 'void'))) mods.push('skip');
      const found: Found = { kind: 'test', name: d.name, mods: [...new Set(mods)], body: d.body };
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
      return isJavaHelperStatement(s);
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

/**
 * Java turns Unicode escapes into characters before it recognizes comments. Preserve source
 * offsets while exposing escaped line terminators to the reader; other escapes are left alone so
 * a string's value cannot be changed by analysis.
 */
function decodeJavaLineEscapes(text: string): string {
  const out = text.split('');
  let state: 'code' | 'line' | 'block' | 'string' | 'char' = 'code';
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (state === 'string' || state === 'char') {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if ((state === 'string' && c === '"') || (state === 'char' && c === "'")) state = 'code';
      continue;
    }
    if (state === 'line') {
      if (c === '\n' || c === '\r') state = 'code';
    } else if (state === 'block') {
      if (c === '*' && text[i + 1] === '/') {
        state = 'code';
        i++;
      }
    } else if (c === '/' && text[i + 1] === '/') {
      state = 'line';
      i++;
      continue;
    } else if (c === '/' && text[i + 1] === '*') {
      state = 'block';
      i++;
      continue;
    } else if (c === '"') {
      state = 'string';
      continue;
    } else if (c === "'") {
      state = 'char';
      continue;
    }
    if (c !== '\\' || text[i + 1] !== 'u') continue;
    let j = i + 1;
    while (text[j] === 'u') j++;
    if (j + 4 > text.length || !/^[0-9a-fA-F]{4}$/.test(text.slice(j, j + 4))) continue;
    const value = Number.parseInt(text.slice(j, j + 4), 16);
    if (value !== 0x000a && value !== 0x000d) continue;
    out[i] = '\n';
    for (let k = i + 1; k < j + 4; k++) out[k] = ' ';
    i = j + 3;
    if (state === 'line') state = 'code';
  }
  return out.join('');
}

export function analyzeJavaTestFile(_file: string, text: string): TestFileModel {
  const decoded = decodeJavaLineEscapes(text);
  const src = readSource(decoded, JAVA_SYNTAX);
  const { reader, pending } = makeReader(decoded, src);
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

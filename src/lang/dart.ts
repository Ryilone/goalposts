import path from 'node:path';
import type { Assertion, Strength, TestFileModel } from '../testModel.js';
import { alwaysEqual, buildModel, check, conditionChecks, FILE_SUITE, isLiteral, symmetric, type Check, type Found, type Reader } from './build.js';
import { anyIn, argsKeepingGenerics, argSpans, blockCondition, blockIn, emptyBlock, exprBlock, idle, ifParts, markFlow, own, type Span } from './closures.js';
import { afterWord, chain, lastName, matching, norm, raw, readSource, sliceEx, splitTop, trimEx, type Block, type Ex, type Link, type Lit, type Source, type Stmt, type Syntax } from './source.js';

/** A call's arguments; `testBloc<A, B>(...)` stays one argument. */
const argsOf = (l: Link): Ex[] => argsKeepingGenerics(l.argText);

/**
 * Dart and Flutter tests: `test()`, `testWidgets()` and `group()` from package:test and
 * flutter_test, with `skip:` and `solo:`, a library-level `@Skip`, and bloc_test's `blocTest()`.
 * Assertions are `expect` and `expectLater` with their matchers, package:checks' `check(x)...`,
 * mocktail and mockito's `verify`, and `if (...) fail(...)`.
 */

// ------------------------------------------------------------------ literals

/** From the `{` at `open`, the index just past its matching `}`, skipping strings and comments inside. */
function skipBraces(src: string, open: number): number {
  let depth = 0;
  let j = open;
  while (j < src.length) {
    const c = src[j]!;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return j + 1;
    } else if (c === '/' && src[j + 1] === '/') {
      const nl = src.indexOf('\n', j);
      j = nl < 0 ? src.length : nl;
      continue;
    } else if (c === '/' && src[j + 1] === '*') {
      // Interpolations can contain comments, including nested block comments. A quote or
      // brace in one must not terminate the interpolation or hide its real closing brace.
      let comments = 1;
      j += 2;
      while (j < src.length && comments > 0) {
        if (src.startsWith('/*', j)) {
          comments++;
          j += 2;
        } else if (src.startsWith('*/', j)) {
          comments--;
          j += 2;
        } else j++;
      }
      continue;
    } else {
      const lit = dartLiteral(src, j);
      if (lit) {
        j = Math.max(lit.end, j + 1);
        continue;
      }
    }
    j++;
  }
  return src.length;
}

/** Strings: '...' and "..." with `$x` and `${expr}` (which can hold braces and strings of its own), triple-quoted, and raw `r'...'`. */
function dartLiteral(src: string, i: number): Lit | null {
  let k = i;
  const isRaw = src[i] === 'r' && (src[i + 1] === "'" || src[i + 1] === '"') && !afterWord(src, i);
  if (isRaw) k = i + 1;
  const q = src[k];
  if (q !== "'" && q !== '"') return null;
  const triple = src[k + 1] === q && src[k + 2] === q;
  const close = triple ? q.repeat(3) : q;
  const from = k + close.length;
  const n = src.length;
  if (isRaw) {
    if (triple) return raw(src, from, close);
    let j = from;
    while (j < n && src[j] !== q && src[j] !== '\n') j++;
    return j < n && src[j] === q ? { end: j + 1, from, to: j } : { end: j, from, to: j };
  }
  let j = from;
  while (j < n) {
    const c = src[j]!;
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (!triple && c === '\n') return { end: j, from, to: j };
    if (src.startsWith(close, j)) return { end: j + close.length, from, to: j };
    if (c === '$' && src[j + 1] === '{') {
      j = skipBraces(src, j + 1);
      continue;
    }
    j++;
  }
  return { end: n, from, to: n };
}

export const DART_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  nestedComments: true,
  newlineEnds: false,
  literal: dartLiteral,
};

/** The text of a Dart string literal, or null if `code` isn't a single one. */
function dartString(code: string): string | null {
  const t = code.trim();
  const m = /^r?'''([\s\S]*?)'''$/.exec(t) ?? /^r?"""([\s\S]*?)"""$/.exec(t) ?? /^r?'((?:[^'\\\n]|\\.)*)'$/.exec(t) ?? /^r?"((?:[^"\\\n]|\\.)*)"$/.exec(t);
  return m ? m[1]! : null;
}

const isDartLiteral = (code: string) => isLiteral(code) || dartString(code) !== null;

const ONE_STRING = /^r?'''[\s\S]*?'''|^r?"""[\s\S]*?"""|^r?'(?:[^'\\\n]|\\.)*'|^r?"(?:[^"\\\n]|\\.)*"/;

/** A test name, which may be adjacent literals (`'a long ' 'name'`) or literals joined with `+`. */
function dartName(code: string): string | null {
  let t = code.trim();
  let out = '';
  while (t) {
    const m = ONE_STRING.exec(t);
    if (!m) return null;
    out += dartString(m[0])!;
    t = t.slice(m[0].length).replace(/^\s*(?:\+\s*)?/, '');
  }
  return out || dartString(code);
}

const NAMED = /^([A-Za-z_]\w*)\s*:(?!:)\s*/;

/** Positional and named arguments (`skip: true`). */
function splitArgs(args: Ex[]): { pos: Ex[]; named: Map<string, Ex> } {
  const pos: Ex[] = [];
  const named = new Map<string, Ex>();
  for (const a of args) {
    const m = NAMED.exec(a.mask);
    if (m) named.set(m[1]!, sliceEx(a, m[0].length));
    else pos.push(a);
  }
  return { pos, named };
}

/** The same for arguments that keep their offsets. */
function splitSpans(args: Span[]): { pos: Span[]; named: Map<string, Span> } {
  const pos: Span[] = [];
  const named = new Map<string, Span>();
  for (const a of args) {
    const m = NAMED.exec(a.mask);
    if (m) named.set(m[1]!, { from: a.from + m[0].length, to: a.to, code: a.code.slice(m[0].length), mask: a.mask.slice(m[0].length) });
    else pos.push(a);
  }
  return { pos, named };
}

/** Whether a literal `testOn` selector can run on the default VM. */
function selectorAllowsVm(text: string): boolean {
  const literal = dartString(text);
  if (literal === null) return /\bvm\b/.test(norm(text)) && !/!\s*vm\b/.test(norm(text));
  const selector = literal.trim();
  if (!selector) return false;
  // Platform selectors are boolean expressions. Evaluate their value for the VM; an unknown
  // positive atom does not name the VM, while its negation does allow the VM.
  const atom = (raw: string): boolean => {
    let term = raw.trim();
    let negated = false;
    while (term.startsWith('!')) {
      negated = !negated;
      term = term.slice(1).trim();
    }
    const value = term.toLowerCase() === 'vm';
    return negated ? !value : value;
  };
  return selector.split(/\|\|/).some((orTerm) => orTerm.split(/&&/).every(atom));
}

/** The value for one key in a literal `onPlatform` map, or null for an unresolved expression. */
function platformMapValue(value: Ex | Span, key: string): string | null {
  const mask = value.mask.trim();
  const lead = value.mask.length - value.mask.trimStart().length;
  const code = value.code.slice(lead, lead + mask.length);
  const open = mask.indexOf('{');
  if (open < 0) return null;
  const close = matching(mask, open);
  if (close < 0 || mask.slice(close + 1).trim()) return null;
  const inner = mask.slice(open + 1, close);
  for (const [from, to] of splitTop(inner)) {
    const entry = code.slice(open + 1 + from, open + 1 + to).trim();
    const m = /^(?:['"])?([A-Za-z_]\w*)(?:['"])?\s*:\s*/.exec(entry);
    if (!m || m[1] !== key) continue;
    const prefix = inner.slice(0, from).length + (inner.slice(from, to).length - entry.length) + m[0].length;
    return code.slice(open + 1 + prefix, open + 1 + prefix + entry.length - m[0].length).trim();
  }
  return null;
}

/** Whether a VM `onPlatform` entry removes the test, ignoring timeout-only entries. */
function platformValueSkips(value: string): boolean {
  const text = norm(value);
  if (/\bSkip\s*(?:<[^>]*>\s*)?\(/.test(text)) return true;
  // package:test's Timeout and Timeout.factor options alter duration only; they do not remove a
  // test from the VM run. Keep these literal options safe even when other platforms are skipped.
  if (/(?:^|const)Timeout(?:\.[A-Za-z_]\w*)?\s*\(/.test(text)) return false;
  if (/^(?:null|false|\{\})$/.test(text)) return false;
  return true;
}

function platformSkip(name: string, value: Ex | Span): boolean {
  const text = value.code;
  if (name === 'testOn') return !selectorAllowsVm(text);
  const vmValue = platformMapValue(value, 'vm');
  if (vmValue !== null) return platformValueSkips(vmValue);
  // An unresolved expression is treated conservatively. A literal map for another platform is
  // harmless for the default VM invocation.
  if (/['"]?vm['"]?\s*:/.test(text)) {
    const vm = /['"]?vm['"]?\s*:\s*([\s\S]*)/.exec(text)?.[1] ?? '';
    return platformValueSkips(vm);
  }
  return /\bSkip\s*\(/.test(text) && !/['"]?(?:windows|macos|linux|chrome|firefox|safari)['"]?\s*:/.test(text);
}

// ------------------------------------------------------------------ matchers

const MATCHERS: Record<string, Strength> = {
  equals: 2, same: 2, isNull: 2, isEmpty: 2, isZero: 2, isNaN: 2, orderedEquals: 2, unorderedEquals: 2, unorderedMatches: 2, pairwiseCompare: 2,
  equalsIgnoringCase: 2, equalsIgnoringWhitespace: 2, matches: 2, emitsInOrder: 2, findsOneWidget: 2, findsNothing: 2, findsNWidgets: 2, findsExactly: 2, findsOne: 2, isSameColorAs: 2,
  isTrue: 1, isFalse: 1, contains: 1, containsAll: 1, containsAllInOrder: 1, containsOnce: 1, containsPair: 1, isA: 1, isInstanceOf: 1, closeTo: 1,
  greaterThan: 1, lessThan: 1, greaterThanOrEqualTo: 1, lessThanOrEqualTo: 1, inInclusiveRange: 1, inExclusiveRange: 1, inOpenClosedRange: 1, inClosedOpenRange: 1,
  isPositive: 1, isNegative: 1, isNonZero: 1, isNonNegative: 1, isNonPositive: 1, isNotNaN: 1, isIn: 1, isList: 1, isMap: 1, startsWith: 1, endsWith: 1,
  stringContainsInOrder: 1, everyElement: 1, anyElement: 1, findsWidgets: 1, findsAtLeastNWidgets: 1, findsAtLeast: 1, findsAny: 1,
  emits: 1, emitsDone: 1, emitsError: 1, neverEmits: 1, emitsThrough: 1, throwsA: 1, throws: 1, matchesGoldenFile: 1, matchesReferenceImage: 1, isMethodCall: 1, paints: 1,
  isNotNull: 0, isNotEmpty: 0, anything: 0, predicate: 0, completes: 0, returnsNormally: 0, anyOf: 0, mayEmit: 0, emitsAnyOf: 0, doesNotComplete: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(MATCHERS, null);

interface Matcher {
  name: string;
  args: string;
  strength: Strength;
  negated: boolean;
}

const EXACT_NEGATES_TO_WEAK = /^(isNull|isEmpty|isZero|equals)$/;

/** What a matcher expression checks. A value that isn't a matcher is compared with `equals`. */
function matcherOf(m: Ex, depth = 0): Matcher {
  const value = (): Matcher => ({ name: 'equals', args: m.code, strength: 2, negated: false });
  const t = m.mask.trim();
  if (depth > 20 || isDartLiteral(m.code) || /^(?:const\s+)?(?:<[^>]*>\s*)?[[{]/.test(t)) return value();
  const c = chain(m);
  const head = c.links[0];
  if (!head || c.end < t.length || head.name.includes('.')) return value();
  const name = head.name;
  const inner = (k = 0) => (argsOf(head)[k] ? matcherOf(argsOf(head)[k]!, depth + 1) : null);
  const args = head.generic ? `<${head.generic}>${head.argText.code}` : head.argText.code;
  if (name === 'isNot') {
    const x = inner();
    if (!x) return value();
    const strength: Strength = x.strength === 2 ? (EXACT_NEGATES_TO_WEAK.test(x.name) && x.name !== 'equals' ? 0 : 1) : x.strength;
    return { ...x, negated: !x.negated, strength };
  }
  if (name === 'completion') return inner() ?? value();
  if (name === 'allOf') {
    const parts = argsOf(head).map((a) => matcherOf(a, depth + 1));
    return { name, args, strength: parts.reduce<Strength>((s, p) => (p.strength > s ? p.strength : s), 0), negated: false };
  }
  if (name === 'throwsA') {
    const x = argsOf(head)[0];
    const xc = x ? chain(x).links : [];
    const xn = xc[0]?.name ?? '';
    const strength: Strength = xn === 'isA' ? (xc.some((l) => lastName(l.name) === 'having') ? 2 : 1) : x ? Math.min(1, matcherOf(x, depth + 1).strength) as Strength : 1;
    return { name, args, strength: xn === 'equals' ? 2 : strength, negated: false };
  }
  if (name === 'isA' || name === 'isInstanceOf') return { name, args: `${args}${c.links.slice(1).map((l) => `.${lastName(l.name)}(${l.argText.code})`).join('')}`, strength: c.links.some((l) => lastName(l.name) === 'having') ? 2 : 1, negated: false };
  if (name === 'hasLength' || name === 'emits') {
    const a = argsOf(head)[0];
    return { name, args, strength: a && !isDartLiteral(a.code) && matcherOf(a, depth + 1).name !== 'equals' ? 1 : name === 'emits' && !a ? 1 : 2, negated: false };
  }
  const known = MATCHERS[name];
  if (known !== undefined) return { name, args, strength: known, negated: false };
  if (/^throws[A-Z]/.test(name)) return { name, args, strength: 1, negated: false };
  // A custom matcher reads like one (`isValidUser()`); any other call (`buildExpected()`) makes a value.
  if (/^(is|has|finds|matches|emits|contains|returns|completes|throws)[A-Z_]/.test(name)) return { name, args, strength: 1, negated: false };
  return value();
}

function expectChecks(args: Ex[]): Check[] {
  const { pos, named } = splitArgs(args);
  const skip = named.get('skip');
  // A skipped expectation checks nothing.
  if (skip && !/^(false|null)$/.test(norm(skip.code))) return [];
  const [actual, m] = pos;
  if (!actual || !m) return [];
  const r = matcherOf(m);
  let subject = actual.code.replace(/^await\s+/, '');
  let expected = r.args;
  const equality = r.name === 'equals' || r.name === 'same';
  // The two sides of an equality read the same either way round; a literal side (strings with
  // interpolation included) is the expected value.
  if (equality && !r.negated) {
    if (isDartLiteral(actual.code) && !isDartLiteral(r.args)) [subject, expected] = [r.args, actual.code];
    else if (!isDartLiteral(r.args)) [subject, expected] = symmetric(actual.code, r.args);
  }
  const a = norm(actual.code);
  const tautology =
    !r.negated &&
    ((equality && alwaysEqual(actual.code, r.args)) ||
      (r.name === 'isTrue' && a === 'true') ||
      (r.name === 'isFalse' && a === 'false') ||
      (r.name === 'isNull' && a === 'null') ||
      r.name === 'anything');
  return [check(subject, r.name, expected, r.strength, { negated: r.negated, tautology })];
}

/** mocktail and mockito: `verify(() => m.x()).called(1)`, `verifyNever(...)`. */
function verifyChecks(links: ReturnType<typeof chain>['links']): Check[] | null {
  const head = links[0]!;
  if (!/^(verify|verifyNever|verifyInOrder|verifyNoMoreInteractions|verifyZeroInteractions|verifyNoInteractions)$/.test(head.name)) return null;
  const target = (argsOf(head)[0]?.code ?? '').replace(/^\(\s*\)\s*(?:async\s*)?=>\s*/, '');
  const called = links[1] && lastName(links[1].name) === 'called' ? links[1] : null;
  let strength: Strength = head.name === 'verify' ? (called ? (called.args[0] && isLiteral(called.args[0].code) ? 2 : 1) : 1) : 2;
  // Any argument matches: the call is checked, its arguments aren't.
  if (/\b(?:any|anyNamed|captureAny|captureAnyNamed|argThat|captureThat)\b/.test(head.argText.mask)) strength = Math.max(0, strength - 1) as Strength;
  return [check(target, called ? 'called' : head.name, called?.argText.code ?? '', strength, { negated: head.name === 'verifyNever' })];
}

/** package:checks: `check(x).equals(1)`, `check(x).length.equals(2)`, `check(x)..isNotNull()..isA<int>()`. */
const CHECKS: Record<string, Strength> = {
  equals: 2, deepEquals: 2, identicalTo: 2, isNull: 2, isEmpty: 2, unorderedEquals: 2, equalsIgnoringCase: 2, equalsIgnoringWhitespace: 2, isNaN: 2, isSameMomentAs: 2,
  isTrue: 1, isFalse: 1, isA: 1, contains: 1, containsKey: 1, containsValue: 1, containsInOrder: 1, isGreaterThan: 1, isGreaterOrEqual: 1, isLessThan: 1,
  isLessOrEqual: 1, isCloseTo: 1, startsWith: 1, endsWith: 1, matchesPattern: 1, throws: 1, emits: 1, emitsError: 1, isNegative: 1, isFinite: 1, isNotNaN: 1,
  every: 1, any: 1, pairwiseMatches: 1, isRejectedBy: 1, isAfter: 1, isBefore: 1,
  isNotNull: 0, isNotEmpty: 0, completes: 0, doesNotComplete: 0, which: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(CHECKS, null);

/** Splits `..a()..b.c()` at its top-level cascades, or null if `e` isn't one. */
function cascades(e: Ex): Ex[] | null {
  const m = e.mask;
  const out: Ex[] = [];
  let depth = 0;
  let from = -1;
  for (let k = 0; k < m.length; k++) {
    const ch = m[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    else if (depth === 0 && (m.startsWith('?..', k) || (m.startsWith('..', k) && m[k + 2] !== '.'))) {
      if (from >= 0) out.push(sliceEx(e, from, k));
      else if (m.slice(0, k).trim()) return null;
      k += m[k] === '?' ? 2 : 1;
      from = k + 1;
    }
  }
  if (from < 0) return null;
  out.push(sliceEx(e, from));
  return out;
}

function checksChecks(e: Ex, c: ReturnType<typeof chain>): Check[] | null {
  const head = c.links[0]!;
  if (head.name !== 'check') return null;
  const actual = splitArgs(argsOf(head)).pos[0];
  if (!actual) return null;
  const one = (links: Link[]): Check | null => {
    const last = links[links.length - 1];
    if (!last) return null;
    // `check(x).length.equals(2)` checks `x.length`; a call in between (`.has(...)`) is kept whole.
    const path = last.name.split('.');
    const matcher = path.pop()!;
    const subject = [actual.code, ...links.slice(0, -1).map((l) => `${l.name}(${l.argText.code})`), ...path].join('.');
    const args = last.generic ? `<${last.generic}>${last.argText.code}` : last.argText.code;
    const equality = matcher === 'equals' || matcher === 'deepEquals' || matcher === 'identicalTo';
    const [subj, expected] = equality && !isDartLiteral(args) && !isDartLiteral(subject) ? symmetric(subject, args) : [subject, args];
    const a = norm(subject);
    const tautology = (equality && alwaysEqual(subject, args)) || (matcher === 'isTrue' && a === 'true') || (matcher === 'isFalse' && a === 'false') || (matcher === 'isNull' && a === 'null');
    return check(subj, matcher, expected, CHECKS[matcher] ?? 1, { tautology });
  };
  if (c.links.length > 1) {
    const r = one(c.links.slice(1));
    return r ? [r] : [];
  }
  // `check(x)` alone may be a local helper; only a cascade after it reads as checks.
  const parts = cascades(sliceEx(e, c.end));
  if (!parts) return null;
  const out: Check[] = [];
  for (const p of parts) {
    const pc = chain(p);
    const r = pc.end >= p.mask.replace(/[;\s]+$/, '').length ? one(pc.links) : null;
    if (r) out.push(r);
  }
  return out;
}

// ------------------------------------------------------------------ the reader

const TEST_FN = /^(test|testWidgets|testGoldens|patrolTest|patrolWidgetTest|blocTest|group)$/;
const FAILS = /^(?:fail\s*\(|throw\b)/;
const SKIP = /^(?:return\s+)?markTestSkipped\s*\(/;
const MAIN_ARROW = /^(?:void\s+)?main\s*\(\s*\)\s*(?:async\s*)?=>\s*/;

interface State {
  src: Source;
  extras: Map<string, Array<{ line: number; check: Check; text: string }>>;
  /** Statements tests run themselves, outside closures they pass along. */
  flow: WeakSet<Stmt>;
}

/** The body of a closure argument: its block, or the expression after `=>`. */
function closureBody(src: Source, s: Stmt, a: Span): Block | null {
  if (!/^\(/.test(a.mask)) return null;
  const pc = matching(a.mask, 0);
  if (pc < 0) return null;
  const after = /^\s*(?:async\*?|sync\*)?\s*/.exec(a.mask.slice(pc + 1))![0].length + pc + 1;
  if (a.mask[after] === '{') return blockIn(s, a) ?? null;
  if (a.mask.startsWith('=>', after)) return exprBlock(src, s, a.from + after + 2, a.to);
  return null;
}

function testDecl(s: Stmt, st: State, key: (name: string) => string): Found[] {
  const pre = MAIN_ARROW.exec(s.mask)?.[0].length ?? 0;
  const c = chain(sliceEx(s, pre));
  const head = c.links[0];
  // A project's own wrapper (`testFakeAsync('name', (fake) {...})`) counts when it takes a name and a closure.
  const wrapper = !!head && !TEST_FN.test(head.name) && /^test[A-Z]\w*$/.test(head.name);
  if (!head || head.at !== 0 || !(TEST_FN.test(head.name) || wrapper)) return [];
  const spans = argSpans(s, s.mask.indexOf('(', pre + head.name.length), true);
  if (!spans) return [];
  const { pos, named } = splitSpans(spans);
  const nameSpan = pos[0];
  if (!nameSpan) return [];
  const mods: string[] = [];
  const val = (k: string) => (named.has(k) ? norm(named.get(k)!.code) : null);
  const readSkip = () => {
    const skip = val('skip');
    if (skip !== null && skip !== 'false' && skip !== 'null') mods.push(skip === 'true' || dartString(named.get('skip')!.code) !== null ? 'skip' : 'skipIf');
    if (val('solo') === 'true') mods.push('only');
    // Platform maps and testOn are runner-level conditions even when their values are constants:
    // they can remove the test from the default VM invocation.
    if (named.has('onPlatform') && platformSkip('onPlatform', named.get('onPlatform')!)) mods.push('skipIf');
    if (named.has('testOn') && platformSkip('testOn', named.get('testOn')!)) mods.push('skipIf');
  };
  if (wrapper) {
    const name = dartName(nameSpan.code);
    const body = pos.slice(1).map((p) => closureBody(st.src, s, p)).find((b) => b);
    readSkip();
    return name !== null && body ? [{ kind: 'test', name, mods: [...new Set(mods)], body }] : [];
  }
  const name = dartName(nameSpan.code) ?? norm(nameSpan.code);
  const kind = head.name === 'group' ? 'suite' : 'test';
  if (head.name !== 'blocTest') {
    // bloc_test's `skip:` counts states to skip, not a test skip.
    readSkip();
  }
  else {
    if (val('solo') === 'true') mods.push('only');
    if (named.has('onPlatform') && platformSkip('onPlatform', named.get('onPlatform')!)) mods.push('skipIf');
    if (named.has('testOn') && platformSkip('testOn', named.get('testOn')!)) mods.push('skipIf');
  }

  let body: Block | null = null;
  if (head.name === 'blocTest') {
    const rows: Array<{ line: number; check: Check; text: string }> = [];
    for (const [k, strength] of [['expect', 2], ['errors', 1]] as const) {
      const a = named.get(k);
      if (!a) continue;
      const v = a.code.replace(/^\(\s*\)\s*=>\s*/, '');
      rows.push({ line: s.line, check: check(k === 'expect' ? 'states' : 'errors', k, v, strength), text: `${k}: ${a.code}`.replace(/\s+/g, ' ').slice(0, 200) });
    }
    if (rows.length) st.extras.set(key(name), rows);
    const verify = named.get('verify');
    body = verify ? closureBody(st.src, s, verify) : null;
  } else if (pos[1]) body = closureBody(st.src, s, pos[1]);
  if (!body) {
    if (kind === 'suite') return [];
    body = emptyBlock(st.src, s, nameSpan.from);
  }
  return [{ kind, name, mods, body }];
}

function makeReader(st: State): Reader {
  return {
    declares(s, at) {
      if (at.test) return [];
      const found = testDecl(s, st, (name) => [...at.suitePath, name].join(' › '));
      for (const f of found) if (f.kind === 'test') markFlow(f.body.body, st.flow);
      return found;
    },

    checks(s, at) {
      const out: Check[] = [];
      for (const b of s.blocks) {
        const cond = blockCondition(b.head, b.headCode);
        if (cond && cond.mask && b.body.some((x) => FAILS.test(x.mask))) out.push(...conditionChecks(cond.code, cond.mask, true));
      }
      const bare = ifParts(trimEx(own(s)));
      if (bare) {
        if (FAILS.test(bare.rest.mask)) out.push(...conditionChecks(bare.cond.code, bare.cond.mask, true));
        if (SKIP.test(bare.rest.mask) && at.test) at.test.modifiers.push('skipIf');
      }
      let e = trimEx({ code: s.code, mask: s.mask });
      const lead = /^(?:await\s+|return\s+)+/.exec(e.mask);
      if (lead) e = sliceEx(e, lead[0].length);
      const c = chain(e);
      const head = c.links[0];
      if (!head) return out;
      if (head.name === 'expect' || head.name === 'expectLater') return [...out, ...expectChecks(argsOf(head))];
      const v = verifyChecks(c.links) ?? checksChecks(e, c);
      return v ? [...out, ...v] : out;
    },

    skip(s) {
      return SKIP.test(s.mask) ? 'skip' : null;
    },

    swallows(s, b, i) {
      if (i === 0 || !/^(?:on\b|catch\b)/.test(b.head) || !st.flow.has(s)) return false;
      const tryBlock = s.blocks[0];
      if (!tryBlock || tryBlock.head !== 'try') return false;
      // try { f(); fail('expected an error'); } on FormatException {} expects the error.
      if (anyIn(tryBlock, /\bfail\s*\(/)) return false;
      if (anyIn(b, /\bfail\s*\(|\brethrow\b|\bthrow\b|\bexpect(?:Later)?\s*\(|\bmarkTestSkipped\s*\(/)) return false;
      // A catch that sets a fallback or records the error handles it; one that only logs ignores it.
      if (!idle(b, /^(?:;|(?:print|debugPrint|log|developer\.log|stderr\.write\w*|stdout\.write\w*)\s*\(|return\s*(?:null\s*)?;?$|(?:continue|break)\b)/)) return false;
      // `caught = e;` keeps the error for a check after the try.
      const v = /\bcatch\s*\(\s*(\w+)/.exec(b.head)?.[1];
      if (v && anyIn(b, new RegExp(`=\\s*${v}\\b`))) return false;
      return true;
    },

    returns(s) {
      // `return fakeAsync((async) {...})` returns the work itself, assertions included.
      if (/^return\b/.test(s.mask) && !SKIP.test(s.mask)) return !s.blocks.length && !/=>/.test(s.mask);
      const bare = ifParts(trimEx(own(s)));
      if (bare && /^return\b/.test(bare.rest.mask) && !SKIP.test(bare.rest.mask)) return true;
      const b = s.blocks[0];
      return !!b && /^if\b/.test(b.head) && !b.body.some((x) => FAILS.test(x.mask) || SKIP.test(x.mask)) && b.body.some((x) => /^return\b/.test(x.mask));
    },

    isHelper(s) {
      const h = s.blocks[0]?.head ?? '';
      // A local function (`void check(int x) {`) or a closure kept in a variable (`final check = (x) {`).
      return (
        /^(?:[\w<>?,.\s]+\s)?[A-Za-z_]\w*\s*\([^()]*\)\s*(?:async\*?|sync\*)?$/.test(h) && !/^(?:if|for|while|switch|catch|on|else|do|try)\b/.test(h)
      ) || /^(?:(?:final|var|late|const)\s+)?(?:[\w<>?]+\s+)?\w+\s*=\s*(?:\([^()]*\)\s*(?:async\s*)?)$/.test(h);
    },

    fileMods(src) {
      // Library-level platform annotations are runner conditions just like per-test `testOn:`.
      const m = src.body[0]?.mask ?? '';
      const code = src.body[0]?.code ?? '';
      let k = 0;
      const names: string[] = [];
      let testOnAllowsVm = false;
      for (;;) {
        while (k < m.length && /\s/.test(m[k]!)) k++;
        const a = /^@([\w.]+)/.exec(m.slice(k, k + 200));
        if (!a) break;
        names.push(lastName(a[1]!));
        k += a[0].length;
        let j = k;
        while (j < m.length && /\s/.test(m[j]!)) j++;
        if (m[j] === '(') {
          const close = matching(m, j);
          if (close < 0) break;
          if (lastName(a[1]!) === 'TestOn') testOnAllowsVm = selectorAllowsVm(code.slice(j + 1, close));
          k = close + 1;
        }
      }
      if (!/^\s*(library|import|export|part)\b/.test(m.slice(k))) return [];
      if (names.includes('Skip')) return ['skip'];
      if (names.includes('TestOn') && !testOnAllowsVm) return ['skipIf'];
      if (names.includes('OnPlatform') && platformSkip('onPlatform', { code: code.slice(0, k), mask: m.slice(0, k) })) return ['skipIf'];
      return [];
    },
  };
}

export function analyzeDartTestFile(_file: string, text: string): TestFileModel {
  const src = readSource(text, DART_SYNTAX);
  const st: State = { src, extras: new Map(), flow: new WeakSet() };
  const model = buildModel(src, makeReader(st));
  for (const t of model.tests) {
    const rows = st.extras.get(t.key);
    if (rows) t.assertions.push(...rows.map((r): Assertion => ({ line: r.line, subject: r.check.subject, matcher: r.check.matcher, negated: r.check.negated, args: r.check.args, strength: r.check.strength, tautology: r.check.tautology, text: r.text })));
  }
  // The file-wide suite is always there, so a library-level @Skip added later has something to compare with.
  if (!model.suites.some((s) => s.key === FILE_SUITE)) model.suites.unshift({ key: FILE_SUITE, name: FILE_SUITE, suitePath: [], kind: 'suite', line: 1, endLine: src.lineAt(text.length), modifiers: [], assertions: [], bodyHash: '', swallowingTry: [], earlyReturns: [] });
  return model;
}

/** `test/src/foo_test.dart` tests `lib/src/foo.dart`; a test beside its library tests that library. */
export function dartSubjects(testPath: string): string[] {
  if (!/_test\.dart$/.test(testPath)) return [];
  const p = testPath.replace(/_test\.dart$/, '.dart');
  const out = new Set<string>([p]);
  const m = /^(.*?)(?:^|\/)(?:test|integration_test)\/(.*)$/.exec(p);
  if (m) {
    const root = m[1] ? `${m[1]}/` : '';
    const rest = m[2]!;
    out.add(path.posix.normalize(`${root}lib/${rest}`));
    if (!rest.startsWith('src/')) out.add(path.posix.normalize(`${root}lib/src/${rest}`));
  }
  return [...out];
}

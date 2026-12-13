import type { Assertion, Strength, TestFileModel } from '../testModel.js';
import { alwaysEqual, buildModel, check, conditionChecks, isLiteral, isTrueLiteral, symmetric, type Check, type Found, type Reader } from './build.js';
import { blankDirectives, unknownConditionalLines } from './directives.js';
import { chain, lastName, matching, norm, quoted, readSource, splitTop, walk, type Block, type Ex, type Link, type Lit, type Source, type Stmt, type Syntax } from './source.js';

/**
 * C# tests in xUnit, NUnit and MSTest: methods marked `[Fact]`, `[Theory]`, `[Test]`,
 * `[TestCase]` or `[TestMethod]`, with each `[InlineData]`, `[TestCase]` or `[DataRow]` row
 * counted as one check. Assertions are the frameworks' Assert classes, NUnit's constraint model,
 * FluentAssertions, Shouldly, and Moq and NSubstitute verifications.
 */

// ------------------------------------------------------------------ syntax

/** The rest of an interpolation hole `{...}` from `k`, stepping over nested strings. Returns the index after its `}`. */
function skipHole(src: string, k: number): number {
  let depth = 0;
  while (k < src.length) {
    const ch = src[k]!;
    const lit = ch === '"' || ch === "'" || ch === '$' || ch === '@' ? csLiteral(src, k) : null;
    if (lit) {
      k = Math.max(lit.end, k + 1);
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === '}') {
      if (depth === 0) return k + 1;
      depth--;
    } else if (ch === ':' && depth === 0 && src[k + 1] !== ':' && src[k - 1] !== ':') {
      // A format clause such as `{x:N2}` runs to the closing brace as plain text.
      const close = src.indexOf('}', k);
      return close < 0 ? src.length : close + 1;
    }
    k++;
  }
  return src.length;
}

/** A string that starts with the quote at `q`: regular or verbatim, interpolated or not. */
function csString(src: string, q: number, verbatim: boolean, interpolated: boolean): Lit {
  let k = q + 1;
  while (k < src.length) {
    const ch = src[k]!;
    if (!verbatim && ch === '\\') {
      k += 2;
      continue;
    }
    if (!verbatim && ch === '\n') return { end: k, from: q + 1, to: k };
    if (ch === '"') {
      if (verbatim && src[k + 1] === '"') {
        k += 2;
        continue;
      }
      return { end: k + 1, from: q + 1, to: k };
    }
    if (interpolated && ch === '{') {
      if (src[k + 1] === '{') {
        k += 2;
        continue;
      }
      k = skipHole(src, k + 1);
      continue;
    }
    k++;
  }
  return { end: src.length, from: q + 1, to: src.length };
}

/**
 * C# literals: "..." with escapes, verbatim @"..." where "" is a quote, interpolated $"...{x}...",
 * $@ and @$, raw """...""" with three or more quotes (and $$"""...{{x}}..."""), and 'x' chars.
 */
let invalidDollarSource = '';
let invalidDollarFrom = -1;
let invalidDollarTo = -1;

function csLiteral(src: string, i: number): Lit | null {
  const c = src[i];
  if (c === "'") return quoted(src, i, "'");
  if (src === invalidDollarSource && i >= invalidDollarFrom && i < invalidDollarTo) return null;
  let j = i;
  let dollars = 0;
  let verbatim = false;
  while (src[j] === '$' || src[j] === '@') {
    if (src[j] === '$') dollars++;
    else if (verbatim) return null;
    else verbatim = true;
    j++;
  }
  if (src[j] !== '"') {
    if (dollars > 0) {
      invalidDollarSource = src;
      invalidDollarFrom = i;
      invalidDollarTo = j;
    }
    return null;
  }
  invalidDollarSource = '';
  invalidDollarFrom = -1;
  invalidDollarTo = -1;
  if (j > i && /[\w]/.test(src[i - 1] ?? '')) return null;
  let quotes = 0;
  while (src[j + quotes] === '"') quotes++;
  if (quotes >= 3 && !verbatim) {
    const closer = '"'.repeat(quotes);
    const k = src.indexOf(closer, j + quotes);
    if (k < 0) return { end: src.length, from: j + quotes, to: src.length };
    // A raw string can end with more quotes than it opened with only by mistake; take them all.
    let end = k + quotes;
    while (src[end] === '"') end++;
    return { end, from: j + quotes, to: k };
  }
  return csString(src, j, verbatim, dollars > 0);
}

export const CSHARP_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  newlineEnds: false,
  literal: csLiteral,
};

/** Reads C# source: `#region`, `#pragma` and the other directive lines are blanked first, and so is an `#else` branch. */
export function readCSharp(text: string): Source {
  const first = readSource(text, CSHARP_SYNTAX);
  return readSource(blankDirectives(text, first.mask, false), CSHARP_SYNTAX);
}

// ------------------------------------------------------------------ small helpers

const ex = (code: string, mask: string): Ex => ({ code, mask });

/** A span of an Ex with no trimming, so offsets stay known. */
const part = (e: Ex, from: number, to = e.mask.length): Ex => ({ code: e.code.slice(from, to), mask: e.mask.slice(from, to) });

function trimmed(e: Ex): Ex {
  const lead = e.mask.length - e.mask.trimStart().length;
  const len = e.mask.trim().length;
  return { code: e.code.slice(lead, lead + len), mask: e.mask.slice(lead, lead + len) };
}

/** Index of the first match of `re` (a sticky-free regex) at bracket depth 0 of `mask`, or -1. */
function topLevel(mask: string, re: RegExp): number {
  let depth = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && re.test(mask.slice(k, k + 80))) return k;
  }
  return -1;
}

/** How many `(` and `[` are open at offset `end` of `mask`. */
function depthAt(mask: string, end: number): number {
  let depth = 0;
  for (let k = 0; k < end; k++) {
    const ch = mask[k]!;
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
  }
  return depth;
}

/** The first brace whose header is not inside a parameter/attribute bracket. */
function firstTopLevelBlock(s: Stmt): Block | undefined {
  let depth = 0;
  let next = 0;
  const blocks = s.blocks;
  for (let k = 0; k < s.mask.length && next < blocks.length; k++) {
    if (k === blocks[next]!.open - s.start) {
      if (depth === 0) return blocks[next];
      next++;
      continue;
    }
    const ch = s.mask[k]!;
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
  }
  return undefined;
}

/** Index of the bracket that opens the one closing at `close`, scanning back. */
function openOf(mask: string, close: number): number {
  const c = mask[close];
  const o = c === ')' ? '(' : c === ']' ? '[' : c === '>' ? '<' : c === '}' ? '{' : '';
  if (!o) return -1;
  let depth = 0;
  for (let k = close; k >= 0; k--) {
    if (mask[k] === c) depth++;
    else if (mask[k] === o) {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

const STRING_START = /^(?:\$*@?\$*"|@\$*")/;
const isStringArg = (e: Ex | undefined) => !!e && STRING_START.test(e.code.trim());
const named = (e: Ex) => /^@?(\w+)\s*[:=](?![:=>])/.exec(e.mask)?.[1] ?? null;
const positional = (args: Ex[]) => args.filter((a) => named(a) === null);
const namedArg = (args: Ex[], name: string): Ex | undefined => {
  const a = args.find((x) => named(x) === name);
  return a ? trimmed(part(a, a.mask.search(/[:=]/) + 1)) : undefined;
};

// ------------------------------------------------------------------ attributes and declarations

interface Attr {
  name: string;
  args: Ex[];
  text: string;
  /** Offset in the declaration. */
  at: number;
}

/** The `[...]` attribute lists at the start of a declaration, and where the declaration itself starts. */
function attributes(e: Ex): { attrs: Attr[]; rest: number } {
  const m = e.mask;
  const attrs: Attr[] = [];
  let k = 0;
  for (;;) {
    while (k < m.length && /\s/.test(m[k]!)) k++;
    if (m[k] !== '[') break;
    const close = matching(m, k);
    if (close < 0) break;
    for (const [a, b] of splitTop(m.slice(k + 1, close))) {
      let p = part(e, k + 1 + a, k + 1 + b);
      const lead = p.mask.length - p.mask.trimStart().length;
      let at = k + 1 + a + lead;
      p = trimmed(p);
      const target = /^\w+\s*:(?!:)\s*/.exec(p.mask);
      if (target) {
        p = part(p, target[0].length);
        at += target[0].length;
      }
      const link = chain(p).links[0];
      if (!link) continue;
      attrs.push({ name: lastName(link.name).replace(/Attribute$/, ''), args: link.args, text: p.code.replace(/\s+/g, ' ').trim(), at });
    }
    k = close + 1;
  }
  return { attrs, rest: k };
}

const NOT_A_NAME = /^(if|while|for|foreach|switch|using|lock|catch|fixed|nameof|typeof|sizeof|default|checked|unchecked|return|new|await|when|base|this)$/;

/** The method name in `public async Task Name<T>(params)`, or null when the text doesn't declare a method. */
function methodName(e: Ex): string | null {
  let m = e.mask.trim();
  // `void X<T>() where T : new()`: the constraints come after the parameters.
  const where = topLevel(m, /^where\s/);
  if (where > 0 && /\)\s*$/.test(m.slice(0, where))) m = m.slice(0, where).trimEnd();
  if (!m.endsWith(')')) return null;
  const open = openOf(m, m.length - 1);
  if (open <= 0) return null;
  let before = m.slice(0, open).trimEnd();
  if (before.endsWith('>')) {
    const g = openOf(before, before.length - 1);
    if (g <= 0) return null;
    before = before.slice(0, g).trimEnd();
  }
  const name = /@?(\w+)$/.exec(before);
  if (!name || NOT_A_NAME.test(name[1]!)) return null;
  const type = before.slice(0, before.length - name[0].length).trim();
  // A return type comes before the name; `x = Foo()` and `a.Foo()` are calls.
  if (!type || /[=.(,]$/.test(type) || /^(return|await|new|throw|else)$/.test(type)) return null;
  return name[1]!;
}

const TEST_ATTR = /^(Fact|Theory|Test|TestCase|TestCaseSource|TestMethod|DataTestMethod|Property|\w+Fact|\w+Theory|\w+TestMethod)$/;
const ROW_ATTR = /^(InlineData|TestCase|DataRow)$/;
const CLASS = /^(?:(?:public|internal|private|protected|static|sealed|abstract|partial|unsafe|file|new|readonly|ref)\s+)*(?:class|record(?:\s+class|\s+struct)?|struct)\s+@?(\w+)/;
const MSTEST_METHOD = /^(TestMethod|DataTestMethod)$/;
const CONDITION_ATTR = /(?:Condition|Platform|Culture|SetCulture|RequiresThread)/;

function nonEmptyArg(a: Ex | undefined): boolean {
  if (!a) return false;
  const value = norm(a.code);
  return value !== '' && value !== 'null' && value !== '""' && value !== "''";
}

function classTestAttributes(body: Block): Attr[] {
  const out: Attr[] = [];
  for (const member of body.body) {
    const parsed = attributes(ex(member.code, member.mask));
    out.push(...parsed.attrs.filter((a) => TEST_ATTR.test(a.name) || ROW_ATTR.test(a.name)));
  }
  return out;
}

function classMods(declaration: string, attrs: Attr[], body: Block): string[] {
  const methods = classTestAttributes(body);
  if (!methods.length) return attrMods(attrs);
  const mods = attrMods(attrs);
  const hasTestClass = attrs.some((a) => /^(?:TestClass|\w+TestClass)$/.test(a.name));
  const hasMSTest = methods.some((a) => MSTEST_METHOD.test(a.name));
  const hasOtherFramework = methods.some((a) => !MSTEST_METHOD.test(a.name));
  const isPublic = /\bpublic\b/.test(declaration) || !/\b(?:internal|private|protected|file)\b/.test(declaration);
  const isAbstract = /\babstract\b/.test(declaration) && !/\b(?:sealed|static)\b/.test(declaration);
  // MSTest discovers methods only under [TestClass].  xUnit/NUnit also need a
  // concrete public fixture; a helper class with no test attributes is left
  // alone above to avoid turning ordinary production classes into skips.
  if ((hasMSTest && !hasTestClass && !hasOtherFramework && !attrs.some((a) => a.name === 'TestFixture')) || isAbstract || !isPublic) mods.push('skip');
  return [...new Set(mods)];
}

/** skip, skipIf or nothing, from a test's or class's attributes. */
function attrMods(attrs: Attr[]): string[] {
  const mods: string[] = [];
  for (const a of attrs) {
    if (a.name === 'Ignore' || a.name === 'Explicit') mods.push('skip');
    else if (CONDITION_ATTR.test(a.name)) mods.push('skipIf');
    else if (/ExpectedException$/.test(a.name)) {
      const type = positional(a.args)[0]?.code ?? '';
      const allowDerived = namedArg(a.args, 'AllowDerivedTypes');
      const broad = /(?:typeof\s*\(\s*)?(?:global::)?(?:System\.)?(?:Exception|SystemException|AssertFailedException|UnitTestAssertException|AssertionException)\s*\)?/.test(norm(type));
      if (broad || (allowDerived && norm(allowDerived.code) === 'true') || /ExpectedException$/.test(a.name)) mods.push('fails');
    }
    else if (TEST_ATTR.test(a.name) || a.name === 'TestFixture' || a.name === 'TestClass') {
      const skip = namedArg(a.args, 'Skip');
      if (skip && norm(skip.code) !== 'null' && norm(skip.code) !== '""') mods.push('skip');
      // A named Ignore on a TestCase row is handled by rowRuns; applying it to
      // the whole method would hide the other rows too.
      if ((a.name === 'TestFixture' || (TEST_ATTR.test(a.name) && !ROW_ATTR.test(a.name))) && (nonEmptyArg(namedArg(a.args, 'Ignore')) || nonEmptyArg(namedArg(a.args, 'IgnoreReason')))) mods.push('skip');
      if (namedArg(a.args, 'SkipUnless') || namedArg(a.args, 'SkipWhen')) mods.push('skipIf');
      const explicit = namedArg(a.args, 'Explicit');
      if (explicit && norm(explicit.code) === 'true') mods.push('skip');
      if (/^Conditional(Fact|Theory)$/.test(a.name)) mods.push('skipIf');
    }
  }
  return [...new Set(mods)];
}

/** A row attribute that is skipped or ignored doesn't run, so it checks nothing. */
function rowRuns(a: Attr): boolean {
  if (namedArg(a.args, 'Skip') || namedArg(a.args, 'Ignore') || namedArg(a.args, 'IgnoreReason') || namedArg(a.args, 'IgnoreWith')) return false;
  const explicit = namedArg(a.args, 'Explicit');
  return !(explicit && norm(explicit.code) === 'true');
}

// ------------------------------------------------------------------ statements

const CONTROL = /^(?:else\s+)?(?:if|foreach|for|while|using|lock|fixed)\s*\(/;

/** Strips `if (...)`, `foreach (...)`, `else`, `await`, `return` and an assignment off the front of a statement. */
function peel(e: Ex): { e: Ex; conditional: boolean } {
  let cur = trimmed(e);
  let conditional = false;
  for (let guard = 0; guard < 30; guard++) {
    const m = cur.mask;
    const c = CONTROL.exec(m);
    if (c) {
      const close = matching(m, c[0].length - 1);
      if (close < 0) break;
      const rest = trimmed(part(cur, close + 1));
      if (!rest.mask || rest.mask.startsWith('{')) break;
      conditional = true;
      cur = rest;
      continue;
    }
    const label = /^(?:case\b[^:;{]*|default\s*)(?<!:):(?!:)\s*/.exec(m);
    if (label && label[0].length < m.length) {
      cur = trimmed(part(cur, label[0].length));
      continue;
    }
    const kw = /^(?:else|do|checked|unchecked|unsafe)\b\s*(?!\{)/.exec(m);
    if (kw && kw[0].length) {
      if (/^else|^do/.test(m)) conditional = true;
      cur = trimmed(part(cur, kw[0].length));
      continue;
    }
    const w = /^(?:await|return)\s+/.exec(m) ?? /^(?:(?:var|[\w.]+(?:<[^=;()]*>)?(?:\[\])?\??)\s+)?@?\w+\s*=(?![=>])\s*/.exec(m);
    if (w) {
      cur = trimmed(part(cur, w[0].length));
      continue;
    }
    break;
  }
  return { e: cur, conditional };
}

/** The condition inside a block head `if (cond)` or `else if (cond)`. */
function ifCondition(b: Block): Ex | null {
  const m = /^(?:else\s+)?if\s*\(/.exec(b.head);
  if (!m) return null;
  const close = matching(b.head, m[0].length - 1);
  if (close < 0 || b.head.slice(close + 1).trim()) return null;
  return trimmed(ex(b.headCode.slice(m[0].length, close), b.head.slice(m[0].length, close)));
}

const FAIL = /^(?:(?:Xunit\.|NUnit\.Framework\.)?Assert\.Fail\b|Assert\.True\s*\(\s*false\b|Assert\.False\s*\(\s*true\b|Assert\.IsTrue\s*\(\s*false\b|Fail\s*\(|throw\b)/;
const failsIn = (b: Block) => b.body.some((s) => FAIL.test(peel(ex(s.code, s.mask)).e.mask) || FAIL.test(s.mask.trim()));

// ------------------------------------------------------------------ assertion tables

type Spec = [strength: Strength, subject: number, expected: number, negated?: boolean];

/** Assert, ClassicAssert (NUnit) and MSTest's Assert: strength, subject argument, expected argument. */
const ASSERT: Record<string, Spec> = {
  Equal: [2, 1, 0], StrictEqual: [2, 1, 0], Equivalent: [2, 1, 0], AreEqual: [2, 1, 0], Same: [2, 1, 0], AreSame: [2, 1, 0],
  NotEqual: [1, 1, 0, true], NotStrictEqual: [1, 1, 0, true], AreNotEqual: [1, 1, 0, true], NotSame: [1, 1, 0, true], AreNotSame: [1, 1, 0, true], NotEquivalent: [1, 1, 0, true],
  Null: [2, 0, -1], IsNull: [2, 0, -1], NotNull: [0, 0, -1, true], IsNotNull: [0, 0, -1, true],
  Empty: [2, 0, -1], IsEmpty: [2, 0, -1], NotEmpty: [0, 0, -1, true], IsNotEmpty: [0, 0, -1, true],
  Single: [2, 0, -1], HasCount: [2, 1, 0], Zero: [2, 0, -1], NotZero: [0, 0, -1, true], IsNaN: [2, 0, -1],
  Contains: [1, 1, 0], DoesNotContain: [1, 1, 0, true], StartsWith: [1, 1, 0], EndsWith: [1, 1, 0], Matches: [1, 1, 0], DoesNotMatch: [1, 1, 0, true],
  ContainsSingle: [2, 0, -1], Distinct: [1, 0, -1], Subset: [1, 1, 0], Superset: [1, 1, 0], ProperSubset: [1, 1, 0], ProperSuperset: [1, 1, 0],
  InRange: [1, 0, 1], NotInRange: [1, 0, 1, true], Greater: [1, 0, 1], GreaterOrEqual: [1, 0, 1], Less: [1, 0, 1], LessOrEqual: [1, 0, 1], Positive: [1, 0, -1], Negative: [1, 0, -1],
  IsAssignableFrom: [1, 0, -1], IsNotAssignableFrom: [1, 0, -1, true], IsType: [1, 0, -1], IsNotType: [1, 0, -1, true], IsInstanceOf: [1, 0, -1], IsNotInstanceOf: [1, 0, -1, true],
  IsInstanceOfType: [1, 0, 1], IsNotInstanceOfType: [1, 0, 1, true], IsExactInstanceOfType: [1, 0, 1],
  Raises: [1, 1, -1], RaisesAsync: [1, 1, -1], RaisesAny: [1, 1, -1], RaisesAnyAsync: [1, 1, -1], PropertyChanged: [1, 0, 1], PropertyChangedAsync: [1, 0, 1],
  Collection: [2, 0, -1], All: [1, 0, -1], AllAsync: [1, 0, -1],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(ASSERT, null);

const THROWS = /^(Throws|ThrowsAsync|ThrowsAny|ThrowsAnyAsync|ThrowsException|ThrowsExceptionAsync|ThrowsExactly|ThrowsExactlyAsync|Catch|CatchAsync)$/;
const NO_THROW = /^(DoesNotThrow|DoesNotThrowAsync)$/;
/** Calls on Assert that don't check a value. */
const NOT_CHECKS = /^(Fail|Pass|Ignore|Inconclusive|Skip|SkipWhen|SkipUnless|Multiple|MultipleAsync|EnterMultipleScope|Warn|Charlie|Equals|ReferenceEquals|That)$/;
const SYMMETRIC = /^(Equal|StrictEqual|Equivalent|AreEqual|Same|AreSame|NotEqual|NotStrictEqual|AreNotEqual|NotSame|AreNotSame|NotEquivalent|AreEquivalent|AreNotEquivalent)$/;

const COLLECTION_ASSERT: Record<string, Spec> = {
  AreEqual: [2, 1, 0], AreEquivalent: [2, 1, 0], AreNotEqual: [1, 1, 0, true], AreNotEquivalent: [1, 1, 0, true],
  Contains: [1, 0, 1], DoesNotContain: [1, 0, 1, true], AllItemsAreNotNull: [0, 0, -1], AllItemsAreUnique: [1, 0, -1], AllItemsAreInstancesOfType: [1, 0, 1],
  IsSubsetOf: [1, 0, 1], IsNotSubsetOf: [1, 0, 1, true], IsSupersetOf: [1, 0, 1], IsEmpty: [2, 0, -1], IsNotEmpty: [0, 0, -1, true], IsOrdered: [1, 0, -1],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(COLLECTION_ASSERT, null);

/** Value-checking calls in a condition: `a.Equals(b)`, `s.Contains(x)`, `x is null`. */
function csPredicate(code: string, mask: string): Check | null {
  const is = topLevel(mask, /^\sis\s/);
  if (is > 0) {
    const left = code.slice(0, is).trim();
    const right = norm(code.slice(is + 4));
    if (right === 'null') return check(left, 'is', 'null', 2);
    if (right === 'notnull') return check(left, 'is not', 'null', 0, { negated: true });
    return check(left, 'is', right, 1);
  }
  const c = chain({ code, mask });
  if (c.end < mask.trim().length || !c.links.length) return null;
  const last = c.links[c.links.length - 1]!;
  const name = lastName(last.name);
  const [a, b] = last.args;
  if (/^(Equals|ReferenceEquals)$/.test(name) && a && b) {
    const [s, e] = symmetric(a.code, b.code);
    return check(s, name, e, 2, { tautology: alwaysEqual(a.code, b.code) });
  }
  const receiver = c.links.length === 1 ? last.name.split('.').slice(0, -1).join('.') : code.slice(0, last.at).replace(/\.\s*$/, '');
  if (!receiver) return null;
  if (/^(Equals|SequenceEqual)$/.test(name) && a) {
    const [s, e] = symmetric(receiver, a.code);
    return check(s, name, e, 2, { tautology: alwaysEqual(receiver, a.code) });
  }
  if (/^(Contains|StartsWith|EndsWith|IsMatch|ContainsKey|ContainsValue|SetEquals|IsSubsetOf|IsSupersetOf|Overlaps)$/.test(name) && a) return check(receiver, name, a.code, 1);
  return null;
}

/** Checks in an expression lambda (`x => Assert.Equal(1, x)`), as handed to Assert.Collection and Assert.All. */
function lambdaChecks(arg: Ex): Check[] {
  const m = /^(?:async\s*)?(?:\([^)]*\)|@?\w+)\s*=>\s*/.exec(arg.mask);
  if (!m || arg.mask[m[0].length] === '{') return [];
  return statementChecks(part(arg, m[0].length));
}

function assertCheck(cls: string, method: string, link: Link): Check[] | null {
  const args = positional(link.args);
  if (cls === 'Assume') return [];
  if (method === 'That' && cls !== 'CollectionAssert') return nunitThat(link.args);
  if (/^(True|IsTrue)$/.test(method) && args[0]) return conditionChecks(args[0].code, args[0].mask, false, csPredicate);
  if (/^(False|IsFalse)$/.test(method) && args[0]) return conditionChecks(args[0].code, args[0].mask, true, csPredicate);
  if (THROWS.test(method)) {
    const fn = args.find((a) => a.mask.includes('=>')) ?? args.find((a) => !isStringArg(a));
    // xUnit's Throws<T>("paramName", ...) pins which argument was rejected.
    const param = args.length > 1 && isStringArg(args[0]) && args[0] !== fn ? args[0]!.code : '';
    return [check(fn?.code ?? '', method, [link.generic, param].filter(Boolean).join(','), param ? 2 : 1)];
  }
  if (NO_THROW.test(method)) return [check(args[0]?.code ?? '', method, '', 0, { negated: true })];
  if (NOT_CHECKS.test(method)) return [];
  if (method === 'Collection' && args[0]) {
    const inner = args.slice(1).flatMap(lambdaChecks);
    return [check(args[0].code, 'Collection', `${args.length - 1} items`, 2), ...inner];
  }
  if ((method === 'All' || method === 'AllAsync') && args[0]) {
    const inner = args.slice(1).flatMap(lambdaChecks);
    return inner.length ? inner : [check(args[0].code, method, '', 1)];
  }
  const table = cls === 'CollectionAssert' ? COLLECTION_ASSERT : ASSERT;
  let spec = table[method];
  if (cls === 'StringAssert') spec = /^(AreEqualIgnoringCase)$/.test(method) ? [2, 1, 0] : /^(DoesNot|AreNot)/.test(method) ? [1, 1, 0, true] : [1, 1, 0];
  if (cls === 'FileAssert' || cls === 'DirectoryAssert') spec = method === 'AreEqual' ? [2, 1, 0] : /^(AreNotEqual|DoesNotExist)$/.test(method) ? [1, 0, -1, true] : [1, 0, -1];
  if (!spec) {
    // An assertion the table doesn't know: keep it, as a loose check on its first argument.
    return /^[A-Z]/.test(method) ? [check(args[0]?.code ?? '', method, args.slice(1).map((a) => a.code).join(','), 1)] : null;
  }
  let [strength, si, ei, negated] = spec;
  // Contains(collection, item => ...) takes the collection first.
  if (/^(Contains|DoesNotContain|Single)$/.test(method) && args[1]?.mask.includes('=>')) [si, ei] = [0, 1];
  let subject = args[si]?.code ?? '';
  let expected = ei >= 0 ? (args[ei]?.code ?? '') : '';
  if (link.generic && ei < 0) expected = `<${link.generic}>`;
  if (cls === 'StringAssert' && isLiteral(subject) && !isLiteral(expected)) [subject, expected] = [expected, subject];
  // Equal(expected, actual, precision) and AreEqual(expected, actual, delta) compare within a margin.
  const third = args[2];
  if (strength === 2 && /^(Equal|AreEqual)$/.test(method) && ((third && /^-?[\d.]+[fFdDmM]?$|^TimeSpan\./.test(norm(third.code))) || link.args.some((a) => /^(precision|tolerance|delta)$/.test(named(a) ?? '')))) strength = 1;
  let tautology = false;
  if (SYMMETRIC.test(method) && expected) {
    tautology = !negated && alwaysEqual(subject, expected);
    [subject, expected] = symmetric(subject, expected);
  }
  return [check(subject, method, expected, strength, { negated: !!negated, tautology })];
}

// ------------------------------------------------------------------ NUnit constraints

const EXACT_WORDS = new Set(['EqualTo', 'SameAs', 'EquivalentTo', 'Null', 'Empty', 'Zero', 'NaN', 'Default', 'Exactly', 'SamePath', 'SamePathOrUnder']);
const NULLISH = new Set(['Null', 'Empty', 'Zero', 'Default', 'NaN']);
const LOOSE_WORDS = new Set([
  'True', 'False', 'Positive', 'Negative', 'GreaterThan', 'GreaterThanOrEqualTo', 'LessThan', 'LessThanOrEqualTo', 'AtLeast', 'AtMost', 'InRange',
  'Contain', 'Contains', 'Member', 'Item', 'Key', 'Value', 'ContainKey', 'ContainValue', 'Substring', 'StartWith', 'StartsWith', 'EndWith', 'EndsWith', 'Match', 'Matches',
  'InstanceOf', 'TypeOf', 'AssignableFrom', 'AssignableTo', 'SubsetOf', 'SupersetOf', 'Unique', 'Ordered', 'Exception', 'InnerException', 'WithMessage',
  'ArgumentException', 'ArgumentNullException', 'ArgumentOutOfRangeException', 'InvalidOperationException', 'TargetInvocationException', 'OneOf', 'AnyOf', 'Property', 'Attribute',
]);
/** Words that make an exact constraint about some items, or within a margin. */
const CAPS = new Set(['Within', 'Some', 'All', 'None', 'Percent', 'Ulps']);

function nunitConstraint(c: Ex): { strength: Strength; matcher: string; args: string; negated: boolean; equality: boolean } {
  const links = chain(c).links;
  let s: number | null = null;
  let neg = false;
  let cap = 2;
  let equality = false;
  const words: string[] = [];
  for (const l of links) {
    for (const w of l.name.split('.')) {
      words.push(w);
      if (w === 'Not') neg = !neg;
      else if (w === 'Nothing') s = Math.max(s ?? 0, 0);
      else if (EXACT_WORDS.has(w)) {
        s = Math.max(s ?? 0, neg ? (NULLISH.has(w) ? 0 : 1) : 2);
        if (w === 'EqualTo' || w === 'SameAs' || w === 'EquivalentTo') equality = true;
      } else if (LOOSE_WORDS.has(w)) s = Math.max(s ?? 0, 1);
      else if (CAPS.has(w)) cap = 1;
    }
  }
  const strength = Math.min(s ?? 1, cap) as Strength;
  const args = links.map((l) => [l.generic ? `<${l.generic}>` : '', ...l.args.map((a) => a.code)].filter(Boolean).join(',')).filter(Boolean).join(',');
  return { strength, matcher: words.join('.'), args, negated: neg, equality: equality && !neg };
}

const CONSTRAINT_ROOT = /^(?:NUnit\.Framework\.)?(?:Is|Has|Does|Throws|Contains|Iz|Not|new\s)\b/;

function nunitThat(all: Ex[]): Check[] {
  const args = positional(all);
  const [actual, constraint] = args;
  if (!actual) return [];
  if (!constraint || isStringArg(constraint) || !CONSTRAINT_ROOT.test(constraint.mask)) return conditionChecks(actual.code, actual.mask, false, csPredicate);
  const words = norm(constraint.code);
  if (words === 'Is.True' || words === 'Is.False') {
    const cond = conditionChecks(actual.code, actual.mask, words === 'Is.False', csPredicate);
    if (cond.some((x) => x.strength > 0)) return cond;
  }
  const r = nunitConstraint(constraint);
  let subject = actual.code;
  let expected = r.args;
  let tautology = false;
  if (r.equality && /^Is\.(EqualTo|SameAs|EquivalentTo)$/.test(r.matcher)) {
    tautology = alwaysEqual(subject, expected);
    [subject, expected] = symmetric(subject, expected);
  }
  if (/^Is\.True$/.test(r.matcher) && isTrueLiteral(subject)) tautology = true;
  return [check(subject, r.matcher, expected, r.strength, { negated: r.negated, tautology })];
}

// ------------------------------------------------------------------ FluentAssertions and Shouldly

const FLUENT: Record<string, Strength> = {
  Be: 2, BeNull: 2, HaveCount: 2, BeEquivalentTo: 2, BeEmpty: 2, BeSameAs: 2, HaveLength: 2, NotHaveValue: 2, Equal: 2, HaveElementAt: 2, HaveSameCount: 2, HaveStatusCode: 2, BeDefault: 2,
  NotBe: 1, BeTrue: 1, BeFalse: 1, Contain: 1, NotContain: 1, NotBeEquivalentTo: 1, Throw: 1, ThrowAsync: 1, ThrowExactly: 1, ThrowExactlyAsync: 1, NotBeSameAs: 1, NotEqual: 1,
  BeOfType: 1, BeAssignableTo: 1, BeGreaterThan: 1, BeGreaterThanOrEqualTo: 1, BeGreaterOrEqualTo: 1, BeLessThan: 1, BeLessThanOrEqualTo: 1, BeLessOrEqualTo: 1, BePositive: 1, BeNegative: 1,
  BeInRange: 1, BeApproximately: 1, BeCloseTo: 1, StartWith: 1, EndWith: 1, StartWithEquivalentOf: 1, EndWithEquivalentOf: 1, ContainKey: 1, ContainValue: 1, ContainInOrder: 1, ContainEquivalentOf: 1,
  OnlyContain: 1, AllBeOfType: 1, AllSatisfy: 1, Satisfy: 1, SatisfyRespectively: 2, Match: 1, MatchRegex: 1, MatchEquivalentOf: 1, BeNullOrEmpty: 1, BeNullOrWhiteSpace: 1, BeOneOf: 1,
  HaveCountGreaterThan: 1, HaveCountGreaterThanOrEqualTo: 1, HaveCountLessThan: 1, HaveCountLessThanOrEqualTo: 1, BeInAscendingOrder: 1, BeInDescendingOrder: 1, OnlyHaveUniqueItems: 1, HaveFlag: 1,
  BeSubsetOf: 1, HaveProperty: 1, Raise: 1, BeAfter: 1, BeBefore: 1, BeOnOrAfter: 1, BeOnOrBefore: 1, BeSuccessful: 1, HaveElement: 1, CompleteWithin: 1, CompleteWithinAsync: 1, BeUpperCased: 1, BeLowerCased: 1,
  NotBeNull: 0, NotBeEmpty: 0, NotThrow: 0, NotThrowAsync: 0, NotThrowAfter: 0, NotThrowAfterAsync: 0, HaveValue: 0, NotBeNullOrEmpty: 0, NotBeNullOrWhiteSpace: 0, BeDefined: 0, NotRaise: 0, NotBeDefault: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(FLUENT, null);

function fluentChecks(e: Ex): Check[] | null {
  const at = topLevel(e.mask, /^\.\s*Should\s*\(/);
  if (at <= 0) return null;
  let subject = e.code.slice(0, at).trim();
  const open = e.mask.indexOf('(', at);
  const close = matching(e.mask, open);
  if (close < 0) return null;
  const rest = trimmed(part(e, close + 1));
  if (!rest.mask.startsWith('.')) return null;
  const links = chain(part(rest, 1)).links;
  const out: Check[] = [];
  for (const l of links) {
    const words = l.name.split('.');
    const should = words.indexOf('Should');
    if (should >= 0) {
      // `.Which.Name.Should()` checks something new.
      subject = `${subject}.${words.slice(0, should).filter((w) => w !== 'And').join('.')}`;
      continue;
    }
    const name = words[words.length - 1]!;
    const prev = out[out.length - 1];
    if ((name === 'WithMessage' || name === 'Where' || name === 'WithParameterName') && prev && /^(Throw|ThrowAsync|ThrowExactly|ThrowExactlyAsync)$/.test(prev.matcher)) {
      prev.strength = 2;
      prev.args = norm(`${prev.args},${l.args[0]?.code ?? ''}`);
      continue;
    }
    if (/^(And|Which|Subject|Because|WithInnerException|WithInnerExceptionExactly|Excluding|Including)$/.test(name) && !FLUENT[name]) continue;
    let strength: Strength = FLUENT[name] ?? 1;
    if (name === 'ContainSingle') strength = l.args.length ? 1 : 2;
    if (name === 'BeEquivalentTo' && l.args.slice(1).some((a) => /Excluding|ExcludingMissingMembers|ComparingByMembers\b.*Excluding/.test(a.mask))) strength = 1;
    let expected = l.generic ? `<${l.generic}>` : (l.args[0]?.code ?? '');
    let subj = subject;
    let tautology = false;
    if (/^(Be|NotBe|Equal|BeEquivalentTo|BeSameAs)$/.test(name) && expected) {
      tautology = !name.startsWith('Not') && alwaysEqual(subj, expected);
      [subj, expected] = symmetric(subj, expected);
    }
    if (name === 'BeTrue' && isTrueLiteral(subj)) tautology = true;
    out.push(check(subj, name, expected, strength, { negated: name.startsWith('Not'), tautology }));
  }
  return out;
}

const SHOULDLY: Record<string, Strength> = {
  ShouldBe: 2, ShouldBeNull: 2, ShouldBeEmpty: 2, ShouldBeEquivalentTo: 2, ShouldHaveSingleItem: 2, ShouldBeSameAs: 2, ShouldMatchApproved: 2, ShouldBeDefault: 2,
  ShouldNotBe: 1, ShouldBeTrue: 1, ShouldBeFalse: 1, ShouldContain: 1, ShouldNotContain: 1, ShouldBeGreaterThan: 1, ShouldBeGreaterThanOrEqualTo: 1, ShouldBeLessThan: 1, ShouldBeLessThanOrEqualTo: 1,
  ShouldBeOfType: 1, ShouldBeAssignableTo: 1, ShouldStartWith: 1, ShouldEndWith: 1, ShouldBeInRange: 1, ShouldNotBeSameAs: 1, ShouldBeNullOrEmpty: 1, ShouldThrow: 1, ShouldThrowAsync: 1,
  ShouldSatisfyAllConditions: 1, ShouldBeUnique: 1, ShouldBeSubsetOf: 1, ShouldAllBe: 1, ShouldBeOneOf: 1, ShouldMatch: 1, ShouldBePositive: 1, ShouldBeNegative: 1, ShouldContainKey: 1, ShouldBeInOrder: 1,
  ShouldNotBeNull: 0, ShouldNotBeEmpty: 0, ShouldNotBeNullOrEmpty: 0, ShouldNotBeNullOrWhiteSpace: 0, ShouldNotThrow: 0, ShouldNotThrowAsync: 0, ShouldNotBeDefault: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(SHOULDLY, null);

function shouldlyChecks(e: Ex, head: Link | undefined): Check[] | null {
  if (head && /^Should\.(Throw|ThrowAsync|NotThrow|NotThrowAsync|CompleteIn)$/.test(head.name)) {
    const name = lastName(head.name);
    return [check(head.args[0]?.code ?? '', `Should.${name}`, head.generic, name.startsWith('Not') ? 0 : 1, { negated: name.startsWith('Not') })];
  }
  const at = topLevel(e.mask, /^\.\s*Should[A-Z]\w*\s*(?:<[^()]*>)?\s*\(/);
  if (at <= 0) return null;
  const links = chain(part(e, at + 1)).links;
  const l = links[0];
  if (!l) return null;
  const name = l.name;
  let subject = e.code.slice(0, at).trim();
  let strength: Strength = SHOULDLY[name] ?? 1;
  if (name === 'ShouldBe' && l.args[1] && /^-?[\d.]+[fFdDmM]?$|^TimeSpan\./.test(norm(l.args[1].code))) strength = 1;
  let expected = l.generic ? `<${l.generic}>` : (l.args[0]?.code ?? '');
  let tautology = false;
  if (/^(ShouldBe|ShouldNotBe|ShouldBeEquivalentTo|ShouldBeSameAs)$/.test(name) && expected) {
    tautology = name !== 'ShouldNotBe' && alwaysEqual(subject, expected);
    [subject, expected] = symmetric(subject, expected);
  }
  return [check(subject, name, expected, strength, { negated: /^ShouldNot/.test(name), tautology })];
}

// ------------------------------------------------------------------ mocks

const VERIFY = /^(Verify|VerifySet|VerifyGet|VerifyAdd|VerifyRemove|VerifyAll|VerifyNoOtherCalls)$/;
const RECEIVED = /^(Received|DidNotReceive|ReceivedWithAnyArgs|DidNotReceiveWithAnyArgs)$/;

function receiverOf(links: Link[], i: number): string {
  const parts = links[i]!.name.split('.');
  const own = parts.slice(0, -1).join('.');
  if (i === 0) return own;
  return [...links.slice(0, i).map((l) => l.name), own].filter(Boolean).join('.');
}

function mockChecks(links: Link[]): Check[] | null {
  const vi = links.findIndex((l) => VERIFY.test(lastName(l.name)));
  if (vi >= 0 && receiverOf(links, vi)) {
    const l = links[vi]!;
    const verb = lastName(l.name);
    const receiver = receiverOf(links, vi);
    const fn = l.args[0];
    if (!fn || verb === 'VerifyAll' || verb === 'VerifyNoOtherCalls') return [check(receiver, verb, '', 1)];
    const arrow = fn.mask.indexOf('=>');
    const body = arrow >= 0 ? trimmed(part(fn, arrow + 2)) : fn;
    const call = chain(body).links;
    const method = call.length ? lastName(call[call.length - 1]!.name) : norm(body.code);
    let strength = 2;
    if (/\bIt\.IsAny(Type)?\b|\bItExpr\.IsAny\b/.test(fn.code)) strength--;
    const times = l.args.slice(1).map((a) => a.code).join(',');
    if (/Times\.(AtLeast|AtMost|AtLeastOnce|AtMostOnce)\b/.test(times)) strength--;
    return [check(`${receiver}.${method}`, verb, `${call[call.length - 1]?.argText.code ?? ''}${times ? `;${times}` : ''}`, Math.max(0, strength) as Strength)];
  }
  const ri = links.findIndex((l, i) => RECEIVED.test(lastName(l.name)) && i < links.length - 1);
  if (ri >= 0) {
    const l = links[ri]!;
    const verb = lastName(l.name);
    const receiver = receiverOf(links, ri);
    if (!receiver) return null;
    const call = links[ri + 1]!;
    let strength = /WithAnyArgs$/.test(verb) ? 1 : 2;
    if (/\bArg\.Any\b|\bArg\.Compat\.Any\b/.test(call.argText.code)) strength--;
    return [check(`${receiver}.${lastName(call.name)}`, verb, `${call.argText.code}${l.args.length ? `;${l.args.map((a) => a.code).join(',')}` : ''}`, Math.max(0, strength) as Strength, { negated: verb.startsWith('Did') })];
  }
  return null;
}

// ------------------------------------------------------------------ the reader

/** The checks one statement makes, from its text alone. */
function statementChecks(e: Ex): Check[] {
  const { e: s } = peel(e);
  if (!s.mask) return [];
  const c = chain(s);
  const head = c.links[0];
  const fluent = fluentChecks(s);
  if (fluent) return fluent;
  const shouldly = shouldlyChecks(s, head);
  if (shouldly) return shouldly;
  if (!head) return [];
  const a = /^(?:global::)?(?:Xunit\.|NUnit\.Framework\.(?:Legacy\.)?|Microsoft\.VisualStudio\.TestTools\.UnitTesting\.)?(Assert|ClassicAssert|CollectionAssert|StringAssert|FileAssert|DirectoryAssert|Assume)\.(\w+)$/.exec(head.name);
  if (a) return assertCheck(a[1] === 'ClassicAssert' ? 'Assert' : a[1]!, a[2]!, head) ?? [];
  // Snapshot verification (Verify, ApprovalTests) pins the whole value.
  if (/^(Verify|VerifyJson|VerifyXml|Verifier\.Verify|Approvals\.Verify|Approvals\.VerifyAll|Approvals\.VerifyJson)$/.test(head.name)) return [check(head.args[0]?.code ?? '', lastName(head.name), '', 2)];
  return mockChecks(c.links) ?? [];
}

const CATCH_ALL = /^catch\s*(?:\(\s*(?:global::)?(?:System\.)?Exception(?:\s+@?(\w+))?\s*\))?\s*$/;
const FAILS_OR_CHECKS = /\b(?:Assert|ClassicAssert|CollectionAssert|StringAssert|Assume)\s*\.|\.Should\s*\(|\.Should[A-Z]\w*\s*[<(]|\bFail\s*\(|\bthrow\b|\bEnvironment\.FailFast\b/;
const CS_FRAMEWORK_PREFIX = '(?:global::)?(?:Xunit\\.|NUnit\\.Framework\\.(?:Legacy\\.)?|Microsoft\\.VisualStudio\\.TestTools\\.UnitTesting\\.)?';

function makeReader(rows: Map<string, Assertion[]>): Reader {
  return {
    declares(s, at) {
      if (at.test) return [];
      // The body is the first block outside brackets: `[InlineData(new[] { 1, 2 })]` holds one too.
      const first = firstTopLevelBlock(s);
      const declEnd = first ? first.open - s.start : s.mask.length;
      const arrow = topLevel(s.mask.slice(0, declEnd), /^=>/);
      const decl = part(s, 0, arrow >= 0 ? arrow : declEnd);
      const { attrs, rest } = attributes(decl);
      const after = trimmed(part(decl, rest));
      const cls = CLASS.exec(after.mask);
      if (cls && first && arrow < 0) {
        const name = /@?(\w+)/.exec(after.code.slice(cls[0].length - cls[1]!.length))?.[1] ?? cls[1]!;
        return [{ kind: 'suite', name, mods: classMods(cls[0], attrs, first), body: first }];
      }
      if (!attrs.some((x) => TEST_ATTR.test(x.name) || ROW_ATTR.test(x.name))) return [];
      const name = methodName(after);
      if (!name) return [];
      let body: Block | undefined = arrow < 0 ? first : undefined;
      if (arrow >= 0) {
        // `[Fact] public void X() => Assert.True(...);` has no block: its expression is the body.
        const open = s.start + arrow + 1;
        let end = s.end;
        if (s.mask.endsWith(';')) end--;
        const stmtCode = s.code.slice(arrow + 2, end - s.start);
        const stmtMask = s.mask.slice(arrow + 2, end - s.start);
        const lead = stmtMask.length - stmtMask.trimStart().length;
        const start = open + 1 + lead;
        const inner: Stmt = {
          start,
          end,
          line: at.src.lineAt(start),
          endLine: s.endLine,
          code: stmtCode.slice(lead),
          mask: stmtMask.slice(lead),
          lead: '',
          blocks: s.blocks.filter((b) => b.open > open),
        };
        body = { open, close: end, line: inner.line, head: s.mask.slice(0, arrow).trim(), headCode: s.code.slice(0, arrow).trim(), body: [inner] };
      }
      if (!body) return [];
      const key = [...at.suitePath, name].join(' › ');
      const found: Assertion[] = [];
      for (const x of attrs) {
        const expectedResult = namedArg(x.args, 'ExpectedResult');
        if (ROW_ATTR.test(x.name) && rowRuns(x)) {
          const args = positional(x.args);
          found.push(row(at.src, s.start + x.at, `case ${args[0]?.code ?? ''}`, x.args.map((a) => a.code).join(','), x.text));
        } else if (x.name === 'Test' && expectedResult) {
          found.push(row(at.src, s.start + x.at, 'result', expectedResult.code, x.text));
        }
      }
      rows.set(key, found);
      const methodMods = attrMods(attrs);
      const rowsForMethod = attrs.filter((a) => ROW_ATTR.test(a.name));
      if (rowsForMethod.length && rowsForMethod.every((a) => !rowRuns(a))) methodMods.push('skip');
      if (attrs.some((a) => MSTEST_METHOD.test(a.name))) {
        const prefix = after.mask.slice(0, after.mask.lastIndexOf(name)).trim();
        if (!/\bpublic\b/.test(prefix) || /\b(?:static|abstract)\b/.test(prefix) || /\basync\s+void\b/.test(prefix)) methodMods.push('skip');
      }
      const f: Found = { kind: 'test', name, mods: [...new Set(methodMods)], body };
      return [f];
    },

    checks(s) {
      const out: Check[] = [];
      // if (cond) { Assert.Fail(...) } asserts that cond is false.
      s.blocks.forEach((b) => {
        const cond = ifCondition(b);
        if (cond && cond.mask && failsIn(b)) out.push(...conditionChecks(cond.code, cond.mask, true, csPredicate));
      });
      const m = /^(?:else\s+)?if\s*\(/.exec(s.mask);
      if (m && !s.blocks.length) {
        const close = matching(s.mask, m[0].length - 1);
        if (close > 0 && FAIL.test(s.mask.slice(close + 1).trim())) {
          const cond = trimmed(part(s, m[0].length, close));
          return [...out, ...conditionChecks(cond.code, cond.mask, true, csPredicate)];
        }
      }
      return [...out, ...statementChecks(s)];
    },

    skip(s) {
      const { e, conditional } = peel(s);
      const m = e.mask;
      let kind: 'skip' | 'skipIf' | null = null;
      const prefix = CS_FRAMEWORK_PREFIX;
      if (new RegExp(`^${prefix}(?:Assert\\.(?:Skip|Ignore|Inconclusive)|ClassicAssert\\.(?:Ignore|Inconclusive))\\s*\\(`).test(m) || /^throw\s+new\s+(?:[\w.]+\.)?(?:Skip|SkipTest|Ignore|AssertInconclusive|Inconclusive)Exception\s*\(/.test(m)) kind = 'skip';
      else if (new RegExp(`^${prefix}(?:Assert\\.(?:SkipWhen|SkipUnless)|Skip\\.(?:If|IfNot|Unless|When)|Assume\\.That)\\s*\\(`).test(m)) kind = 'skipIf';
      if (kind === 'skip' && conditional) return 'skipIf';
      return kind;
    },

    swallows(s, b) {
      const c = CATCH_ALL.exec(b.head);
      if (!c) return false;
      const tryBlock = s.blocks.find((x) => /^try\b/.test(x.head));
      // try { Act(); Assert.Fail("should have thrown"); } catch (Exception) { } expects the throw.
      if (tryBlock && [...walk(tryBlock.body)].some((x) => FAIL.test(peel(x).e.mask) || /\bFail\s*\(/.test(x.mask))) return false;
      const body = [...walk(b.body)];
      if (body.some((x) => FAILS_OR_CHECKS.test(x.mask) || statementChecks(x).length)) return false;
      // catch (Exception e) { caught = e; } keeps the error for a later check.
      if (c[1] && body.some((x) => new RegExp(`=\\s*${c[1]}\\b|\\(\\s*${c[1]}\\s*\\)`).test(x.mask) && !/^\s*(?:Console|Debug|Trace|_?output|_?logger|_?log|testOutputHelper|_testOutputHelper|TestContext)\b/i.test(x.mask))) return false;
      return true;
    },

    returns(s) {
      if (/^return\s*;/.test(s.mask) || new RegExp(`^${CS_FRAMEWORK_PREFIX}(?:Assert\\.Pass)\\s*\\(`).test(s.mask) || /^throw\s+new\s+(?:[\w.]+\.)?SuccessException\s*\(/.test(s.mask)) return true;
      const m = /^(?:else\s+)?if\s*\(/.exec(s.mask);
      if (!m) return false;
      if (!s.blocks.length) {
        const close = matching(s.mask, m[0].length - 1);
        const tail = s.mask.slice(close + 1).trim();
        return /^return\s*;/.test(tail) || new RegExp(`^${CS_FRAMEWORK_PREFIX}(?:Assert\\.Pass)\\s*\\(`).test(tail) || /^throw\s+new\s+(?:[\w.]+\.)?SuccessException\s*\(/.test(tail);
      }
      const b = s.blocks[0]!;
      return !failsIn(b) && b.body.some((x) => /^return\s*;/.test(x.mask) || new RegExp(`^${CS_FRAMEWORK_PREFIX}(?:Assert\\.Pass)\\s*\\(`).test(x.mask) || /^throw\s+new\s+(?:[\w.]+\.)?SuccessException\s*\(/.test(x.mask));
    },

    isHelper(s) {
      // A local function (`void Check(int x) { ... }`) or a lambda kept in a variable.
      const b = s.blocks[0];
      if (b && !/=/.test(b.head) && !/^(?:else|do|try|finally|case|default)\b/.test(b.head) && methodName(ex(b.headCode, b.head))) return true;
      return /^(?:[\w<>[\],.?]+\s+)?@?\w+\s*=\s*(?:async\s+)?(?:\([^)]*\)|@?\w+|delegate\b[^{]*)\s*(?:=>)?\s*\{/.test(s.mask);
    },
  };
}

function row(src: Source, offset: number, subject: string, args: string, text: string): Assertion {
  return { line: src.lineAt(offset), subject: norm(subject), matcher: 'case', negated: false, args: norm(args), strength: 2, tautology: false, text: `[${text}]`.slice(0, 200) };
}

export function analyzeCSharpTestFile(_file: string, text: string): TestFileModel {
  const first = readSource(text, CSHARP_SYNTAX);
  const unknownLines = unknownConditionalLines(text, first.mask, false);
  const src = readSource(blankDirectives(text, first.mask, false), CSHARP_SYNTAX);
  const rows = new Map<string, Assertion[]>();
  const model = buildModel(src, makeReader(rows));
  for (const t of model.tests) {
    const r = rows.get(t.key);
    if (r?.length) t.assertions.unshift(...r);
    if (unknownLines.has(t.line - 1)) t.modifiers.push('skipIf');
  }
  for (const t of model.tests) t.modifiers = [...new Set(t.modifiers)];
  return model;
}

/** `tests/Shop.Tests/CartTests.cs` tests `src/Shop/Cart.cs`, or `Cart.cs` beside it. */
export function csharpSubjects(testPath: string): string[] {
  const m = /^(.*?)([^/]+?)(?:Tests?|Specs?)\.cs$/.exec(testPath);
  if (!m) return [];
  const dir = m[1]!;
  const base = `${m[2]}.cs`;
  const out = new Set<string>([`${dir}${base}`]);
  const project = dir.replace(/([^/]+)\.(?:Unit|Integration)?(?:Tests?|Specs)\//, '$1/');
  out.add(`${project}${base}`);
  for (const root of ['src/', '']) out.add(`${project.replace(/^(?:tests?|Tests?)\//, root)}${base}`);
  return [...out];
}

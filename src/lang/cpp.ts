import path from 'node:path';
import type { Strength, TestFileModel } from '../testModel.js';
import { buildModel, check, conditionChecks, FILE_SUITE, isLiteral, type Check, type Found, type Reader } from './build.js';
import { unknownConditionalLines } from './directives.js';
import { callsIn, lastCall, methodCall, ordered, splitText, type Call } from './macros.js';
import { argsOf, chain, lastName, matching, norm, quoted, readSource, sliceEx, splitTop, walk, type Block, type Ex, type Lit, type Source, type Stmt, type Syntax } from './source.js';

/**
 * C and C++ tests: GoogleTest (`TEST`, `TEST_F`, `TEST_P`, `TYPED_TEST`, gMock's `EXPECT_CALL`),
 * Catch2 (`TEST_CASE` with tags, `SECTION`, BDD macros), doctest (`TEST_CASE` with decorators,
 * `SUBCASE`, `TEST_SUITE`), Boost.Test (`BOOST_AUTO_TEST_CASE` in flat
 * `BOOST_AUTO_TEST_SUITE` ... `_END()` suites), Unity and CMocka test functions, and plain
 * `assert`. The preprocessor is read too: directive lines are skipped, `#if 0` regions read as
 * comments, and only the first branch of an `#if` / `#else` is read, so braces opened differently
 * in each branch don't throw the reader off.
 */

// ------------------------------------------------------------------ syntax

const atLineStart = (src: string, i: number) => {
  let k = i - 1;
  while (k >= 0 && (src[k] === ' ' || src[k] === '\t')) k--;
  return k < 0 || src[k] === '\n';
};

/** Index past a quoted string or character on one line, from its opening quote. */
function skipQuoted(src: string, i: number, q: string): number {
  let j = i + 1;
  while (j < src.length && src[j] !== '\n') {
    if (src[j] === '\\') j += 2;
    else if (src[j] === q) return j + 1;
    else j++;
  }
  return j;
}

/** A `'` inside a number is a C++14 digit separator (`1'000'000`, `0xFF'FF`), not a character literal. */
function digitSeparator(src: string, i: number): boolean {
  // A separator is only valid between two characters belonging to a number.
  // Looking back to the beginning of the token made a long run of separators
  // quadratic because the reader asks this predicate at every quote.
  const before = src[i - 1];
  const after = src[i + 1];
  // The `8` in the UTF-8 character prefix `u8'a'` is adjacent to the quote,
  // but that quote starts a character literal rather than separating digits.
  if (before === '8' && src[i - 2] === 'u' && (i < 3 || !/\w/.test(src[i - 3]!))) return false;
  return !!before && !!after && /[\w.]/.test(before) && /[\w.]/.test(after) && (/[\da-fA-F]/.test(before) || before === '.') && /[\da-fA-F]/.test(after);
}

/** Index of the newline that ends the directive at `i` (backslash continuations and comments included), or the end. */
function directiveEnd(src: string, i: number): number {
  const n = src.length;
  let j = i;
  while (j < n) {
    const c = src[j]!;
    if (c === '\\' && src[j + 1] === '\n') j += 2;
    else if (c === '\\' && src[j + 1] === '\r' && src[j + 2] === '\n') j += 3;
    else if (c === '\n') return j;
    else if (c === '/' && src[j + 1] === '*') {
      const e = src.indexOf('*/', j + 2);
      if (e < 0) return n;
      j = e + 2;
    } else if (c === '/' && src[j + 1] === '/') {
      // A line comment, which a backslash at its end continues too.
      while (j < n && src[j] !== '\n') j += src[j] === '\\' && src[j + 1] === '\n' ? 2 : 1;
    } else if (c === '"') j = skipQuoted(src, j, '"');
    else if (c === "'" && !digitSeparator(src, j)) j = skipQuoted(src, j, "'");
    else j++;
  }
  return n;
}

const keyword = (src: string, i: number, end: number) => /^#\s*(\w+)/.exec(src.slice(i, Math.min(end, i + 64)))?.[1] ?? '';

/**
 * Where a skipped conditional region that starts at `from` ends: past its `#endif`, or at a
 * `#else` / `#elif` that starts the branch to read instead (with `stopAtElse`).
 */
interface ConditionalExtent {
  end: number;
  branch: number;
}

/** Finds every conditional extent in one pass for constant-time fallback lookups. */
function conditionalExtents(src: string): Map<number, ConditionalExtent> {
  const out = new Map<number, ConditionalExtent>();
  const stack: Array<{ from: number; branch: number }> = [];
  let k = 0;
  let lineStart = true;
  while (k < src.length) {
    const c = src[k]!;
    if (c === '\n') {
      lineStart = true;
      k++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      k++;
      continue;
    }
    if (c === '#' && lineStart) {
      const e = directiveEnd(src, k);
      const kw = keyword(src, k, e);
      if (kw === 'if' || kw === 'ifdef' || kw === 'ifndef') stack.push({ from: e, branch: -1 });
      else if (/^(?:else|elif|elifdef|elifndef)$/.test(kw) && stack.length) {
        const frame = stack[stack.length - 1]!;
        if (frame.branch < 0) frame.branch = k;
      } else if (kw === 'endif' && stack.length) {
        const frame = stack.pop()!;
        out.set(frame.from, { end: e, branch: frame.branch });
      }
      k = e;
      lineStart = false;
      continue;
    }
    lineStart = false;
    if (c === '/' && src[k + 1] === '*') {
      const e = src.indexOf('*/', k + 2);
      if (e < 0) break;
      k = e + 2;
    } else if (c === '/' && src[k + 1] === '/') {
      const e = src.indexOf('\n', k);
      if (e < 0) break;
      k = e;
    } else if (c === '"' || c === "'") k = skipQuoted(src, k, c);
    else k++;
  }
  for (const frame of stack) out.set(frame.from, { end: src.length, branch: frame.branch });
  return out;
}

function regionEnd(src: string, from: number, stopAtElse: boolean, live: Set<number>, extents?: Map<number, ConditionalExtent>): number {
  const known = extents?.get(from);
  if (known) {
    if (stopAtElse && known.branch >= 0) {
      live.add(known.branch);
      return known.branch;
    }
    return known.end;
  }
  const n = src.length;
  let depth = 0;
  let k = from;
  let lineStart = true;
  while (k < n) {
    const c = src[k]!;
    if (c === '\n') {
      lineStart = true;
      k++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      k++;
      continue;
    }
    if (c === '#' && lineStart) {
      const e = directiveEnd(src, k);
      const kw = keyword(src, k, e);
      if (kw === 'if' || kw === 'ifdef' || kw === 'ifndef') depth++;
      else if (kw === 'endif') {
        if (depth === 0) return e;
        depth--;
      } else if (depth === 0 && stopAtElse && /^(else|elif|elifdef|elifndef)$/.test(kw)) {
        live.add(k);
        return k;
      }
      k = e;
      lineStart = false;
      continue;
    }
    lineStart = false;
    if (c === '/' && src[k + 1] === '*') {
      const e = src.indexOf('*/', k + 2);
      if (e < 0) return n;
      k = e + 2;
    } else if (c === '/' && src[k + 1] === '/') {
      const e = src.indexOf('\n', k);
      if (e < 0) return n;
      k = e;
    } else if (c === '"' || c === "'") k = skipQuoted(src, k, c);
    else k++;
  }
  return n;
}

/** `R"delim(...)delim"`, with `at` on the `R` and any of the prefixes u8, u, U, L before it. */
function rawString(src: string, at: number): Lit | null {
  let j = at;
  while (j > 0 && /\w/.test(src[j - 1]!)) j--;
  if (!/^(?:|u8|u|U|L)$/.test(src.slice(j, at))) return null;
  const open = src.indexOf('(', at + 2);
  if (open < 0 || open - (at + 2) > 16) return null;
  const delim = src.slice(at + 2, open);
  if (/[\s()\\"]/.test(delim)) return null;
  const close = src.indexOf(`)${delim}"`, open + 1);
  if (close < 0) return { end: src.length, from: at + 2, to: src.length };
  return { end: close + delim.length + 2, from: at + 2, to: close + delim.length + 1 };
}

/** Removes C comments from a directive or a small linkage body in one pass. */
function stripCComments(text: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) break;
      out.push(' ');
      i = close + 2;
      continue;
    }
    if (text[i] === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i + 2);
      out.push(' ');
      i = end < 0 ? text.length : end;
      continue;
    }
    if (text[i] === '"' || text[i] === "'") {
      const end = skipQuoted(text, i, text[i]!);
      out.push(text.slice(i, end));
      i = end;
      continue;
    }
    out.push(text[i]!);
    i++;
  }
  return out.join('');
}

function isCPlusPlusGuard(text: string): boolean {
  const clean = stripCComments(text).trim();
  if (!clean.startsWith('#')) return false;
  let k = 1;
  while (k < clean.length && /\s/.test(clean[k]!)) k++;
  if (clean.startsWith('ifdef', k)) return clean.slice(k + 5).trim() === '__cplusplus';
  if (!clean.startsWith('if', k) || /\w/.test(clean[k + 2] ?? '')) return false;
  let rest = clean.slice(k + 2).trim();
  if (!rest.startsWith('defined')) return false;
  rest = rest.slice('defined'.length).trim();
  if (rest.startsWith('(')) {
    const close = rest.indexOf(')');
    if (close < 0) return false;
    return rest.slice(1, close).trim() === '__cplusplus' && rest.slice(close + 1).trim() === '';
  }
  return rest === '__cplusplus';
}

function isDeadIf(text: string): boolean {
  const clean = stripCComments(text).trim();
  if (!clean.startsWith('#')) return false;
  let k = 1;
  while (k < clean.length && /\s/.test(clean[k]!)) k++;
  if (!clean.startsWith('if', k) || /\w/.test(clean[k + 2] ?? '')) return false;
  const condition = clean.slice(k + 2).replace(/\s/g, '');
  return condition === '0' || condition === '(0)';
}

/**
 * `#ifdef __cplusplus` around nothing but `extern "C" {` or its `}`: the two halves are often in
 * different files, so the region is read as a comment.
 */
function linkageGuard(src: string, end: number, live: Set<number>, extents?: Map<number, ConditionalExtent>): number {
  const e = regionEnd(src, end, false, live, extents);
  const rawBody = src.slice(end, e);
  const lastLine = rawBody.lastIndexOf('\n') + 1;
  const tail = rawBody.slice(lastLine);
  // `regionEnd` ends at the end of the #endif directive.  Slice that whole
  // line instead of asking a trailing `$` expression to backtrack over it.
  const body = /^[ \t]*#\s*endif\b/.test(tail) ? rawBody.slice(0, lastLine) : rawBody;
  if (body.split('\n').some((line) => /^[ \t]*#\s*(?:else|elif)\b/.test(line))) return -1;
  const rest = stripCComments(body)
    .split('\n')
    .map((line) => /^[ \t]*#/.test(line) ? ' ' : line)
    .join('\n');
  let compact = rest.trim();
  // The linkage wrapper may contain only whitespace, braces and an extern
  // string. Check tokens without a nested repetition-heavy expression.
  while (compact) {
    if (compact[0] === '{' || compact[0] === '}') {
      compact = compact.slice(1).trimStart();
      continue;
    }
    const m = /^extern\s*"C(?:\+\+)?"/.exec(compact);
    if (m) {
      compact = compact.slice(m[0].length).trimStart();
      continue;
    }
    return -1;
  }
  return e;
}

/**
 * A fresh syntax per file: it remembers which `#else` lines follow an `#if 0` and so are read.
 * It reads the first branch of each `#if`; with `elseBranch`, the `#else` branch where there is one.
 * With `linkage`, it leaves out `#ifdef __cplusplus` regions that hold only `extern "C" {` or `}`.
 */
export function cppSyntax(mode: { elseBranch?: boolean; linkage?: boolean } = {}): Syntax {
  const { elseBranch = false, linkage = false } = mode;
  const live = new Set<number>();
  let extentSource = '';
  let extents: Map<number, ConditionalExtent> | undefined;
  const regions = (src: string, from: number, stopAtElse: boolean) => {
    if (src !== extentSource) {
      extentSource = src;
      extents = conditionalExtents(src);
    }
    return regionEnd(src, from, stopAtElse, live, extents);
  };
  return {
    lineComments: ['//'],
    blockComments: true,
    newlineEnds: false,
    literal(src, i) {
      const c = src[i];
      if (c === '#' && atLineStart(src, i)) {
        const end = directiveEnd(src, i);
        const kw = keyword(src, i, end);
        const text = src.slice(i, end);
        if (kw === 'if' && isDeadIf(text)) {
          const e = regions(src, end, true);
          return { end: e, from: i, to: e };
        }
        if (linkage && isCPlusPlusGuard(text)) {
          if (src !== extentSource) {
            extentSource = src;
            extents = conditionalExtents(src);
          }
          const e = linkageGuard(src, end, live, extents);
          if (e >= 0) return { end: e, from: i, to: e };
        }
        if (elseBranch && (kw === 'if' || kw === 'ifdef' || kw === 'ifndef')) {
          const found = new Set<number>();
          if (src !== extentSource) {
            extentSource = src;
            extents = conditionalExtents(src);
          }
          const e = regionEnd(src, end, true, found, extents);
          if (found.size) {
            for (const k of found) live.add(k);
            return { end: e, from: i, to: e };
          }
        }
        if (/^(else|elif|elifdef|elifndef)$/.test(kw) && !live.has(i)) {
          const e = regions(src, end, false);
          return { end: e, from: i, to: e };
        }
        return { end, from: i, to: end };
      }
      if (c === '"') return quoted(src, i, '"');
      if (c === "'") return digitSeparator(src, i) ? null : quoted(src, i, "'");
      if (c === 'R' && src[i + 1] === '"') return rawString(src, i);
      return null;
    },
  };
}

// ------------------------------------------------------------------ literals and predicates

const C_NUM = /^[-+]?(?:0[xX][\da-fA-F']+|0[bB][01']+|\d[\d']*\.?[\d']*(?:[eE][-+]?\d+)?|\.\d[\d']*(?:[eE][-+]?\d+)?)(?:[uU]?[lL]{0,2}|[lL]{1,2}[uU]|[fFlL]|[zZ][uU]?|[uU][zZ])?$/;

/** A value written out in full: `42u`, `1'000`, `nullptr`, `u8"x"`, `"x"s`, `std::string("x")`, `{1, 2}`. */
export function cLiteral(text: string): boolean {
  const t = norm(text);
  if (!t) return false;
  if (isLiteral(t) || C_NUM.test(t) || /^(?:nullptr|NULL|true|false)$/.test(t)) return true;
  if (/^(?:u8|u|U|L)?"(?:[^"\\]|\\.)*"(?:s|sv|_\w+)?$/.test(t) || /^(?:u8|u|U|L)?'(?:[^'\\]|\\.)+'$/.test(t)) return true;
  let m = /^(?:std::)?(?:string|string_view|wstring|u8string)(?:\((.*)\)|\{(.*)\})$/.exec(t);
  if (m) return cLiteral(m[1] ?? m[2] ?? '');
  m = /^static_cast<[^<>]*>\((.*)\)$/.exec(t);
  if (m) return cLiteral(m[1]!);
  m = /^(?:[\w:]+(?:<[^<>]*>)?)?\{(.*)\}$/.exec(t);
  if (m) return splitText(m[1]!).every(cLiteral);
  return false;
}

const METHOD_STRENGTH: Record<string, Strength> = {
  empty: 2, has_value: 0, ok: 1, contains: 1, starts_with: 1, ends_with: 1, is_open: 1, good: 1, fail: 1,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(METHOD_STRENGTH, null);

/** Calls in a condition that check something: `v.empty()`, `s.starts_with("x")`, `opt.has_value()`. */
function cppPredicate(code: string, mask: string): Check | null {
  const m = methodCall({ code, mask });
  if (!m || !(m.name in METHOD_STRENGTH)) return null;
  return check(m.receiver.code, m.name, m.args.map((a) => a.code).join(','), METHOD_STRENGTH[m.name]!);
}

/** A condition that must hold. `assert(1)` can't fail either. */
function cond(e: Ex | undefined, negated = false): Check[] {
  if (!e) return [];
  return conditionChecks(e.code, e.mask, negated, cppPredicate).map((c) => (c.matcher === 'truthy' && !negated && /^(1|!0)$/.test(c.subject) ? { ...c, tautology: true } : c));
}

const OPS: Record<string, string> = { EQ: '==', NE: '!=', LT: '<', LE: '<=', GT: '>', GE: '>=' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(OPS, null);
const equality = (a: Ex | undefined, op: string, b: Ex | undefined): Check[] => (a && b ? [ordered(a.code, op, b.code, cLiteral)] : []);
const loose = (a: Ex | undefined, matcher: string, rest: Ex[], strength: Strength = 1): Check[] => [check(a?.code ?? '', matcher, rest.map((x) => x.code).join(','), strength)];

// ------------------------------------------------------------------ matchers

const MATCHER_STRENGTH: Record<string, Strength> = {
  // gMock
  Eq: 2, StrEq: 2, StrCaseEq: 2, DoubleEq: 2, FloatEq: 2, NanSensitiveDoubleEq: 2, NanSensitiveFloatEq: 2, ElementsAre: 2, ElementsAreArray: 2,
  UnorderedElementsAre: 2, UnorderedElementsAreArray: 2, ContainerEq: 2, Pointwise: 2, UnorderedPointwise: 2, IsEmpty: 2, SizeIs: 2, IsNull: 2,
  Pair: 2, FieldsAre: 2, Ref: 2, TypedEq: 2, MatchesRegex: 2, IsOkAndHolds: 2, ThrowsMessage: 2, WhenSorted: 2, WhenSortedBy: 2, BeginEndDistanceIs: 2,
  Ne: 1, Lt: 1, Le: 1, Gt: 1, Ge: 1, DoubleNear: 1, FloatNear: 1, HasSubstr: 1, StartsWith: 1, EndsWith: 1, ContainsRegex: 1, Contains: 1,
  Each: 1, IsSupersetOf: 1, IsSubsetOf: 1, Field: 1, Property: 1, Key: 1, AllOf: 1, AllOfArray: 1, IsTrue: 1, IsFalse: 1, StatusIs: 1, IsOk: 1,
  Throws: 1, ResultOf: 1, Optional: 1, VariantWith: 1, Pointee: 1, Conditional: 1, IsNan: 1,
  AnyOf: 0, AnyOfArray: 0, NotNull: 0, Truly: 0, _: 0, A: 0, An: 0, Anything: 0,
  // Catch2
  Equals: 2, UnorderedEquals: 2, RangeEquals: 2, UnorderedRangeEquals: 2, Matches: 2, Message: 2, Approx: 2,
  WithinAbs: 1, WithinRel: 1, WithinULP: 1, ContainsSubstring: 1, VectorContains: 1, AllMatch: 1, AnyMatch: 1, NoneMatch: 1,
  AllTrue: 1, NoneTrue: 1, AnyTrue: 0, MessageMatches: 1, IsNaN: 1, Predicate: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(MATCHER_STRENGTH, null);

/** An expression without a leading `::` (`::testing::Eq(1)`), which `chain` doesn't read. */
const dropRoot = (e: Ex): Ex => (e.mask.startsWith('::') ? { code: `  ${e.code.slice(2)}`, mask: `  ${e.mask.slice(2)}` } : e);

/** Peels a leading `Not(...)` chain without reparsing every nested suffix. */
function peelNotLayers(e: Ex): { expression: Ex; negated: boolean } {
  const mask = e.mask;
  let k = 0;
  let layers = 0;
  const skipSpace = () => {
    while (k < mask.length && /\s/.test(mask[k]!)) k++;
  };
  for (;;) {
    skipSpace();
    let p = k;
    // Match the optional `::testing::`/`testing::` path by hand.  This keeps
    // the work proportional to the input instead of repeatedly slicing it.
    let name = '';
    while (p < mask.length) {
      if (mask[p] === ':' && mask[p + 1] === ':') {
        p += 2;
        continue;
      }
      const start = p;
      while (p < mask.length && /[\w$@#]/.test(mask[p]!)) p++;
      if (p === start) break;
      name = mask.slice(start, p);
      while (p < mask.length && /\s/.test(mask[p]!)) p++;
      if (mask[p] === ':' && mask[p + 1] === ':') {
        p += 2;
        continue;
      }
      if (mask[p] === '.') {
        p++;
        continue;
      }
      break;
    }
    if (name !== 'Not') break;
    while (p < mask.length && /\s/.test(mask[p]!)) p++;
    if (mask[p] !== '(') break;
    layers++;
    k = p + 1;
  }
  if (!layers) return { expression: e, negated: false };
  skipSpace();
  let end = mask.length;
  while (end > k && /\s/.test(mask[end - 1]!)) end--;
  let closing = layers;
  while (closing && end > k && mask[end - 1] === ')') {
    end--;
    closing--;
  }
  if (closing) return { expression: e, negated: false };
  return { expression: sliceEx(e, k, end), negated: (layers & 1) === 1 };
}

/** One matcher expression (`ElementsAre(1, _, 3)`, `Not(IsEmpty())`, `HasSubstr("a") && EndsWith("z")`). */
function matcherCheck(subject: Ex, m: Ex): Check {
  const text = m.code;
  if (splitTop(m.mask, '||').length > 1) return check(subject.code, 'or', text, 0);
  const ands = splitTop(m.mask, '&&');
  let e = ands.length > 1 ? sliceEx(m, ands[0]![0], ands[0]![1]) : m;
  let negated = false;
  if (e.mask.startsWith('!')) {
    negated = true;
    e = sliceEx(e, 1);
  }
  const peeled = peelNotLayers(dropRoot(e));
  negated = negated !== peeled.negated;
  e = peeled.expression;
  const c = chain(dropRoot(e)).links[0];
  const name = c ? lastName(c.name) : '';
  if (!c || (!c.args.length && !/\(/.test(e.mask))) {
    // A bare value is Eq(value); a bare name is a matcher defined elsewhere, or `_`.
    if (name === '_') return check(subject.code, '_', '', 0);
    const strength: Strength = negated ? 1 : cLiteral(e.code) ? 2 : 1;
    return check(subject.code, 'Eq', text, strength, { negated });
  }
  let strength: Strength = MATCHER_STRENGTH[name] ?? 1;
  if (strength === 2 && c.args.some((a) => /^(?:(?:::)?testing::)?_$/.test(norm(a.code)))) strength = 1;
  if (negated) strength = name === 'IsNull' || name === 'IsEmpty' ? 0 : (Math.min(strength, 1) as Strength);
  return check(subject.code, name, text, strength, { negated });
}

/** gMock's `EXPECT_CALL(mock, Method(args)).Times(n)`: an exact count of calls with exact arguments is exact. */
function mockCheck(args: Ex[], whole: Ex): Check[] {
  const [obj, call] = args;
  if (!obj || !call) return [];
  const c = chain(call).links[0];
  const method = c ? lastName(c.name) : norm(call.code);
  const links = chain(whole).links.slice(1);
  const named = (n: string) => links.filter((l) => lastName(l.name) === n);
  const times = named('Times')[0];
  let strength: Strength = 2;
  if (times) {
    const t = norm(times.argText.code);
    if (/AnyNumber\(\)$/.test(t) || /AtLeast\(0\)$/.test(t)) strength = 0;
    else if (/AtLeast|AtMost|Between/.test(t)) strength = 1;
  } else if (named('WillRepeatedly').length) strength = named('WillOnce').length ? 1 : 0;
  // `_` arguments, or none given, match any call.
  const anyArgs = !/\(/.test(call.mask) || (c?.args ?? []).some((a) => /^(?:(?:::)?testing::)?_$/.test(norm(a.code)));
  if (anyArgs && strength > 0) strength = (strength - 1) as Strength;
  const expected = [c?.argText.code ?? '', times ? `Times(${times.argText.code})` : ''].filter(Boolean).join(';');
  return [check(`${norm(obj.code)}.${method}`, 'EXPECT_CALL', expected, strength)];
}

// ------------------------------------------------------------------ assertion macros

function gtest(op: string, args: Ex[], whole: Ex): Check[] {
  const [a, b] = args;
  if (op === 'TRUE') return cond(a);
  if (op === 'FALSE') return cond(a, true);
  if (/^(EQ|STREQ|STRCASEEQ|FLOAT_EQ|DOUBLE_EQ)$/.test(op)) return equality(a, '==', b);
  if (/^(STRNE|STRCASENE)$/.test(op)) return equality(a, '!=', b);
  if (op in OPS) return equality(a, OPS[op]!, b);
  if (op === 'NEAR') return a && b ? [{ ...ordered(a.code, '==', b.code, cLiteral), matcher: 'near', strength: 1 }] : [];
  if (op === 'THAT') return a && b ? [matcherCheck(a, b)] : [];
  if (op === 'THROW') return loose(a, 'throws', args.slice(1));
  if (op === 'ANY_THROW') return loose(a, 'throws', [], 0);
  if (op === 'NO_THROW') return loose(a, 'no_throw', [], 0);
  if (/^(DEATH|DEATH_IF_SUPPORTED|DEBUG_DEATH|EXIT)$/.test(op)) return loose(a, op.toLowerCase(), args.slice(1));
  if (/^PRED(?:_FORMAT)?\d$/.test(op)) return loose(args[1], 'pred', [a!].filter(Boolean));
  if (op === 'NO_FATAL_FAILURE') return loose(a, 'no_fatal_failure', [], 0);
  if (op === 'CALL') return mockCheck(args, whole);
  return loose(a, op, args.slice(1));
}

/** Catch2 and doctest: REQUIRE, CHECK, REQUIRE_FALSE, CHECK_THAT, CHECK_EQ, CHECK_THROWS_AS... */
function catchDoctest(op: string, args: Ex[]): Check[] {
  const [a, b, c] = args;
  switch (op) {
    case '': case 'UNARY': case 'MESSAGE': return cond(a);
    case 'FALSE': case 'UNARY_FALSE': case 'FALSE_MESSAGE': return cond(a, true);
    case 'THAT': return a && b ? [matcherCheck(a, b)] : [];
    case 'THROWS': return loose(a, 'throws', [], 0);
    case 'THROWS_AS': return loose(a, 'throws', args.slice(1));
    case 'THROWS_WITH': return loose(a, 'throws_with', args.slice(1), b && cLiteral(b.code) ? 2 : 1);
    case 'THROWS_WITH_AS': return loose(a, 'throws_with', args.slice(1), 2);
    case 'THROWS_MATCHES': return loose(a, 'throws', [b, c].filter((x): x is Ex => !!x));
    case 'NOTHROW': return loose(a, 'no_throw', [], 0);
    default:
      if (op in OPS) return equality(a, OPS[op]!, b);
      return loose(a, op, args.slice(1));
  }
}

function boost(op: string, args: Ex[]): Check[] {
  const [a, b] = args;
  switch (op) {
    case '': case 'MESSAGE': return cond(a);
    case 'EQUAL': case 'BITWISE_EQUAL': return equality(a, '==', b);
    case 'EQUAL_COLLECTIONS': return a && args[2] ? [check(a.code, '==', args[2].code, 2)] : [];
    case 'CLOSE': case 'CLOSE_FRACTION': return a && b ? [{ ...ordered(a.code, '==', b.code, cLiteral), matcher: 'close', strength: 1 }] : [];
    case 'SMALL': return loose(a, 'small', args.slice(1));
    case 'THROW': case 'EXCEPTION': return loose(a, 'throws', args.slice(1));
    case 'NO_THROW': return loose(a, 'no_throw', [], 0);
    case 'PREDICATE': return loose(b, 'pred', [a!].filter(Boolean));
    default:
      if (op in OPS) return equality(a, OPS[op]!, b);
      return loose(a, op, args.slice(1));
  }
}

/** Unity's TEST_ASSERT family. Its order is (expected, actual), and (threshold, actual) for comparisons. */
function unity(op: string, args: Ex[]): Check[] {
  const o = op.replace(/_MESSAGE$/, '');
  const [a, b, c] = args;
  if (o === '' || o === 'TRUE') return cond(a);
  if (o === 'FALSE' || o === 'UNLESS') return cond(a, true);
  if (o === 'NULL') return a ? [check(a.code, '==', 'NULL', 2)] : [];
  if (o === 'NOT_NULL') return a ? [check(a.code, '!=', 'NULL', 0, { negated: true })] : [];
  if (o === 'EMPTY') return loose(a, 'empty', [], 2);
  if (o === 'NOT_EMPTY') return loose(a, 'empty', [], 0);
  if (/_WITHIN$/.test(o)) return c && b ? [check(c.code, 'within', `${b.code},${a?.code ?? ''}`, 1)] : [];
  if (/^NOT_EQUAL/.test(o)) return equality(a, '!=', b);
  if (/^(?:EACH_)?EQUAL|^BITS$/.test(o)) return o === 'BITS' ? equality(b, '==', c) : equality(a, '==', b);
  const cmp = /^(GREATER_THAN|LESS_THAN|GREATER_OR_EQUAL|LESS_OR_EQUAL)/.exec(o);
  if (cmp) return equality(b, { GREATER_THAN: '>', LESS_THAN: '<', GREATER_OR_EQUAL: '>=', LESS_OR_EQUAL: '<=' }[cmp[1]!]!, a);
  return loose(a, `TEST_ASSERT_${o}`, args.slice(1));
}

/** CMocka's assert_* and libcheck's ck_assert_*. */
function cFunctions(name: string, args: Ex[]): Check[] {
  const [a, b] = args;
  const n = name.replace(/^ck_assert_?/, '').replace(/^assert_/, '').replace(/(?:^|_)msg$/, '');
  if (n === '' || n === 'true') return cond(a);
  if (n === 'false') return cond(a, true);
  if (/^(null|ptr_null)$/.test(n)) return a ? [check(a.code, '==', 'NULL', 2)] : [];
  if (/^(non_null|ptr_nonnull|not_null)$/.test(n)) return a ? [check(a.code, '!=', 'NULL', 0, { negated: true })] : [];
  const op = /_(eq|ne|lt|le|gt|ge)(?:_tol)?$/.exec(n);
  if (op) return equality(a, OPS[op[1]!.toUpperCase()]!, b);
  if (/_not_equal$/.test(n)) return equality(a, '!=', b);
  if (/_equal$/.test(n)) return equality(a, '==', b);
  return loose(a, name, args.slice(1));
}

const ASSERT_NAME =
  /^(?:(?:GTEST_)?(?:EXPECT|ASSERT)_[A-Z0-9_]+|(?:CATCH_|DOCTEST_)?(?:REQUIRE|CHECK|STATIC_REQUIRE|STATIC_CHECK)(?:_[A-Z_]+)?|BOOST_(?:CHECK|REQUIRE)(?:_[A-Z_]+)?|BOOST_TEST(?:_REQUIRE|_CHECK)?|TEST_ASSERT(?:_[A-Z0-9_]+)?|assert|static_assert|assert_[a-z_]+|ck_assert(?:_[a-z_]+)?)$/;
/** Look like assertions but report or warn without failing the test. */
const NOT_ASSERT = /^(?:(?:CATCH_|DOCTEST_)?CHECK_NOFAIL|(?:CATCH_|DOCTEST_)?CHECKED_(?:IF|ELSE)|BOOST_(?:CHECK|REQUIRE)_(?:WARN\w*))$/;
const isAssert = (name: string) => ASSERT_NAME.test(name) && !NOT_ASSERT.test(name);

function assertChecks(call: Call, s: Stmt): Check[] {
  const name = call.name.replace(/^(?:GTEST_|CATCH_|DOCTEST_)/, '');
  const { args } = call;
  let m = /^(?:EXPECT|ASSERT)_(\w+)$/.exec(name);
  if (m) return gtest(m[1]!, args, sliceEx(s, call.at));
  m = /^(?:REQUIRE|CHECK|STATIC_REQUIRE|STATIC_CHECK)(?:_(\w+))?$/.exec(name);
  if (m) return catchDoctest(m[1] ?? '', args);
  m = /^BOOST_TEST(?:_(?:REQUIRE|CHECK))?$/.exec(name);
  if (m) return cond(args[0]);
  m = /^BOOST_(?:CHECK|REQUIRE)(?:_(\w+))?$/.exec(name);
  if (m) return boost(m[1] ?? '', args);
  m = /^TEST_ASSERT(?:_(\w+))?$/.exec(name);
  if (m) return unity(m[1] ?? '', args);
  if (name === 'assert' || name === 'static_assert') return cond(args[0]);
  return cFunctions(name, args);
}

const CALL = /(?<![\w.$])(?<!->)(?<!::)()([A-Za-z_]\w*)\s*\(/g;

/** Calls whose status is known to fail the process, versus calls that leave it early. */
const EXIT_CALL = /^(?:(?:std::)?exit|_exit|_Exit|(?:std::)?quick_exit)\s*\(/;
const isFailingExit = (text: string): boolean => {
  if (!EXIT_CALL.test(text)) return false;
  const open = text.indexOf('(');
  const arg = open < 0 ? '' : text.slice(open + 1).replace(/\s*\).*$/, '').trim();
  return /^(?:1|-1|EXIT_FAILURE)$/.test(arg);
};
const isEarlyExit = (text: string): boolean => EXIT_CALL.test(text) && !isFailingExit(text);
/** Statements that fail the test, so an `if` around one asserts the opposite of its condition. */
const FAIL =
  /^(?:(?:GTEST_)?FAIL|ADD_FAILURE|ADD_FAILURE_AT|GTEST_FAIL_AT|FAIL_CHECK|CATCH_FAIL|CATCH_FAIL_CHECK|DOCTEST_FAIL|DOCTEST_FAIL_CHECK|BOOST_FAIL|BOOST_ERROR|BOOST_TEST_FAIL|TEST_FAIL|TEST_FAIL_MESSAGE|fail|fail_msg|ck_abort|ck_abort_msg|(?:std::)?abort|(?:std::)?terminate)\s*\(|^throw\b|^return\s+(?:1|-1|EXIT_FAILURE)\s*;|^(?:assert|CHECK|REQUIRE)\s*\(\s*(?:false|0|!\s*")/;
const failsIn = (b: Block | undefined) => !!b && b.body.some((x) => FAIL.test(x.mask) || isFailingExit(x.mask));
const SKIP = /^(?:GTEST_SKIP|SKIP|CATCH_SKIP|TEST_IGNORE|TEST_IGNORE_MESSAGE)\s*\(/;
const PASS_RETURN = /^(?:co_)?return\b(?!\s+(?:1|-1|EXIT_FAILURE)\s*;)/;
const EARLY_CONTROL = /^(?:goto\b|longjmp\s*\()/;

function headOf(s: Stmt, i: number): Ex {
  const from = i === 0 ? 0 : s.blocks[i - 1]!.close + 1 - s.start;
  return sliceEx(s, from, s.blocks[i]!.open - s.start);
}

/** The condition of `if (cond)` or `else if (cond)` at the start of `h`, and the offset past its `)`. */
function ifCondition(h: Ex): { cond: Ex; end: number } | null {
  const m = /^(?:else\s+)?if\s*(?:constexpr\s*)?\(/.exec(h.mask);
  if (!m) return null;
  const close = matching(h.mask, m[0].length - 1);
  if (close < 0) return null;
  return { cond: sliceEx(h, m[0].length, close), end: close + 1 };
}

// ------------------------------------------------------------------ test declarations

/** The text of a string literal, or null when `code` isn't one. */
function stringValue(code: string): string | null {
  const t = code.trim();
  const decode = (raw: string): string | null => {
    const out: string[] = [];
    for (let k = 0; k < raw.length; k++) {
      if (raw[k] !== '\\') {
        out.push(raw[k]!);
        continue;
      }
      if (++k >= raw.length) return null;
      const c = raw[k]!;
      const simple: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', a: '\x07', '\\': '\\', '"': '"', "'": "'", '?': '?' };
      if (simple[c] !== undefined) {
        out.push(simple[c]!);
        continue;
      }
      if (c === 'x') {
        const h = /^[\da-fA-F]{1,2}/.exec(raw.slice(k + 1));
        if (!h) return null;
        out.push(String.fromCharCode(parseInt(h[0], 16)));
        k += h[0].length;
        continue;
      }
      if (c === 'u' || c === 'U') {
        const count = c === 'u' ? 4 : 8;
        const h = new RegExp(`^[\\da-fA-F]{${count}}`).exec(raw.slice(k + 1));
        if (!h) return null;
        const point = parseInt(h[0], 16);
        if (point > 0x10ffff) return null;
        out.push(String.fromCodePoint(point));
        k += h[0].length;
        continue;
      }
      if (/[0-7]/.test(c)) {
        const oct = /^[0-7]{0,2}/.exec(raw.slice(k + 1))?.[0] ?? '';
        out.push(String.fromCharCode(parseInt(c + oct, 8)));
        k += oct.length;
        continue;
      }
      out.push(c);
    }
    return out.join('');
  };
  let i = 0;
  let value = '';
  let count = 0;
  while (i < t.length) {
    while (i < t.length && /\s/.test(t[i]!)) i++;
    const start = i;
    while (i < t.length && /[uUL8]/.test(t[i]!)) i++;
    const prefix = t.slice(start, i);
    if (t[i] === 'R' && t[i + 1] === '"') {
      i += 2;
      const open = t.indexOf('(', i);
      if (open < 0 || open - i > 16) return null;
      const delimiter = t.slice(i, open);
      if (/[\s()\\"]/.test(delimiter)) return null;
      const closeText = `)${delimiter}"`;
      const close = t.indexOf(closeText, open + 1);
      if (close < 0) return null;
      value += t.slice(open + 1, close);
      i = close + closeText.length;
      count++;
      continue;
    }
    if (t[i] !== '"') return null;
    i++;
    let raw = '';
    let closed = false;
    while (i < t.length) {
      if (t[i] === '\\') {
        raw += t[i]!;
        i++;
        if (i < t.length) raw += t[i++]!;
      } else if (t[i] === '"') {
        i++;
        closed = true;
        break;
      } else raw += t[i++]!;
    }
    if (!closed) return null;
    const decoded = decode(raw);
    if (decoded === null) return null;
    value += decoded;
    count++;
  }
  return count ? value : null;
}

const named = (e: Ex | undefined): string => (e ? (stringValue(e.code) ?? norm(e.code)) : '');

/** Modifiers from Catch2 tags: `[.]`, `[.slow]` and `[!hide]` hide a test, `[!mayfail]` and `[!shouldfail]` expect it to fail. */
function tagMods(tags: string | null): string[] {
  if (tags === null) return ['skipIf'];
  const mods: string[] = [];
  for (const m of tags.matchAll(/\[([^\]]*)\]/g)) {
    const t = m[1]!.trim();
    if (t === '!hide' || t === 'hide' || t.startsWith('.')) mods.push('skip');
    if (t === '!mayfail' || t === '!shouldfail') mods.push('fails');
  }
  return mods;
}

/** Modifiers from doctest (`* doctest::skip()`) and Boost.Test (`* boost::unit_test::disabled()`) decorators. */
function decoratorMods(parts: Ex[]): string[] {
  const mods: string[] = [];
  const pieces = parts.flatMap((p) => splitTop(p.mask, '*').map(([a, b]) => sliceEx(p, a, b)));
  for (const e of pieces) {
    const link = chain(dropRoot(e)).links[0];
    if (!link) continue;
    const name = lastName(link.name);
    const arg = link.args[0] ? norm(link.args[0].code) : '';
    if (name === 'skip') mods.push(arg === '' || arg === 'true' ? 'skip' : arg === 'false' ? '' : 'skipIf');
    else if (name === 'disabled') mods.push('skip');
    else if (name === 'enable_if') mods.push(norm(link.generic) === 'true' ? '' : norm(link.generic) === 'false' ? 'skip' : 'skipIf');
    else if (name === 'precondition') mods.push('skipIf');
    else if (name === 'may_fail' || name === 'should_fail' || name === 'expected_failures') mods.push('fails');
  }
  return mods.filter(Boolean);
}

/** Boost.Test decorators written as a macro immediately before a declaration. */
function boostDecoratorMods(e: Ex): string[] {
  const marker = e.mask.lastIndexOf('BOOST_TEST_DECORATOR');
  if (marker < 0) return [];
  const open = e.mask.indexOf('(', marker);
  if (open < 0) return [];
  const close = matching(e.mask, open);
  if (close < 0 || e.mask.slice(close + 1).trim()) return [];
  return decoratorMods(argsOf(sliceEx(e, open + 1, close)));
}

function boostDecoratorModsBefore(src: Source, at: number): string[] {
  const marker = src.mask.lastIndexOf('BOOST_TEST_DECORATOR', at);
  if (marker < 0) return [];
  const open = src.mask.indexOf('(', marker);
  if (open < 0 || open >= at) return [];
  const close = matching(src.mask, open);
  if (close < 0 || close > at || src.mask.slice(close + 1, at).trim()) return [];
  return decoratorMods(argsOf(sliceEx(src, open + 1, close)));
}

/** `"name" * doctest::skip()`: the name and the decorators. */
function nameAndDecorators(e: Ex | undefined): { name: string; decorators: Ex[] } {
  if (!e) return { name: '', decorators: [] };
  const parts = splitTop(e.mask, '*').map(([a, b]) => sliceEx(e, a, b));
  return { name: named(parts[0]), decorators: parts.slice(1) };
}

const GTEST = /^(?:GTEST_TEST|TEST|TEST_F|TEST_P|TYPED_TEST|TYPED_TEST_P|IGNORE_TEST)$/;
const CATCH = /^(?:TEST_CASE|SCENARIO|TEMPLATE_TEST_CASE|TEMPLATE_TEST_CASE_SIG|TEMPLATE_PRODUCT_TEST_CASE|TEMPLATE_PRODUCT_TEST_CASE_SIG|TEMPLATE_LIST_TEST_CASE|TEST_CASE_TEMPLATE|TEST_CASE_TEMPLATE_DEFINE|SCENARIO_TEMPLATE|SCENARIO_TEMPLATE_DEFINE)$/;
const CATCH_METHOD = /^(?:TEST_CASE_METHOD|TEMPLATE_TEST_CASE_METHOD|TEMPLATE_TEST_CASE_METHOD_SIG|TEMPLATE_PRODUCT_TEST_CASE_METHOD|TEMPLATE_LIST_TEST_CASE_METHOD|SCENARIO_METHOD|TEST_CASE_FIXTURE)$/;
const BOOST_CASE = /^(?:BOOST_AUTO_TEST_CASE|BOOST_FIXTURE_TEST_CASE|BOOST_DATA_TEST_CASE|BOOST_AUTO_TEST_CASE_TEMPLATE|BOOST_FIXTURE_TEST_CASE_TEMPLATE|BOOST_DATA_TEST_CASE_F|BOOST_PARAM_TEST_CASE)$/;
const SECTION: Record<string, string> = { SECTION: '', SUBCASE: '', GIVEN: 'Given: ', WHEN: 'When: ', THEN: 'Then: ', AND_GIVEN: 'And given: ', AND_WHEN: 'And when: ', AND_THEN: 'And: ' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(SECTION, null);
/** Macro names that mark a file as one whose tests are declared with macros, so `void test_x(void)` functions aren't tests there. */
const DECLARING = /\b(?:(?:CATCH_|DOCTEST_)?(?:TEST_CASE|SCENARIO)\w*|GTEST_TEST|TEST|TEST_F|TEST_P|TYPED_TEST\w*|IGNORE_TEST|BOOST_\w*TEST_CASE\w*|START_TEST)\s*\(/;

const unprefixed = (name: string) => name.replace(/^(?:CATCH_|DOCTEST_)(?=TEST_CASE|SCENARIO|TEMPLATE|SECTION|SUBCASE|GIVEN|WHEN|THEN|AND_|TEST_SUITE)/, '');

interface FlatSuite {
  at: number;
  path: string[];
  mods: string[][];
}

/** Boost.Test and doctest suites opened and closed by macros rather than braces, as the path in force after each one. */
function flatSuites(src: Source): FlatSuite[] {
  const out: FlatSuite[] = [];
  const path: string[] = [];
  const mods: string[][] = [];
  const re = /\b(BOOST_AUTO_TEST_SUITE|BOOST_FIXTURE_TEST_SUITE|BOOST_AUTO_TEST_SUITE_END|(?:DOCTEST_)?TEST_SUITE_BEGIN|(?:DOCTEST_)?TEST_SUITE_END)\s*\(/g;
  for (const m of src.mask.matchAll(re)) {
    const open = m.index + m[0].length - 1;
    const close = matching(src.mask, open);
    if (close < 0) continue;
    if (/_END$/.test(m[1]!)) {
      path.pop();
      mods.pop();
    } else {
      const args = argsOf(sliceEx({ code: src.code, mask: src.mask }, open + 1, close));
      if (/TEST_SUITE_BEGIN$/.test(m[1]!)) {
        const nd = nameAndDecorators(args[0]);
        path.push(nd.name);
        mods.push([...decoratorMods(nd.decorators), ...boostDecoratorModsBefore(src, m.index)]);
      } else {
        path.push(named(args[0]));
        mods.push([...decoratorMods(args.slice(m[1] === 'BOOST_FIXTURE_TEST_SUITE' ? 2 : 1)), ...boostDecoratorModsBefore(src, m.index)]);
      }
    }
    out.push({ at: m.index, path: [...path], mods: mods.map((x) => [...x]) });
  }
  return out;
}

function makeReader(src: Source, mainTests: Set<string>): Reader {
  const flat = flatSuites(src);
  const flatAt = (offset: number) => {
    let cur: FlatSuite | undefined;
    for (const f of flat) if (f.at < offset) cur = f;
    return cur ?? { at: 0, path: [], mods: [] };
  };
  const macroTests = DECLARING.test(src.mask);

  const declare = (s: Stmt, b: Block, i: number, inTest: boolean): Found | null => {
    const h = headOf(s, i);
    const call = lastCall(h);
    if (!call) return null;
    const name = unprefixed(call.name);
    const args = call.args;
    if (inTest) {
      if (!(name in SECTION)) return null;
      const n = stringValue(args[0]?.code ?? '');
      return n === null ? null : { kind: 'test', name: `${SECTION[name]}${n}`, mods: [], body: b };
    }
    const scope = flatAt(b.open);
    const prefix = (n: string) => [...scope.path, n].filter(Boolean).join('/');
    const inherited = scope.mods.flat();
    if (GTEST.test(name)) {
      const parts = args.map((a) => norm(a.code));
      if (!parts.length || parts.length > 2) return null;
      const disabled = parts.some((p) => p.startsWith('DISABLED_')) || name === 'IGNORE_TEST';
      const key = parts.map((p) => p.replace(/^DISABLED_/, '')).join('.');
      return { kind: 'test', name: key, mods: disabled ? ['skip'] : [], body: b };
    }
    if (CATCH.test(name) || CATCH_METHOD.test(name)) {
      const at = CATCH_METHOD.test(name) ? 1 : 0;
      const nd = nameAndDecorators(args[at]);
      const tagArg = args[at + 1];
      const tags = tagArg ? stringValue(tagArg.code) : '';
      const title = /^SCENARIO/.test(name) ? `Scenario: ${nd.name}` : nd.name;
      return { kind: 'test', name: prefix(title), mods: [...new Set([...inherited, ...tagMods(tags), ...decoratorMods(nd.decorators)])], body: b };
    }
    if (name === 'TEST_SUITE') {
      const nd = nameAndDecorators(args[0]);
      return { kind: 'suite', name: nd.name, mods: decoratorMods(nd.decorators), body: b };
    }
    if (BOOST_CASE.test(name)) {
      const first = name === 'BOOST_DATA_TEST_CASE_F' ? 1 : 0;
      const decorators = name === 'BOOST_AUTO_TEST_CASE' ? args.slice(1) : name === 'BOOST_FIXTURE_TEST_CASE' ? args.slice(2) : [];
      const beforeDecorators = boostDecoratorMods(call.before);
      // BOOST_AUTO_TEST_CASE_EXPECTED_FAILURES(name, n) sits just before the case, with no semicolon.
      const expectFail = /\bBOOST_AUTO_TEST_CASE_EXPECTED_FAILURES\s*\(/.test(call.before.mask) ? ['fails'] : [];
      return { kind: 'test', name: prefix(named(args[first])), mods: [...new Set([...inherited, ...decoratorMods(decorators), ...beforeDecorators, ...expectFail])], body: b };
    }
    if (name === 'START_TEST') return { kind: 'test', name: named(args[0]), mods: [], body: b };
    // Unity and CMocka: `void test_x(void)` in a file that declares no tests with macros.
    if (!macroTests && /^test\w*$/i.test(call.name) && /^(?:static\s+)?(?:inline\s+)?void$/.test(call.before.mask.trim()) && /^(?:|void|void\*\*\w+)$/.test(norm(args.map((a) => a.code).join(',')))) {
      return { kind: 'test', name: call.name, mods: [], body: b };
    }
    if (call.name === 'main' && /^(?:int|auto)$/.test(call.before.mask.trim())) {
      mainTests.add('main');
      return { kind: 'test', name: 'main', mods: [], body: b };
    }
    return null;
  };

  return {
    declares(s, at) {
      const out: Found[] = [];
      s.blocks.forEach((b, i) => {
        const f = declare(s, b, i, !!at.test);
        if (f) out.push(f);
      });
      return out;
    },

    checks(s) {
      const out: Check[] = [];
      // if (cond) { FAIL(); } asserts that cond is false.
      s.blocks.forEach((b, i) => {
        const c = ifCondition(headOf(s, i));
        if (c && c.cond.mask && failsIn(b)) out.push(...cond(c.cond, true));
      });
      if (!s.blocks.length) {
        const c = ifCondition(s);
        if (c) {
          const tail = s.mask.slice(c.end).trim();
          if (FAIL.test(tail) || isFailingExit(tail)) out.push(...cond(c.cond, true));
        }
      }
      for (const call of callsIn(s, CALL, isAssert)) out.push(...assertChecks(call, s));
      return out;
    },

    skip(s) {
      if (SKIP.test(s.mask)) return 'skip';
      const c = ifCondition(s);
      const tail = c && !s.blocks.length ? s.mask.slice(c.end).trim() : '';
      if (isEarlyExit(s.mask.trim()) || EARLY_CONTROL.test(s.mask.trim()) || isEarlyExit(tail) || EARLY_CONTROL.test(tail)) return c ? 'skipIf' : 'skip';
      return c && !s.blocks.length && SKIP.test(tail) ? 'skip' : null;
    },

    swallows(s, b) {
      if (!/^catch\b/.test(b.head)) return false;
      const tryBlock = s.blocks.find((x) => /^try$/.test(x.head));
      // try { f(); FAIL(); } catch (const E&) {} checks that f throws.
      if (tryBlock && [...walk(tryBlock.body)].some((x) => FAIL.test(x.mask))) return false;
      return ![...walk(b.body)].some((x) => FAIL.test(x.mask) || /^throw\b/.test(x.mask) || SKIP.test(x.mask) || callsIn(x, CALL, isAssert).length > 0);
    },

    returns(s) {
      if (PASS_RETURN.test(s.mask)) return true;
      if (isEarlyExit(s.mask.trim()) || EARLY_CONTROL.test(s.mask.trim())) return true;
      const c = ifCondition(s.blocks.length ? headOf(s, 0) : s);
      if (!c) return false;
      if (!s.blocks.length) {
        const tail = s.mask.slice(c.end).trim();
        return PASS_RETURN.test(tail) || isEarlyExit(tail) || EARLY_CONTROL.test(tail);
      }
      const b = s.blocks[0]!;
      return !failsIn(b) && b.body.some((x) => PASS_RETURN.test(x.mask) || isEarlyExit(x.mask) || EARLY_CONTROL.test(x.mask));
    },

    isHelper(s) {
      return /^(?:(?:static\s+)?(?:const\s+)?auto|std::function\s*<[^]*?>)\s*&{0,2}\s*\w+\s*=\s*\[/.test(s.mask) || /^(?:struct|class)\b/.test(s.mask);
    },
  };
}

export function analyzeCppTestFile(_file: string, text: string): TestFileModel {
  // A directive on the last line with no newline after it still ends there.
  const full = text.endsWith('\n') ? text : `${text}\n`;
  let src = readSource(full, cppSyntax());
  // Braces split across #if / #else balance only when the #else branches are read, and an
  // `extern "C" {` closed in another file only when it is left out.
  for (const mode of [{ elseBranch: true }, { linkage: true }, { elseBranch: true, linkage: true }]) {
    if (src.ok) break;
    const alt = readSource(full, cppSyntax(mode));
    if (alt.ok) src = alt;
  }
  const mains = new Set<string>();
  const model = buildModel(src, makeReader(src, mains));
  const unknownLines = unknownConditionalLines(full, full, true);
  const hasTestDirective = full.split('\n').some((line) => /^\s*#\s*(?:define|undef)\s+(?:ASSERT_[A-Z0-9_]*|EXPECT_[A-Z0-9_]*|GTEST\w*|CATCH\w*|DOCTEST_CONFIG_DISABLE|CATCH_CONFIG_DISABLE)\b/.test(line));
  for (const t of model.tests) if (unknownLines.has(t.line - 1)) t.modifiers.push('skipIf');
  // main() is a test only in a file of plain assert() checks: one with test cases, or no checks in main, just runs them.
  if (mains.size) {
    const main = model.tests.find((t) => t.key === 'main');
    if (main && (model.tests.length > 1 || !main.assertions.length)) model.tests.splice(model.tests.indexOf(main), 1);
  }
  // A section runs as part of its test case, whose tags and decorators it can't have of its own:
  // a test case hidden by a tag is one skipped test, not one per section.
  const byKey = new Map(model.tests.map((t) => [t.key, t]));
  for (const t of model.tests) {
    const parent = byKey.get(t.suitePath.join(' › '));
    if (parent && parent !== t) t.modifiers = t.modifiers.filter((m) => !parent.modifiers.includes(m));
  }
  if (!model.suites.some((s) => s.key === FILE_SUITE)) model.suites.unshift({ key: FILE_SUITE, name: FILE_SUITE, suitePath: [], kind: 'suite', line: 1, endLine: src.lineAt(text.length), modifiers: [], assertions: [], bodyHash: '', swallowingTry: [], earlyReturns: [] });
  if (hasTestDirective) {
    const suite = model.suites.find((s) => s.key === FILE_SUITE);
    if (suite) suite.modifiers.push('skipIf');
  }
  for (const t of model.tests) t.modifiers = [...new Set(t.modifiers)];
  for (const s of model.suites) s.modifiers = [...new Set(s.modifiers)];
  return model;
}

const EXTS = ['c', 'cc', 'cpp', 'cxx', 'h', 'hh', 'hpp', 'hxx'];

/** A test file `foo_test.cc`, `foo_unittest.cpp`, `FooTest.cpp` or `test_foo.c` tests `foo` next to it, or in the folder above a test/ folder. */
export function cppSubjects(testPath: string): string[] {
  const dir = path.posix.dirname(testPath);
  const base = path.posix.basename(testPath).replace(/\.[^.]+$/, '');
  const stem = base.replace(/(?:_unittest|_test|_tests|Tests?)$/, '').replace(/^test_/, '');
  if (!stem || stem === base) return [];
  const dirs = [dir];
  if (/(^|\/)tests?$/.test(dir)) {
    const parent = path.posix.dirname(dir);
    dirs.push(parent, parent === '.' ? 'src' : `${parent}/src`);
  }
  return dirs.flatMap((d) => EXTS.map((e) => (d === '.' ? `${stem}.${e}` : `${d}/${stem}.${e}`)));
}

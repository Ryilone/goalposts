import path from 'node:path';
import type { Assertion, Strength, TestCase, TestFileModel } from '../testModel.js';
import { alwaysEqual, buildModel, check, conditionChecks, isLiteral, isTrueLiteral, symmetric, type Check, type Found, type Reader } from './build.js';
import { anyIn, argSpans, blockCondition, blockIn, emptyBlock, exprBlock, idle, ifParts, markFlow, own, type Span } from './closures.js';
import { argsOf, chain, lastName, matching, norm, quoted, readSource, sliceEx, splitTop, trimEx, walk, type Block, type Ex, type Link, type Lit, type Source, type Stmt, type Syntax } from './source.js';

/**
 * PHP tests: PHPUnit test classes (`testX` methods, `@test` and `#[Test]`), Pest's `test()`,
 * `it()` and `describe()`, and their data providers and datasets, whose rows count as one check
 * each. Assertions are PHPUnit's (`$this->assertX`, `self::assertX`, `Assert::assertX`), Laravel's
 * response and database assertions, Pest's `expect()` chains, and mock expectations from PHPUnit,
 * Mockery and Prophecy. Text outside `<?php ... ?>` is HTML and is blanked before reading.
 */

// ------------------------------------------------------------------ literals

const LABEL_CHAR = /[A-Za-z0-9_\u0080-\uffff]/;

/** From the `{` at `open`, the index just past its matching `}`, skipping strings inside. */
function skipBraces(src: string, open: number): number {
  let depth = 0;
  let j = open;
  while (j < src.length) {
    const c = src[j]!;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return j + 1;
    } else if ((c === '/' && src[j + 1] === '/') || (c === '#' && src[j + 1] !== '[')) {
      // Interpolated expressions use PHP's scripting lexer too. A quote or brace in a comment
      // must not change the interpolation depth (and #[...] is an attribute, not a comment).
      const e = src.indexOf('\n', j + 2);
      j = e < 0 ? src.length : e;
      continue;
    } else if (c === '/' && src[j + 1] === '*') {
      const e = src.indexOf('*/', j + 2);
      j = e < 0 ? src.length : e + 2;
      continue;
    } else if (c === "'" || c === '"' || c === '`') {
      const lit = phpLiteral(src, j);
      if (lit) {
        j = Math.max(lit.end, j + 1);
        continue;
      }
    }
    j++;
  }
  return src.length;
}

/** A double-quoted or backtick string: `{$...}` and `${...}` hold code, which may hold braces and strings. */
function interpolated(src: string, i: number, q: string): Lit {
  let j = i + 1;
  while (j < src.length) {
    const c = src[j]!;
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === q) return { end: j + 1, from: i + 1, to: j };
    if (c === '{' && src[j + 1] === '$') {
      j = skipBraces(src, j);
      continue;
    }
    if (c === '$' && src[j + 1] === '{') {
      j = skipBraces(src, j + 1);
      continue;
    }
    j++;
  }
  return { end: src.length, from: i + 1, to: src.length };
}

const HEREDOC = /<<<[ \t]*(["']?)([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)\1\r?\n/y;

/** Heredoc and nowdoc. Since PHP 7.3 the closing label may be indented and followed by anything that isn't part of a name. */
function heredoc(src: string, i: number): Lit | null {
  HEREDOC.lastIndex = i;
  const m = HEREDOC.exec(src);
  if (!m) return null;
  const label = m[2]!;
  const from = i + m[0].length;
  let lineStart = from;
  for (;;) {
    let k = lineStart;
    while (src[k] === ' ' || src[k] === '\t') k++;
    if (src.startsWith(label, k) && !LABEL_CHAR.test(src[k + label.length] ?? '')) return { end: k + label.length, from, to: lineStart };
    const nl = src.indexOf('\n', lineStart);
    if (nl < 0) return { end: src.length, from, to: src.length };
    lineStart = nl + 1;
  }
}

function phpLiteral(src: string, i: number): Lit | null {
  const c = src[i];
  if (c === "'") return quoted(src, i, "'", true);
  if (c === '"' || c === '`') return interpolated(src, i, c);
  if (c === '<' && src[i + 1] === '<' && src[i + 2] === '<') return heredoc(src, i);
  return null;
}

export const PHP_SYNTAX: Syntax = {
  lineComments: ['//', '#'],
  blockComments: true,
  hashBracketIsCode: true,
  newlineEnds: false,
  literal: phpLiteral,
};

/**
 * The file with everything outside `<?php ... ?>` blanked (same length, newlines kept), so HTML
 * around the code can't break the reading. A closing `?>` ends a statement, so it becomes `;`.
 * A `//` or `#` comment ends at `?>` as well as at the end of the line.
 */
interface PhpCodeResult {
  code: string;
  ambiguousOpenTag: boolean;
}

function readPhpCode(text: string): PhpCodeResult {
  const n = text.length;
  const out = text.split('');
  const blank = (a: number, b: number) => {
    for (let k = a; k < b && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  // PHP's full open tag is lowercase `<?php` followed by ASCII space, tab, CR, LF or EOF.
  // Short `<?` tags depend on configuration, so they are ambiguous and make the file unreadable.
  const OPEN = /<\?(?:php(?=[ \t\r\n]|$)|=)/g;
  let ambiguousOpenTag = false;
  let i = 0;
  let php = false;
  while (i < n) {
    if (!php) {
      const tag = text.indexOf('<?', i);
      if (tag < 0) {
        blank(i, n);
        break;
      }
      OPEN.lastIndex = tag;
      const m = OPEN.exec(text);
      if (!m || m.index !== tag) {
        ambiguousOpenTag = true;
        blank(tag, n);
        break;
      }
      blank(i, tag + m[0].length);
      i = tag + m[0].length;
      php = true;
      continue;
    }
    const c = text[i]!;
    if (c === '?' && text[i + 1] === '>') {
      out[i] = ';';
      out[i + 1] = ' ';
      i += 2;
      php = false;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if ((c === '/' && text[i + 1] === '/') || (c === '#' && text[i + 1] !== '[')) {
      let e = i;
      while (e < n && text[e] !== '\n' && !(text[e] === '?' && text[e + 1] === '>')) e++;
      // A comment cut short by `?>`: blank it here, or the reader would take the tag as part of the comment.
      if (e < n && text[e] === '?') blank(i, e);
      i = e;
      continue;
    }
    if (c === '_' && /^__halt_compiler\s*\(\s*\)/i.test(text.slice(i, i + 40)) && !/[\w$]/.test(text[i - 1] ?? '')) {
      // Everything after __halt_compiler(); is data.
      const semi = text.indexOf(';', i);
      if (semi >= 0) blank(semi + 1, n);
      break;
    }
    const lit = phpLiteral(text, i);
    if (lit) {
      i = Math.max(lit.end, i + 1);
      continue;
    }
    i++;
  }
  return { code: out.join(''), ambiguousOpenTag };
}

export function phpCode(text: string): string {
  return readPhpCode(text).code;
}

// ------------------------------------------------------------------ small readers

/** The text of a PHP string literal, or null if `code` isn't one. */
export function phpString(code: string): string | null {
  const t = code.trim();
  const s = /^'((?:[^'\\]|\\[\s\S])*)'$/.exec(t);
  if (s) return s[1]!.replace(/\\(['\\])/g, '$1');
  const d = /^"((?:[^"\\]|\\[\s\S])*)"$/.exec(t);
  return d ? d[1]! : null;
}

/** Drops a leading namespace path (`\PHPUnit\Framework\Assert::`) so the chain reader sees `Assert::`. */
function stripNs(e: Ex): Ex {
  const m = /^\\?(?:[A-Za-z_]\w*\\)+|^\\(?=[A-Za-z_])/.exec(e.mask);
  return m ? sliceEx(e, m[0].length) : e;
}

interface Attr {
  name: string;
  args: Ex[];
}

/** Leading `#[...]` attribute groups of a declaration head, and the rest of the head. */
function attributes(e: Ex): { attrs: Attr[]; rest: Ex } {
  const attrs: Attr[] = [];
  const m = e.mask;
  let k = 0;
  for (;;) {
    while (k < m.length && /\s/.test(m[k]!)) k++;
    if (!(m[k] === '#' && m[k + 1] === '[')) break;
    const close = matching(m, k + 1);
    if (close < 0) break;
    for (const part of argsOf(sliceEx(e, k + 2, close))) {
      const c = chain(stripNs(part)).links[0];
      if (c) attrs.push({ name: lastName(c.name), args: c.args });
    }
    k = close + 1;
  }
  return { attrs, rest: sliceEx(e, k) };
}

const METHOD = /^((?:(?:public|protected|private|static|final|abstract)\s+)*)function\s+&?\s*([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)\s*\(/;
const CLASS = /^(?:(?:abstract|final|readonly)\s+)*class\s+(\w+)(?:\s+extends\s+\\?([\w\\]+))?/;

interface Method {
  name: string;
  attrs: Attr[];
  body: Block;
  isPublic: boolean;
}

function methodOf(s: Stmt): Method | null {
  const b = s.blocks[0];
  if (!b) return null;
  const { attrs, rest } = attributes({ code: b.headCode, mask: b.head });
  const m = METHOD.exec(rest.mask);
  if (!m) return null;
  return { name: m[2]!, attrs, body: b, isPublic: !/\b(private|protected)\b/.test(m[1]!) };
}

/** The last doc block in a statement's lead. */
/** The last doc comment before a declaration, found by plain search so a long lead can't make a regex backtrack. */
const docOf = (lead: string) => {
  const open = lead.lastIndexOf('/**');
  if (open < 0) return '';
  const close = lead.indexOf('*/', open + 3);
  return close < 0 ? '' : lead.slice(open, close + 2);
};

/** `@requires` in the doc block, or a `#[Requires...]` attribute: the test runs only where the requirement holds. */
const requires = (doc: string, attrs: Attr[]) => /@requires\s/.test(doc) || attrs.some((a) => /^Requires/.test(a.name));

const SELF = /^(?:\$this|self|static|parent|Assert|TestCase)$/;
const MARK_SKIP = /^(?:\$this\s*->\s*|(?:self|static|parent|\w+)\s*::\s*)?markTest(?:Skipped|Incomplete)\s*\(/;
const MARK_INCOMPLETE = /^(?:\$this\s*->\s*|(?:self|static|parent|\w+)\s*::\s*)?markTestIncomplete\s*\(/;
/** PHPUnit's skip/incomplete exceptions, including namespaced and imported forms. */
const SKIP_THROW = /^\s*throw\s+new\s+\\?(?:[\w]+\\)*(?:SkippedWithMessageException|SkippedTestError|IncompleteTestError)\b/;
/** Statements that fail the test. A block holding one turns its `if` condition into a check. */
const FAILS = /^(?:(?:\$this\s*->\s*|(?:self|static|parent|Assert|PHPUnit\\Framework\\Assert)\s*::\s*)fail\s*\(|throw\b)/;

// ------------------------------------------------------------------ data rows

/** Index of a top-level `=>` in masked text, or -1. */
function topArrow(mask: string): number {
  let depth = 0;
  for (let k = 0; k < mask.length - 1; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '=' && mask[k + 1] === '>') return k;
  }
  return -1;
}

/** `[a, b]` or `array(a, b)`: the index of its opening bracket, or -1. */
function arrayOpen(mask: string, from: number): number {
  const m = /^\s*(?:array\s*(?=\()|(?=\[))/.exec(mask.slice(from));
  return m ? from + m[0].length : -1;
}

interface Row {
  line: number;
  check: Check;
  text: string;
}

/** A row of data: named by its key, or by its first value so a dropped row doesn't rename the rest. */
function row(src: Source, s: Stmt, span: Ex & { from: number }): Row {
  const arrow = topArrow(span.mask);
  let name = '';
  let value: Ex = span;
  if (arrow >= 0) {
    const key = span.code.slice(0, arrow).trim();
    name = phpString(key) ?? norm(key);
    value = sliceEx(span, arrow + 2);
  }
  if (!name) {
    const open = arrayOpen(value.mask, 0);
    const close = open >= 0 ? matching(value.mask, open) : -1;
    const first = close > 0 ? splitTop(value.mask.slice(open + 1, close))[0] : undefined;
    const firstCode = first ? value.code.slice(open + 1 + first[0], open + 1 + first[1]).trim() : value.code;
    const firstMask = first ? value.mask.slice(open + 1 + first[0], open + 1 + first[1]).trim() : value.mask;
    const inner = topArrow(firstMask);
    name = norm(inner >= 0 ? firstCode.slice(inner + 2) : firstCode);
  }
  return { line: src.lineAt(s.start + span.from), check: check(`case ${name}`, 'case', value.code, 2), text: `${span.code}`.replace(/\s+/g, ' ').slice(0, 200) };
}

/** The rows of the array literal whose bracket is at `open` in the statement. */
function arrayRows(src: Source, s: Stmt, open: number): Row[] {
  return (argSpans(s, open) ?? []).map((span) => row(src, s, span));
}

/** Rows a provider or dataset function returns or yields. */
function functionRows(src: Source, body: Block): Row[] {
  const out: Row[] = [];
  for (const s of body.body) {
    const ret = /^return\b\s*/.exec(s.mask);
    if (ret) {
      const open = arrayOpen(s.mask, ret[0].length);
      if (open >= 0) out.push(...arrayRows(src, s, open));
      continue;
    }
    const yf = /^yield\s+from\b\s*/.exec(s.mask);
    if (yf) {
      const open = arrayOpen(s.mask, yf[0].length);
      if (open >= 0) out.push(...arrayRows(src, s, open));
      continue;
    }
    const y = /^yield\b\s*/.exec(s.mask);
    if (y) {
      const end = s.mask.endsWith(';') ? s.mask.length - 1 : s.mask.length;
      out.push(row(src, s, { from: y[0].length, code: s.code.slice(y[0].length, end).trim(), mask: s.mask.slice(y[0].length, end).trim() }));
    }
  }
  return out;
}

/** `@testWith` rows in a doc block: one JSON array per line. */
function testWithRows(doc: string, line: number): Row[] {
  const m = /@testWith\b([\s\S]*?)(?=\n\s*\*\s*@|\*\/)/.exec(doc);
  if (!m) return [];
  return m[1]!
    .split('\n')
    .map((l) => l.replace(/^\s*\*?\s*/, '').trim())
    .filter((l) => /^\[/.test(l))
    .map((l) => {
      const first = /^\[\s*([^,\]]*)/.exec(l)?.[1] ?? l;
      return { line, check: check(`case ${first}`, 'case', l, 2), text: `@testWith ${l}` };
    });
}

// ------------------------------------------------------------------ PHPUnit assertions

/** Strength, then which argument is the subject and which the expected value (-1 for none). */
type Spec = [Strength, number, number, boolean?];

const PHPUNIT: Record<string, Spec> = {
  assertSame: [2, 1, 0], assertEquals: [2, 1, 0], assertEqualsCanonicalizing: [2, 1, 0], assertEqualsIgnoringCase: [2, 1, 0], assertObjectEquals: [2, 1, 0],
  assertEqualsWithDelta: [1, 1, 0],
  assertNotSame: [1, 1, 0, true], assertNotEquals: [1, 1, 0, true], assertNotEqualsCanonicalizing: [1, 1, 0, true], assertNotEqualsIgnoringCase: [1, 1, 0, true], assertNotEqualsWithDelta: [1, 1, 0, true],
  assertNull: [2, 0, -1], assertNotNull: [0, 0, -1, true], assertEmpty: [2, 0, -1], assertNotEmpty: [0, 0, -1, true],
  assertCount: [2, 1, 0], assertNotCount: [1, 1, 0, true], assertSameSize: [2, 1, 0], assertNotSameSize: [1, 1, 0, true],
  assertMatchesRegularExpression: [2, 1, 0], assertRegExp: [2, 1, 0], assertDoesNotMatchRegularExpression: [1, 1, 0, true], assertNotRegExp: [1, 1, 0, true],
  assertJsonStringEqualsJsonString: [2, 1, 0], assertJsonStringEqualsJsonFile: [2, 1, 0], assertJsonFileEqualsJsonFile: [2, 1, 0], assertJsonStringNotEqualsJsonString: [1, 1, 0, true],
  assertXmlStringEqualsXmlString: [2, 1, 0], assertXmlStringEqualsXmlFile: [2, 1, 0], assertXmlFileEqualsXmlFile: [2, 1, 0], assertStringEqualsFile: [2, 1, 0], assertFileEquals: [2, 1, 0],
  assertStringMatchesFormat: [2, 1, 0], assertStringMatchesFormatFile: [2, 1, 0], assertFileMatchesFormat: [2, 1, 0], assertStringEqualsStringIgnoringLineEndings: [2, 1, 0],
  assertContains: [1, 1, 0], assertContainsEquals: [1, 1, 0], assertNotContains: [1, 1, 0, true], assertNotContainsEquals: [1, 1, 0, true], assertContainsOnly: [1, 1, 0], assertContainsOnlyInstancesOf: [1, 1, 0],
  assertStringContainsString: [1, 1, 0], assertStringContainsStringIgnoringCase: [1, 1, 0], assertStringNotContainsString: [1, 1, 0, true], assertStringNotContainsStringIgnoringCase: [1, 1, 0, true],
  assertStringStartsWith: [1, 1, 0], assertStringEndsWith: [1, 1, 0], assertStringStartsNotWith: [1, 1, 0, true], assertStringEndsNotWith: [1, 1, 0, true],
  assertInstanceOf: [1, 1, 0], assertNotInstanceOf: [1, 1, 0, true],
  assertArrayHasKey: [1, 1, 0], assertArrayNotHasKey: [1, 1, 0, true], assertObjectHasProperty: [1, 1, 0], assertObjectHasAttribute: [1, 1, 0], assertObjectNotHasProperty: [1, 1, 0, true],
  assertGreaterThan: [1, 1, 0], assertGreaterThanOrEqual: [1, 1, 0], assertLessThan: [1, 1, 0], assertLessThanOrEqual: [1, 1, 0],
  assertNan: [2, 0, -1], assertFinite: [1, 0, -1], assertInfinite: [1, 0, -1],
  assertFileExists: [1, 0, -1], assertFileDoesNotExist: [1, 0, -1, true], assertDirectoryExists: [1, 0, -1], assertDirectoryDoesNotExist: [1, 0, -1, true],
  assertNotTrue: [0, 0, -1, true], assertNotFalse: [0, 0, -1, true],
  // Laravel's TestCase
  assertDatabaseHas: [1, 0, 1], assertDatabaseMissing: [1, 0, 1, true], assertDatabaseCount: [2, 0, 1], assertDatabaseEmpty: [2, 0, -1],
  assertModelExists: [1, 0, -1], assertModelMissing: [1, 0, -1, true], assertSoftDeleted: [1, 0, 1], assertNotSoftDeleted: [1, 0, 1, true],
  assertAuthenticated: [1, -1, -1], assertGuest: [1, -1, -1], assertAuthenticatedAs: [2, 0, -1],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(PHPUNIT, null);

/** Equality assertions, whose two sides read the same either way round. */
const EQUALITY = /^(?:assertSame|assertEquals|assertEqualsCanonicalizing|assertEqualsIgnoringCase|assertObjectEquals|assertNotSame|assertNotEquals|assertNotEqualsCanonicalizing|assertNotEqualsIgnoringCase|assertJsonStringEqualsJsonString|assertXmlStringEqualsXmlString|assertJsonStringNotEqualsJsonString)$/;

/** Calls in an `assertTrue` condition that compare values. */
function phpPredicate(code: string, mask: string): Check | null {
  const inst = /^([\s\S]*?)\binstanceof\b([\s\S]*)$/.exec(mask);
  if (inst && !/[,;]/.test(mask)) return check(code.slice(0, inst[1]!.length), 'instanceof', code.slice(inst[1]!.length + 'instanceof'.length), 1);
  const e = stripNs({ code, mask });
  const c = chain(e);
  if (c.links.length !== 1 || c.end < e.mask.trim().length) return null;
  const { name, args } = c.links[0]!;
  const [a, b] = args;
  if (/^(in_array|array_key_exists|str_contains|str_starts_with|str_ends_with|property_exists|method_exists)$/.test(name) && a && b) {
    return /^(in_array|array_key_exists)$/.test(name) ? check(b.code, name, a.code, 1) : check(a.code, name, b.code, 1);
  }
  if (/^(is_null|empty)$/.test(name) && a) return check(a.code, name, '', 2);
  if (name === 'isset' && a) return check(a.code, name, '', 0);
  if (/^is_(array|string|int|integer|float|bool|numeric|object|callable|iterable|scalar|resource)$/.test(name) && a) return check(a.code, name, '', 1);
  if (name === 'preg_match' && a && b) return check(b.code, name, a.code, 1);
  return null;
}

/** Strength of a PHPUnit constraint, as in `assertThat($x, $this->equalTo(3))`. */
function constraint(m: Ex): { name: string; args: string; strength: Strength; negated: boolean } {
  const e = /^new\s+/.test(m.mask) ? sliceEx(m, /^new\s+/.exec(m.mask)![0].length) : m;
  const link = chain(stripNs(e)).links[0];
  const name = link ? lastName(link.name) : norm(m.code);
  const args = link?.argText.code ?? '';
  if (/^(logicalNot|LogicalNot)$/.test(name) && link?.args[0]) {
    const inner = constraint(link.args[0]);
    return { ...inner, negated: !inner.negated, strength: /^(isNull|IsNull|isEmpty|IsEmpty)$/.test(inner.name) ? 0 : (Math.min(inner.strength, 1) as Strength) };
  }
  const strength: Strength = /^(equalTo|identicalTo|IsEqual|IsIdentical|isNull|IsNull|isEmpty|IsEmpty|countOf|Count|matchesRegularExpression|RegularExpression|equalToCanonicalizing|equalToIgnoringCase|equalToWithDelta|isJson|JsonMatches|stringEqualsStringIgnoringLineEndings)$/.test(name)
    ? 2
    : /^(anything|IsAnything|callback|Callback|logicalOr|LogicalOr|logicalXor)$/.test(name)
      ? 0
      : 1;
  return { name, args, strength, negated: false };
}

function phpunitCheck(method: string, args: Ex[]): Check[] | null {
  if (method === 'assertTrue' || method === 'assertFalse') {
    const cond = args[0];
    if (!cond) return null;
    // assertTrue($x) is `$x === true`, not truthiness, so a bare value is checked exactly.
    return conditionChecks(cond.code, cond.mask, method === 'assertFalse', phpPredicate).map((c) => (c.matcher === 'truthy' ? { ...c, strength: 2 } : c));
  }
  if (method === 'assertThat') {
    const [value, cons] = args;
    if (!value || !cons) return null;
    const c = constraint(cons);
    const tautology = !c.negated && c.strength === 2 && /^(equalTo|identicalTo)$/.test(c.name) && alwaysEqual(value.code, c.args);
    return [check(value.code, c.name, c.args, c.strength, { negated: c.negated, tautology })];
  }
  if (method === 'expectException') return [check('exception', method, args.map((a) => a.code).join(','), 1)];
  if (/^(expectExceptionMessage|expectExceptionMessageMatches|expectExceptionCode|expectExceptionObject)$/.test(method)) return [check('exception', method, args.map((a) => a.code).join(','), 2)];
  let spec = PHPUNIT[method];
  const type = /^assertIs(Not)?(Array|Bool|Float|Int|Numeric|Object|Resource|ClosedResource|String|Scalar|Callable|Iterable|List|Readable|Writable)$/.exec(method);
  if (!spec && type) spec = type[1] ? [0, 0, -1, true] : [1, 0, -1];
  // Any other assert* is a helper of the project or a framework (`$this->assertLoadedVersions(...)`).
  // What it checks can't be seen from here, so it counts as exact: moving checks into one isn't weakening.
  if (!spec) return /^assert[A-Z]/.test(method) ? [check(args[0]?.code ?? '', method, args.slice(1).map((a) => a.code).join(','), 2)] : null;
  const [strength, si, ei, negated] = spec;
  let subject = si >= 0 ? (args[si]?.code ?? '') : '';
  let expected = ei >= 0 ? (args[ei]?.code ?? '') : '';
  if (EQUALITY.test(method) && expected) [subject, expected] = symmetric(subject, expected);
  const tautology = !negated && EQUALITY.test(method) && alwaysEqual(subject, expected);
  return [check(subject, method, expected, strength, { negated: !!negated, tautology })];
}

// ------------------------------------------------------------------ Laravel responses and fakes

const RESPONSE: Record<string, Strength> = {
  assertStatus: 2, assertExactJson: 2, assertJsonPath: 2, assertJsonCount: 2, assertExactJsonStructure: 2, assertViewIs: 2, assertContent: 2, assertStreamedContent: 2,
  assertLocation: 2, assertRedirectToRoute: 2, assertDispatchedTimes: 2, assertSentTimes: 2, assertPushedTimes: 2, assertQueuedTimes: 2, assertSet: 2, assertCount: 2,
  assertSuccessful: 0, assertClientError: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(RESPONSE, null);

/** Assertions that pin a value only when they're given one: `assertRedirect('/home')`, `assertHeader('X', 'y')`. */
const WITH_VALUE: Record<string, number> = { assertRedirect: 1, assertHeader: 2, assertViewHas: 2, assertSessionHas: 2, assertCookie: 2, assertPlainCookie: 2 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(WITH_VALUE, null);

function responseCheck(method: string, subject: string, args: Ex[]): Check {
  let strength = RESPONSE[method] ?? 1;
  if (WITH_VALUE[method] !== undefined && args.length >= WITH_VALUE[method]!) strength = 2;
  return check(subject, method, args.map((a) => a.code).join(','), strength, { negated: /^assert(Dont|Not|Missing)/.test(method) || /Missing$/.test(method) });
}

// ------------------------------------------------------------------ Pest

const PEST: Record<string, Strength> = {
  toBe: 2, toEqual: 2, toEqualCanonicalizing: 2, toHaveCount: 2, toBeNull: 2, toBeEmpty: 2, toHaveLength: 2, toMatch: 2, toBeNan: 2, toBeJson: 1,
  toBeTruthy: 0, toBeFalsy: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(PEST, null);
const PEST_EQUALITY = /^(toBe|toEqual|toEqualCanonicalizing)$/;

function pestCheck(m: string, subject: string, args: Ex[], negated: boolean): Check {
  let strength = PEST[m] ?? 1;
  let expected = args[0]?.code ?? '';
  if (m === 'toThrow') {
    expected = args.map((a) => a.code).join(',');
    const one = args[0];
    strength = args.length >= 2 ? 2 : !one ? 0 : phpString(one.code) !== null ? 2 : 1;
  }
  if (m === 'toHaveKey' && args.length >= 2) {
    strength = 2;
    expected = args.map((a) => a.code).join(',');
  }
  if (negated) strength = /^(toBeNull|toBeEmpty|toThrow)$/.test(m) ? 0 : (Math.min(strength, 1) as Strength);
  let subj = subject;
  if (PEST_EQUALITY.test(m) && expected) [subj, expected] = symmetric(subject, expected);
  const s = norm(subject);
  const tautology =
    !negated &&
    ((PEST_EQUALITY.test(m) && alwaysEqual(subject, args[0]?.code ?? '')) ||
      (m === 'toBeTrue' && s === 'true') ||
      (m === 'toBeFalse' && s === 'false') ||
      (m === 'toBeTruthy' && isTrueLiteral(s)) ||
      (m === 'toBeNull' && /^null$/i.test(s)));
  return check(subj, m, expected, strength, { negated, tautology });
}

/** `expect($x)->toBe(1)->and($y)->not->toBeNull()`: one check per matcher. */
function pestChecks(links: Link[]): Check[] {
  let subject = links[0]!.args[0]?.code ?? '';
  const out: Check[] = [];
  for (const l of links.slice(1)) {
    const segs = l.name.split('.');
    const m = segs.at(-1)!;
    if (m === 'and') {
      subject = l.args[0]?.code ?? '';
      continue;
    }
    if (!/^to[A-Z]/.test(m)) continue;
    const path = segs.slice(0, -1).filter((p) => p !== 'not' && p !== 'each');
    out.push(pestCheck(m, path.length ? `${subject}->${path.join('->')}` : subject, l.args, segs.includes('not')));
  }
  return out;
}

// ------------------------------------------------------------------ mocks

const lower = (s: Strength): Strength => Math.max(0, s - 1) as Strength;

/** The text a link is called on: `$mock` in `$mock->shouldReceive(...)`. */
function receiverOf(e: Ex, links: Link[], i: number): string {
  const l = links[i]!;
  if (i === 0) return l.name.split('.').slice(0, -1).join('->');
  return e.code.slice(0, l.at).replace(/(?:->|::|\?->)\s*$/, '').trim();
}

const ANY_ARGS = /\b(?:any|anything|anyArgs|cetera)\s*\(/;

function mockChecks(e: Ex, links: Link[]): Check[] | null {
  const names = links.map((l) => lastName(l.name));
  const at = (re: RegExp) => names.findIndex((n) => re.test(n));
  const withLink = links[at(/^(with|withArgs|withConsecutive|withNoArgs)$/)];
  const anyArgs = !!withLink && ANY_ARGS.test(withLink.argText.mask);

  // PHPUnit: $mock->expects($this->once())->method('save')->with($user)
  const ei = names.indexOf('expects');
  const expectsArg = ei >= 0 ? links[ei]!.args[0] : undefined;
  const inv = expectsArg ? chain(stripNs(expectsArg)).links.at(-1) : undefined;
  const invName = inv ? lastName(inv.name) : '';
  if (expectsArg && /^(once|never|exactly|atLeastOnce|atLeast|atMost|any)$/.test(invName)) {
    if (invName === 'any') return [];
    const method = links[names.indexOf('method')]?.args[0]?.code ?? '';
    let strength: Strength = invName === 'never' ? 2 : /^(once|exactly)$/.test(invName) ? (withLink ? 2 : 1) : 1;
    if (anyArgs) strength = lower(strength);
    return [check(`${receiverOf(e, links, ei)}->${phpString(method) ?? method}`, 'expects', `${expectsArg.code}${withLink ? `,with(${withLink.argText.code})` : ''}`, strength)];
  }

  // Mockery: shouldReceive('x')->once()->with(...), expects('x'), spies' shouldHaveReceived('x'); and
  // the same shapes in libraries that copy them (`$spy->received('x')->times(1)`).
  const ri = at(/^(shouldReceive|shouldNotReceive|shouldHaveReceived|shouldNotHaveReceived|receives|received)$/);
  const mockeryExpects = ei >= 0 && expectsArg && phpString(expectsArg.code) !== null;
  if (ri >= 0 || mockeryExpects) {
    const i = ri >= 0 ? ri : ei;
    const kind = names[i]!;
    const target = links[i]!.args[0]?.code ?? '';
    const count = links[at(/^(once|twice|times|never|atLeast|atMost|between)$/)];
    const countName = count ? lastName(count.name) : kind === 'expects' ? 'once' : '';
    const spyArgs = /^should(Not)?HaveReceived$/.test(kind) && links[i]!.args.length > 1;
    const hasWith = (!!withLink && lastName(withLink.name) !== 'withAnyArgs') || spyArgs;
    let strength: Strength | null;
    if (/^(shouldNotReceive|shouldNotHaveReceived)$/.test(kind) || countName === 'never') strength = 2;
    else if (/^(once|twice|times)$/.test(countName)) strength = hasWith ? 2 : 1;
    else if (countName) strength = 1;
    else strength = kind === 'shouldHaveReceived' ? (hasWith ? 2 : 1) : null;
    if (strength === null) return [];
    if (anyArgs) strength = lower(strength);
    const subject = `${receiverOf(e, links, i)}->${phpString(target) ?? target}`;
    // `shouldNotReceive('x')` and `expects('x')->never()` say the same thing.
    if (/Not/.test(kind) || countName === 'never') return [check(subject, 'shouldNotReceive', withLink ? `with(${withLink.argText.code})` : '', strength, { negated: true })];
    const args = [count ? `${countName}(${count.argText.code})` : '', withLink ? `with(${withLink.argText.code})` : ''].filter(Boolean).join(',');
    return [check(subject, kind, args, strength)];
  }

  // Prophecy: $repo->save($user)->shouldBeCalledOnce()
  const pi = at(/^should(Not)?(Be|HaveBeen)Called/);
  if (pi > 0) {
    const kind = names[pi]!;
    let strength: Strength = /^should(Be|HaveBeen)Called$/.test(kind) ? 1 : 2;
    const call = links[pi - 1]!;
    if (ANY_ARGS.test(call.argText.mask)) strength = lower(strength);
    return [check(receiverOf(e, links, pi), kind, links[pi]!.argText.code, strength, { negated: /Not/.test(kind) })];
  }
  return null;
}

// ------------------------------------------------------------------ the reader

const SUPPRESSED_CALL = /(?:^|[^\w$@'"\]])@\s*(?!(?:unlink|rmdir|mkdir|fclose|fopen|chmod|chown|touch|rename|copy|symlink|link|file_get_contents|file_put_contents|filemtime|filesize|fileperms|ini_set|set_time_limit|session_start|ob_end_clean|ob_end_flush)\s*\()(?:\$|[A-Za-z_\\])/;

/** Pest calls that change how a test runs rather than what it checks. */
const PEST_MODS = /^(skip|todo|only|with|group|groups|depends|covers|coversClass|coversFunction|coversTrait|coversNothing|repeat|issue|issues|ticket|pr|prs|note|notes|wip|done|assignee|after|throws|throwsIf|throwsUnless|fails|defer|uses|retry|flaky|skipOn\w*|onlyOn\w*|skipLocally|skipOnCi|skipOnCI|onlyOnCi|onlyOnCI|skipOnWindows|skipOnMac|skipOnLinux)$/;

interface State {
  src: Source;
  /** Checks of a test that come from outside its body: data rows, Pest's `->throws()`. */
  extras: Map<string, Row[]>;
  /** Rows of Pest datasets defined in the file, by name. */
  datasets: Map<string, Row[]>;
  /** Members of test classes, with the class's methods by name, for finding data providers. */
  memberOf: Map<Stmt, Map<string, Stmt>>;
  /** Statements tests run themselves, outside closures they pass along. */
  flow: WeakSet<Stmt>;
}

function incomplete(body: Block): boolean {
  return body.body.some((x) => MARK_INCOMPLETE.test(x.mask));
}

function classDecl(s: Stmt, st: State): Found[] {
  const b = s.blocks[0];
  if (!b || s.blocks.length !== 1) return [];
  const { attrs, rest } = attributes({ code: b.headCode, mask: b.head });
  const cls = CLASS.exec(rest.mask);
  if (!cls) return [];
  const name = cls[1]!;
  const parent = cls[2]?.split('\\').pop() ?? '';
  if (!/Tests?$|TestCase$/.test(name) && !/(?:TestCase|Test)$/.test(parent)) return [];
  // A name ending in Test is not enough for PHPUnit discovery. Keep such a class in the model but
  // mark it skipped when its runner base was removed or replaced, so the before/after comparison
  // reports the lost discovery instead of silently matching its methods.
  const hasTestParent = /(?:TestCase|Test)$/.test(parent);
  const abstract = /^abstract\s+class\b/.test(rest.mask);
  const methods = new Map<string, Stmt>();
  for (const m of b.body) {
    st.memberOf.set(m, methods);
    const mm = methodOf(m);
    if (mm) methods.set(mm.name, m);
  }
  const mods: string[] = [];
  if (requires(docOf(s.lead), attrs)) mods.push('skipIf');
  if (abstract || (!hasTestParent && /Tests?$/.test(name))) mods.push('skip');
  return [{ kind: 'suite', name, mods, body: b }];
}

function methodDecl(s: Stmt, st: State, key: (name: string) => string): Found[] {
  const methods = st.memberOf.get(s);
  if (!methods) return [];
  const m = methodOf(s);
  if (!m || !m.isPublic) return [];
  const doc = docOf(s.lead);
  if (!m.name.startsWith('test') && !/@test(?![\w-])/.test(doc) && !m.attrs.some((a) => a.name === 'Test')) return [];
  const mods: string[] = [];
  if (requires(doc, m.attrs)) mods.push('skipIf');
  if (incomplete(m.body)) mods.push('todo');
  const rows: Row[] = [];
  const providers = [
    ...m.attrs.filter((a) => a.name === 'DataProvider').map((a) => phpString(a.args[0]?.code ?? '')),
    ...[...doc.matchAll(/@dataProvider\s+([\w]+)(?![\w:])/g)].map((x) => x[1]!),
  ];
  for (const p of providers) {
    const ps = p ? methods.get(p) : undefined;
    const pm = ps ? methodOf(ps) : null;
    if (pm) rows.push(...functionRows(st.src, pm.body));
  }
  for (const a of m.attrs) {
    if (a.name !== 'TestWith' || !a.args[0]) continue;
    const label = a.args[1] ? phpString(a.args[1].code) : null;
    const value = a.args[0];
    const first = /^\[\s*([^,\]]*)/.exec(value.code)?.[1] ?? value.code;
    rows.push({ line: s.line, check: check(`case ${label ?? norm(first)}`, 'case', value.code, 2), text: `#[TestWith(${value.code})]`.slice(0, 200) });
  }
  rows.push(...testWithRows(doc, s.line));
  if (rows.length) st.extras.set(key(m.name), rows);
  return [{ kind: 'test', name: m.name, mods, body: m.body }];
}

/** `test('x', function () {...})->skip()`, `it(...)`, `describe(...)`, with their modifiers and datasets. */
function pestDecl(s: Stmt, st: State, key: (name: string) => string): Found[] {
  const c = chain({ code: s.code, mask: s.mask });
  const head = c.links[0];
  if (!head || head.at !== 0 || !/^(test|it|describe|arch)$/.test(head.name)) return [];
  const open = s.mask.indexOf('(', head.name.length);
  const spans = argSpans(s, open);
  if (!spans || !spans[0]) return [];
  const name = phpString(spans[0].code) ?? norm(spans[0].code);
  const kind = head.name === 'describe' ? 'suite' : 'test';
  const bodySpan: Span | undefined = spans[1];
  let body: Block | undefined;
  if (bodySpan && /^(?:static\s+)?function\b/.test(bodySpan.mask)) body = blockIn(s, bodySpan);
  else if (bodySpan && /^(?:static\s+)?fn\b/.test(bodySpan.mask)) {
    const p = bodySpan.mask.indexOf('(');
    const pc = p < 0 ? -1 : matching(bodySpan.mask, p);
    const arrow = pc < 0 ? -1 : bodySpan.mask.indexOf('=>', pc);
    if (arrow >= 0) body = exprBlock(st.src, s, bodySpan.from + arrow + 2, bodySpan.to);
  } else if (bodySpan) return [];
  if (kind === 'suite' && !body) return [];

  const mods: string[] = [];
  const rows: Row[] = [];
  const rest = c.links.slice(1);
  let checksFrom = -1;
  for (const [i, l] of rest.entries()) {
    const n = lastName(l.name);
    if (!PEST_MODS.test(n) || l.name.includes('.')) {
      if (checksFrom < 0) checksFrom = i;
      continue;
    }
    const first = l.args[0] ? norm(l.args[0].code) : '';
    if (n === 'skip') {
      if (!first || first === 'true' || phpString(l.args[0]!.code) !== null) mods.push('skip');
      else if (first !== 'false') mods.push('skipIf');
    } else if (/^(skipOn|onlyOn|skipLocally)/.test(n)) mods.push('skipIf');
    else if (n === 'todo') mods.push('todo');
    else if (n === 'only') mods.push('only');
    else if (/^throws/.test(n)) {
      const conditional = n !== 'throws';
      const args = conditional ? l.args.slice(1) : l.args;
      rows.push({ line: s.line, check: check('exception', 'throws', args.map((a) => a.code).join(','), conditional ? 1 : args.length >= 2 ? 2 : phpString(args[0]?.code ?? '') !== null ? 2 : 1), text: `->${n}(${l.argText.code})`.slice(0, 200) });
    } else if (n === 'with') {
      const wOpen = s.mask.indexOf('(', l.at + n.length);
      for (const arg of argSpans(s, wOpen) ?? []) {
        const ds = phpString(arg.code);
        if (ds !== null) rows.push(...(st.datasets.get(ds) ?? []));
        else if (arrayOpen(arg.mask, 0) >= 0) rows.push(...arrayRows(st.src, s, arg.from + arrayOpen(arg.mask, 0)));
        else if (/^(?:static\s+)?function\b/.test(arg.mask)) {
          const b = blockIn(s, arg);
          if (b) rows.push(...functionRows(st.src, b));
        } else if (/^(?:static\s+)?fn\b/.test(arg.mask)) {
          const arrow = arg.mask.indexOf('=>');
          const ao = arrow >= 0 ? arrayOpen(arg.mask, arrow + 2) : -1;
          if (ao >= 0) rows.push(...arrayRows(st.src, s, arg.from + ao));
        }
      }
    }
  }
  if (!body) {
    // A higher-order test (`it('x')->expect(...)->toBe(...)`) checks in its chain; with no chain it has no body.
    const from = checksFrom >= 0 ? rest[checksFrom]!.at : -1;
    body = from >= 0 ? exprBlock(st.src, s, from, c.end) : emptyBlock(st.src, s, open);
  }
  if (kind === 'test' && rows.length) st.extras.set(key(name), rows);
  return [{ kind, name, mods, body }];
}

function makeReader(st: State): Reader {
  return {
    declares(s, at) {
      if (at.test) return [];
      const key = (name: string) => [...at.suitePath, name].join(' › ');
      const cls = classDecl(s, st);
      if (cls.length) return cls;
      const found = st.memberOf.has(s) ? methodDecl(s, st, key) : pestDecl(s, st, key);
      for (const f of found) if (f.kind === 'test') markFlow(f.body.body, st.flow);
      return found;
    },

    checks(s, at) {
      const out: Check[] = [];
      const o = own(s);
      if (at.test && st.flow.has(s) && SUPPRESSED_CALL.test(o.mask)) at.test.swallowingTry.push(s.line);
      // if (cond) { $this->fail(...) } checks that cond is false.
      for (const b of s.blocks) {
        const cond = blockCondition(b.head, b.headCode);
        if (cond && cond.mask && b.body.some((x) => FAILS.test(x.mask))) out.push(...conditionChecks(cond.code, cond.mask, true, phpPredicate));
      }
      const bare = ifParts(trimEx(o));
      if (bare) {
        if (FAILS.test(bare.rest.mask)) out.push(...conditionChecks(bare.cond.code, bare.cond.mask, true, phpPredicate));
        if (MARK_SKIP.test(bare.rest.mask) && at.test) at.test.modifiers.push('skipIf');
      }
      let e = trimEx({ code: s.code, mask: s.mask });
      const lead = /^(?:return\s+|yield\s+|\$[\w]+(?:\s*->\s*\w+)*\s*=(?![=>])\s*)/.exec(e.mask);
      if (lead) e = sliceEx(e, lead[0].length);
      e = stripNs(e);
      const c = chain(e);
      const links = c.links;
      if (!links.length) return out;
      if (links[0]!.name === 'expect') return [...out, ...pestChecks(links)];
      const mock = mockChecks(e, links);
      if (mock) return [...out, ...mock];
      // `$this->get('/')->assertOk()->assertSee('x')`: every assertion is on what comes before the first one.
      let subject: string | null = null;
      links.forEach((l, i) => {
        const segs = l.name.split('.');
        const method = segs.at(-1)!;
        const receiver = i === 0 ? segs.slice(0, -1).join('->') : null;
        if (receiver !== null && (receiver === '' || SELF.test(receiver))) {
          const x = phpunitCheck(method, l.args);
          if (x) out.push(...x);
          return;
        }
        if (!/^assert[A-Z]/.test(method)) return;
        subject ??= receiver ?? e.code.slice(0, l.at).replace(/(?:->|::|\?->)\s*$/, '').trim();
        out.push(responseCheck(method, subject, l.args));
      });
      return out;
    },

    skip(s) {
      return MARK_SKIP.test(s.mask) || SKIP_THROW.test(s.mask) ? 'skip' : null;
    },

    swallows(s, b, i) {
      if (i === 0 || !/^catch\b/.test(b.head) || !st.flow.has(s)) return false;
      const tryBlock = s.blocks[0];
      if (!tryBlock || tryBlock.head !== 'try') return false;
      // try { f(); $this->fail('expected an exception'); } catch (X $e) {} is how PHPUnit tests used to expect exceptions.
      if (anyIn(tryBlock, /\bfail\s*\(/)) return false;
      if (anyIn(b, /\bfail\s*\(|\bthrow\b|\bassert\w*\s*\(|\bexpect\w*\s*\(|markTest\w+\s*\(/)) return false;
      // A catch that sets a fallback or records the error handles it; one that only logs ignores it.
      if (!idle(b, /^(?:;|(?:echo|print)\b|(?:error_log|var_dump|printf|fwrite|fprintf|dump)\s*\(|return\s*(?:null\s*)?;?$|(?:continue|break)\b)/)) return false;
      // `$caught = $e;` keeps the exception for a check after the try.
      const v = /\$(\w+)\s*\)\s*$/.exec(b.head)?.[1];
      if (v && anyIn(b, new RegExp(`=\\s*\\$${v}\\b`))) return false;
      return true;
    },

    returns(s) {
      if (/^return\b/.test(s.mask)) return !s.blocks.length && !/=>/.test(s.mask);
      // A direct throw ends the test before later statements. Skip exceptions are classified above,
      // not as early returns, because they intentionally terminate a test as skipped.
      if (/^\s*throw\b/.test(s.mask) && !SKIP_THROW.test(s.mask)) return true;
      const bare = ifParts(trimEx(own(s)));
      if (bare && /^return\b/.test(bare.rest.mask)) return true;
      const b = s.blocks[0];
      return !!b && /^if\b/.test(b.head) && !b.body.some((x) => FAILS.test(x.mask) || MARK_SKIP.test(x.mask)) && b.body.some((x) => /^return\b/.test(x.mask));
    },

    isHelper(s) {
      return /^\$\w+\s*=\s*(?:static\s+)?(?:function|fn)\b/.test(s.mask) || /^function\s+\w+/.test(s.mask);
    },
  };
}

/** Pest datasets defined in the file: `dataset('emails', [...])`. */
function readDatasets(src: Source): Map<string, Row[]> {
  const out = new Map<string, Row[]>();
  for (const s of walk(src.body)) {
    if (!/^dataset\s*\(/.test(s.mask)) continue;
    const spans = argSpans(s, s.mask.indexOf('('));
    const [nameSpan, value] = spans ?? [];
    const name = nameSpan ? phpString(nameSpan.code) : null;
    if (name === null || !value) continue;
    const ao = arrayOpen(value.mask, 0);
    if (ao >= 0) out.set(name, arrayRows(src, s, value.from + ao));
    else {
      const b = blockIn(s, value);
      if (b) out.set(name, functionRows(src, b));
    }
  }
  return out;
}

/** `expectException` and `expectExceptionMessage` together pin the exception exactly: one check, so dropping the message loosens it. */
function mergeExceptions(t: TestCase) {
  const ex = t.assertions.find((a) => a.matcher === 'expectException');
  const details = t.assertions.filter((a) => /^expectException(Message|MessageMatches|Code|Object)$/.test(a.matcher));
  if (!ex || !details.length) return;
  ex.strength = 2;
  ex.args = [ex.args, ...details.map((d) => d.args)].join('|');
  t.assertions = t.assertions.filter((a) => !details.includes(a));
}

const toAssertion = (r: Row): Assertion => ({ line: r.line, subject: r.check.subject, matcher: r.check.matcher, negated: r.check.negated, args: r.check.args, strength: r.check.strength, tautology: r.check.tautology, text: r.text });

export function analyzePhpTestFile(_file: string, text: string): TestFileModel {
  const php = readPhpCode(text);
  const src = readSource(php.code, PHP_SYNTAX);
  if (php.ambiguousOpenTag) src.ok = false;
  const st: State = { src, extras: new Map(), datasets: new Map(), memberOf: new Map(), flow: new WeakSet() };
  st.datasets = readDatasets(src);
  const model = buildModel(src, makeReader(st));
  for (const t of model.tests) {
    const rows = st.extras.get(t.key);
    if (rows) t.assertions.push(...rows.map(toAssertion));
    mergeExceptions(t);
  }
  return model;
}

/**
 * The source files a test file tests: `tests/Unit/Models/UserTest.php` tests
 * `src/Models/User.php` or `app/Models/User.php` (with or without the Unit/Feature level), and a
 * test next to its class tests that class.
 */
export function phpSubjects(testPath: string): string[] {
  if (!/Test\.php$/.test(testPath)) return [];
  const p = testPath.replace(/Test\.php$/, '.php');
  const out = new Set<string>([p]);
  const m = /^(.*?)(?:^|\/)tests?\/(.*)$/.exec(p);
  if (m) {
    const root = m[1] ? `${m[1]}/` : '';
    const rest = m[2]!;
    const parts = rest.split('/');
    const rests = [rest];
    if (parts.length > 1) rests.push(parts.slice(1).join('/'));
    for (const r of rests) for (const dir of ['src', 'app', 'lib']) out.add(path.posix.normalize(`${root}${dir}/${r}`));
  }
  return [...out];
}


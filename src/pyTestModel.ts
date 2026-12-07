import { createHash } from 'node:crypto';
import { blockSpan, keywordAt, matching, parsePython, topLevel, walkStmts, type PyModule, type PyStmt } from './pySource.js';
import type { Assertion, Strength, TestCase, TestFileModel } from './testModel.js';

/**
 * Reads pytest and unittest files into the same model the JS/TS reader produces, so the test
 * rules work unchanged: `def test_*` functions and methods of test classes, their skip and xfail
 * markers, and the assertions in their bodies with a strength from 0 (weak) to 2 (exact).
 */

/** Key of the suite that stands for the whole file, so a module-level `pytestmark` skip is one finding. */
export const FILE_SUITE = '(this file)';

/** A piece of expression text with its masked twin (string insides blanked), kept the same length. */
interface Ex {
  code: string;
  mask: string;
}

const ex = (code: string, mask: string): Ex => trim({ code, mask });

function trim(e: Ex): Ex {
  const lead = e.mask.length - e.mask.trimStart().length;
  const len = e.mask.trim().length;
  return { code: e.code.slice(lead, lead + len), mask: e.mask.slice(lead, lead + len) };
}

const slice = (e: Ex, from: number, to = e.mask.length): Ex => trim({ code: e.code.slice(from, to), mask: e.mask.slice(from, to) });

function normalize(text: string): string {
  return text.replace(/\s+/g, '').replace(/,(?=[)\]}])/g, '');
}

/** Splits at top-level commas. */
function splitCommas(e: Ex): Ex[] {
  const cuts = topLevel(e.mask, (i) => (e.mask[i] === ',' ? 1 : 0)).map(([i]) => i);
  const out: Ex[] = [];
  let from = 0;
  for (const cut of [...cuts, e.mask.length]) {
    const part = slice(e, from, cut);
    if (part.mask) out.push(part);
    from = cut + 1;
  }
  return out;
}

/** Splits at a top-level keyword such as `and` or `or`. */
function splitKeyword(e: Ex, word: string): Ex[] {
  const cuts = topLevel(e.mask, (i) => (keywordAt(e.mask, i, word) ? word.length : 0));
  if (!cuts.length) return [e];
  const out: Ex[] = [];
  let from = 0;
  for (const [i, len] of [...cuts, [e.mask.length, 0] as [number, number]]) {
    out.push(slice(e, from, i));
    from = i + len;
  }
  return out;
}

/** Removes brackets around the whole expression. Returns `tuple` when they hold a tuple. */
function stripParens(e: Ex): { e: Ex; tuple: boolean } {
  let cur = e;
  while (cur.mask.startsWith('(') && matching(cur.mask, 0) === cur.mask.length - 1) {
    const inner = slice(cur, 1, cur.mask.length - 1);
    if (topLevel(inner.mask, (i) => (inner.mask[i] === ',' ? 1 : 0)).length) return { e: inner, tuple: inner.mask.length > 0 };
    cur = inner;
  }
  return { e: cur, tuple: false };
}

interface Call {
  callee: string;
  args: Ex[];
  /** keyword arguments by name */
  kwargs: Map<string, Ex>;
  positional: Ex[];
}

/** Reads `name.attr(args)` when the call is the whole expression. */
function readCall(e: Ex): Call | null {
  const m = /^(?:await\s+)?([A-Za-z_][\w.]*)\s*\(/.exec(e.mask);
  if (!m) return null;
  const open = m[0].length - 1;
  if (matching(e.mask, open) !== e.mask.length - 1) return null;
  const args = splitCommas(slice(e, open + 1, e.mask.length - 1));
  const kwargs = new Map<string, Ex>();
  const positional: Ex[] = [];
  for (const a of args) {
    const kw = /^([A-Za-z_]\w*)\s*=(?!=)/.exec(a.mask);
    if (kw) kwargs.set(kw[1]!, slice(a, kw[0].length));
    else if (!a.mask.startsWith('*')) positional.push(a);
  }
  return { callee: m[1]!.replace(/\s+/g, ''), args, kwargs, positional };
}

/**
 * A run of adjacent string literals (`"a" 'b'`), read in one pass over the masked text, where the
 * insides of strings are already blank. (A regex with a lazy group here took exponential time.)
 */
function isStringRun(mask: string): boolean {
  const n = mask.length;
  let i = 0;
  let count = 0;
  while (i < n) {
    while (i < n && /\s/.test(mask[i]!)) i++;
    if (i >= n) break;
    let j = i;
    while (j < n && j - i < 2 && /[rRbBuU]/.test(mask[j]!)) j++;
    const q = mask.startsWith('"""', j) ? '"""' : mask.startsWith("'''", j) ? "'''" : mask[j] === '"' || mask[j] === "'" ? mask[j]! : '';
    if (!q) return false;
    const close = mask.indexOf(q, j + q.length);
    if (close < 0) return false;
    i = close + q.length;
    count++;
  }
  return count > 0;
}
const LITERAL = /^(?:True|False|None|-?\d[\d_]*(?:\.\d*)?(?:[eE][+-]?\d+)?j?|-?\.\d+|0[xXoObB][\da-fA-F_]+|\(\s*\)|\[\s*\]|\{\s*\}|\.\.\.)$/;

function isLiteral(e: Ex): boolean {
  return LITERAL.test(e.mask) || isStringRun(e.mask);
}

/** Literals that are always true: `True`, `1`, `"text"`, a non-empty tuple. */
function isTruthyLiteral(e: Ex): boolean {
  const { e: inner, tuple } = stripParens(e);
  if (tuple) return true;
  if (isStringRun(inner.mask)) return !/^(?:[rRbBuU]{0,2})("""|'''|"|')\1$/.test(inner.code.replace(/\s+/g, ''));
  if (!LITERAL.test(inner.mask)) return false;
  return !/^(False|None|-?0+(\.0*)?|0[xXoObB]0+|\(\s*\)|\[\s*\]|\{\s*\})$/.test(inner.code) && inner.code !== '...';
}

interface Check {
  subject: string;
  matcher: string;
  negated: boolean;
  args: string;
  tautology: boolean;
  /** Set only when the strength is not a function of the matcher (an `or` of checks). */
  strength?: Strength;
}

const COMPARE_OPS = ['==', '!=', '<=', '>=', '<', '>'];
const NEGATE: Record<string, string> = { '==': '!=', '!=': '==', is: 'is not', 'is not': 'is', in: 'not in', 'not in': 'in', '<': '>=', '>=': '<', '>': '<=', '<=': '>' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(NEGATE, null);
const FLIP: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(FLIP, null);

/** Top-level comparison operators of an expression, in order. */
function comparisons(e: Ex): Array<{ at: number; len: number; op: string }> {
  const m = e.mask;
  const out: Array<{ at: number; len: number; op: string }> = [];
  for (const [at, len] of topLevel(m, (i) => {
    if (keywordAt(m, i, 'not')) {
      const rest = /^not\s+in\b/.exec(m.slice(i));
      return rest ? rest[0].length : 0;
    }
    if (keywordAt(m, i, 'is')) {
      const rest = /^is\s+not\b/.exec(m.slice(i));
      return rest ? rest[0].length : 2;
    }
    if (keywordAt(m, i, 'in')) return 2;
    if (keywordAt(m, i, 'lambda')) return m.length - i; // a lambda swallows the rest
    for (const op of COMPARE_OPS) {
      if (!m.startsWith(op, i)) continue;
      // not part of <<, >>, ->, or an assignment-like `=` operator
      if ((op === '<' || op === '>') && (m[i + 1] === op || m[i - 1] === op || m[i - 1] === '-' || m[i + 1] === '=')) return 0;
      return op.length;
    }
    return 0;
  })) {
    const text = m.slice(at, at + len);
    if (text.startsWith('lambda')) break;
    out.push({ at, len, op: text.replace(/\s+/g, ' ') });
  }
  return out;
}

function negate(c: Check): Check {
  const flipped = NEGATE[c.matcher];
  if (flipped) return { ...c, matcher: flipped, negated: !c.negated, tautology: false };
  return { ...c, negated: !c.negated, tautology: false };
}

const PREDICATES: Record<string, string> = { isinstance: 'isinstance', issubclass: 'issubclass', hasattr: 'hasattr', callable: 'callable', all: 'all', any: 'any' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(PREDICATES, null);

/** Turns a condition, as in `assert <cond>` or `assertTrue(<cond>)`, into one check per `and`-ed part. */
function conditionChecks(input: Ex): Check[] {
  const { e, tuple } = stripParens(input);
  if (tuple) return [{ subject: normalize(e.code), matcher: 'truthy', negated: false, args: '', tautology: true }];
  const ors = splitKeyword(e, 'or');
  if (ors.length > 1) {
    const parts = ors.map((o) => conditionChecks(o));
    const strength = Math.min(1, ...parts.map((p) => Math.max(...p.map(checkStrength)))) as Strength;
    return [{ subject: normalize(e.code), matcher: 'or', negated: false, args: '', tautology: ors.some(isTruthyLiteral), strength }];
  }
  const ands = splitKeyword(e, 'and');
  if (ands.length > 1) return ands.flatMap(conditionChecks);
  if (keywordAt(e.mask, 0, 'not')) {
    const inner = conditionChecks(slice(e, 3));
    if (inner.length === 1) return [negate(inner[0]!)];
    return [{ subject: normalize(e.code), matcher: 'truthy', negated: true, args: '', tautology: false }];
  }
  const ops = comparisons(e);
  if (ops.length === 1) {
    const { at, len, op } = ops[0]!;
    return [comparison(slice(e, 0, at), op, slice(e, at + len))];
  }
  if (ops.length > 1) {
    const operands = ops.map((o, i) => slice(e, i === 0 ? 0 : ops[i - 1]!.at + ops[i - 1]!.len, o.at));
    const subject = operands.find((o) => !isLiteral(o)) ?? operands[0]!;
    return [{ subject: normalize(subject.code), matcher: 'chain', negated: false, args: normalize(e.code), tautology: false }];
  }
  const call = readCall(e);
  if (call) {
    const name = call.callee.split('.').pop()!;
    const [first, second] = call.positional;
    if (PREDICATES[call.callee] && first) return [{ subject: normalize(first.code), matcher: PREDICATES[call.callee]!, negated: false, args: normalize(second?.code ?? ''), tautology: false }];
    if (/^(re\.)?(match|search|fullmatch)$/.test(call.callee) && first && second) return [{ subject: normalize(second.code), matcher: 'regex', negated: false, args: normalize(first.code), tautology: false }];
    if ((name === 'startswith' || name === 'endswith') && first) return [{ subject: normalize(call.callee.slice(0, -name.length - 1)), matcher: name, negated: false, args: normalize(first.code), tautology: false }];
  }
  return [{ subject: normalize(e.code), matcher: 'truthy', negated: false, args: '', tautology: isTruthyLiteral(e) }];
}

const APPROX = /^(?:pytest\.)?approx\s*\(/;

function comparison(left: Ex, rawOp: string, right: Ex): Check {
  let op = rawOp;
  if (op === 'in' || op === 'not in') {
    // `assert "x" in out` checks out, so the container is the subject.
    return { subject: normalize(right.code), matcher: op, negated: op === 'not in', args: normalize(left.code), tautology: isLiteral(left) && isLiteral(right) };
  }
  let subject = left;
  let args = right;
  if (isLiteral(left) && !isLiteral(right) || (APPROX.test(left.mask) && !APPROX.test(right.mask))) {
    subject = right;
    args = left;
    op = FLIP[op] ?? op;
  }
  if ((op === '==' || op === '!=') && APPROX.test(args.mask)) {
    const call = readCall(args);
    const inner = call ? call.args.map((a) => a.code).join(',') : args.code;
    return { subject: normalize(subject.code), matcher: 'approx', negated: op === '!=', args: normalize(inner), tautology: false };
  }
  const s = normalize(subject.code);
  const a = normalize(args.code);
  let tautology = false;
  if (s === a && ['==', 'is', '<=', '>='].includes(op)) tautology = true;
  else if (isLiteral(subject) && isLiteral(args)) tautology = op === '==' || op === 'is' ? s === a : op === '!=' || op === 'is not' ? s !== a : false;
  return { subject: s, matcher: op, negated: op === '!=' || op === 'is not' || op === 'not in', args: a, tautology };
}

const MOCK_STRENGTH: Record<string, Strength> = {
  assert_called_with: 2, assert_called_once_with: 2, assert_awaited_with: 2, assert_awaited_once_with: 2, assert_has_calls: 2, assert_has_awaits: 2,
  assert_not_called: 2, assert_not_awaited: 2, assert_called_once: 2, assert_awaited_once: 2,
  assert_any_call: 1, assert_any_await: 1, assert_called: 0, assert_awaited: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(MOCK_STRENGTH, null);

function checkStrength(c: Check): Strength {
  if (c.strength !== undefined) return c.strength;
  const { matcher: m, args } = c;
  const bool = args === 'True' || args === 'False';
  let s: Strength;
  switch (m) {
    case '==': s = bool ? 1 : 2; break;
    case 'is': s = args === 'None' ? 2 : bool ? 1 : 2; break;
    case 'is not': s = args === 'None' ? 0 : 1; break;
    case 'regex': case 'countEqual': case 'redirects': case 'subset': s = c.negated ? 1 : 2; break;
    case 'raises': case 'warns': s = args ? 2 : 1; break;
    case 'truthy': case 'callable': s = 0; break;
    default:
      if (m in MOCK_STRENGTH) s = MOCK_STRENGTH[m]!;
      else if (/^assert/.test(m)) s = /almost|allclose|approx|close|less|greater|_in$|contains|instance|any_call/i.test(m) ? 1 : /equal|identical/i.test(m) ? 2 : /^assert_?(true|false)$/i.test(m) ? 0 : 1;
      else s = 1;
  }
  if (s > 0 && /(^|\W)(mock\.)?ANY(\W|$)/.test(args)) s = (s - 1) as Strength;
  return s;
}

// unittest methods, mapped onto the same matchers as plain asserts so a move between the two styles reads as no change.
const UNITTEST_BINARY: Record<string, string> = {
  assertEqual: '==', assertEquals: '==', failUnlessEqual: '==', assertListEqual: '==', assertTupleEqual: '==', assertSetEqual: '==', assertDictEqual: '==',
  assertSequenceEqual: '==', assertMultiLineEqual: '==', assertJSONEqual: '==', assertHTMLEqual: '==', assertXMLEqual: '==', assertQuerySetEqual: '==', assertQuerysetEqual: '==',
  assertNotEqual: '!=', assertNotEquals: '!=', failIfEqual: '!=', assertIs: 'is', assertIsNot: 'is not',
  assertGreater: '>', assertGreaterEqual: '>=', assertLess: '<', assertLessEqual: '<=',
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(UNITTEST_BINARY, null);

function unittestCheck(name: string, call: Call): Check[] | null {
  const [a, b] = call.positional;
  const n = (x: Ex | undefined) => normalize(x?.code ?? '');
  const op = UNITTEST_BINARY[name];
  if (op && a && b) return [comparison(a, op, b)];
  switch (name) {
    case 'assertTrue': case 'assert_': case 'failUnless':
      return a ? conditionChecks(a) : null;
    case 'assertFalse': case 'failIf':
      return a ? conditionChecks(a).map(negate) : null;
    case 'assertIsNone': return [{ subject: n(a), matcher: 'is', negated: false, args: 'None', tautology: !!a && isLiteral(a) }];
    case 'assertIsNotNone': return [{ subject: n(a), matcher: 'is not', negated: true, args: 'None', tautology: !!a && isLiteral(a) }];
    case 'assertIn': case 'assertNotIn': return [{ subject: n(b), matcher: name === 'assertIn' ? 'in' : 'not in', negated: name !== 'assertIn', args: n(a), tautology: false }];
    case 'assertIsInstance': case 'assertNotIsInstance': return [{ subject: n(a), matcher: 'isinstance', negated: name !== 'assertIsInstance', args: n(b), tautology: false }];
    case 'assertAlmostEqual': case 'assertAlmostEquals': case 'assertNotAlmostEqual': return [{ subject: n(a), matcher: 'approx', negated: name === 'assertNotAlmostEqual', args: n(b), tautology: false }];
    case 'assertCountEqual': case 'assertItemsEqual': return [{ subject: n(a), matcher: 'countEqual', negated: false, args: n(b), tautology: false }];
    case 'assertRegex': case 'assertRegexpMatches': case 'assertNotRegex': case 'assertNotRegexpMatches': return [{ subject: n(a), matcher: 'regex', negated: name.startsWith('assertNot'), args: n(b), tautology: false }];
    case 'assertRaises': case 'assertWarns': case 'failUnlessRaises': return [{ subject: n(a), matcher: name === 'assertWarns' ? 'warns' : 'raises', negated: false, args: '', tautology: false }];
    case 'assertRaisesRegex': case 'assertRaisesRegexp': case 'assertWarnsRegex': return [{ subject: n(a), matcher: name === 'assertWarnsRegex' ? 'warns' : 'raises', negated: false, args: n(b), tautology: false }];
    case 'assertLogs': case 'assertNoLogs': return [{ subject: n(a), matcher: 'logs', negated: name === 'assertNoLogs', args: n(b), tautology: false }];
    case 'assertContains': case 'assertNotContains': return [{ subject: n(a), matcher: 'in', negated: name !== 'assertContains', args: n(b), tautology: false }];
    case 'assertRedirects': case 'assertTemplateUsed': case 'assertFormError': case 'assertNumQueries': return [{ subject: n(a), matcher: 'redirects', negated: false, args: normalize(call.positional.slice(1).map((x) => x.code).join(',')), tautology: false }];
    case 'assertDictContainsSubset': return [{ subject: n(b), matcher: 'subset', negated: false, args: n(a), tautology: false }];
  }
  if (!/^assert[A-Z]/.test(name)) return null;
  return [{ subject: n(a), matcher: name, negated: /^assertNot/.test(name), args: normalize(call.positional.slice(1).map((x) => x.code).join(',')), tautology: false }];
}

/** The checks made by a call such as `self.assertEqual(a, b)`, `pytest.raises(E)` or `mock.assert_called_with(x)`. */
function callChecks(call: Call): Check[] | null {
  const parts = call.callee.split('.');
  const name = parts.at(-1)!;
  const receiver = parts.slice(0, -1).join('.');
  if (/^assert[A-Z]|^assert_$|^fail(Unless|If)/.test(name)) return unittestCheck(name, call);
  if ((name === 'raises' || name === 'warns') && (receiver === 'pytest' || receiver === '')) {
    const match = call.kwargs.get('match');
    return [{ subject: normalize(call.positional[0]?.code ?? call.kwargs.get('expected_exception')?.code ?? ''), matcher: name, negated: false, args: normalize(match?.code ?? ''), tautology: false }];
  }
  if (name === 'deprecated_call' && (receiver === 'pytest' || receiver === '')) {
    return [{ subject: 'DeprecationWarning', matcher: 'warns', negated: false, args: normalize(call.kwargs.get('match')?.code ?? ''), tautology: false }];
  }
  if (/^assert_/.test(name)) {
    if (name in MOCK_STRENGTH || /^assert_(not_)?(called|awaited|any_call|any_await|has_calls|has_awaits)/.test(name)) {
      return [{ subject: normalize(receiver), matcher: name, negated: false, args: normalize(call.args.map((a) => a.code).join(',')), tautology: false }];
    }
    const [first, ...rest] = call.positional;
    return [{ subject: normalize(first?.code ?? ''), matcher: name, negated: /not_/.test(name), args: normalize(rest.map((a) => a.code).join(',')), tautology: false }];
  }
  return null;
}

function hashText(text: string): string {
  return createHash('sha1').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);
}

/** What a decorator or a `pytestmark` mark does to a test: skip, skipIf or fails. */
function markMod(calleeText: string): string | null {
  const callee = calleeText.replace(/\s+/g, '');
  const last = callee.split('.').pop() ?? '';
  if (/(^|\.)mark\.skip$/.test(callee) || callee === 'unittest.skip' || callee === 'skip') return 'skip';
  if (/(^|\.)mark\.skipif$/.test(callee) || /^(unittest\.)?skip(If|Unless)$/.test(callee)) return 'skipIf';
  if (/(^|\.)mark\.xfail$/.test(callee) || /^(unittest\.)?expectedFailure$/.test(callee)) return 'fails';
  // Project helpers such as `@skip_on_windows` or `@skipIfNoNumpy`.
  if (/^skip/i.test(last) && !/(^|\.)mark\./.test(callee)) return 'skipIf';
  if (/^xfail/i.test(last) && !/(^|\.)mark\./.test(callee)) return 'fails';
  return null;
}

function decoratorMods(decorators: PyStmt[]): string[] {
  const mods: string[] = [];
  for (const d of decorators) {
    const callee = /^@\s*([A-Za-z_][\w.\s]*)/.exec(d.mask)?.[1];
    const mod = callee ? markMod(callee) : null;
    if (mod) mods.push(mod);
  }
  return mods;
}

/** Marks in `pytestmark = pytest.mark.skip(...)` or `pytestmark = [pytest.mark.a, pytest.mark.skipif(...)]`. */
function pytestmarkMods(stmts: PyStmt[]): string[] {
  const mods: string[] = [];
  for (const s of stmts) {
    const m = /^pytestmark\s*(?::[^=]*)?\+?=/.exec(s.mask);
    if (!m) continue;
    for (const mark of s.mask.slice(m[0].length).matchAll(/([A-Za-z_][\w.]*)/g)) {
      const mod = /(^|\.)mark\./.test(mark[1]!) ? markMod(mark[1]!) : null;
      if (mod) mods.push(mod);
    }
  }
  return mods;
}

/**
 * pytest collects `Test*` classes; unittest collects TestCase subclasses, which may inherit their
 * test methods from a mixin or base class (`class LexerTests(LexerTestMixin, SimpleTestCase)`).
 */
function isTestClass(name: string, bases: string[], known: Set<string>, hasTests: boolean): boolean {
  if (/^Test/.test(name) || /(Test|Tests|TestCase)$/.test(name)) return true;
  const lasts = bases.map((b) => b.split('.').pop() ?? '');
  if (lasts.some((last) => known.has(last) || /(TestCase|TestBase|Tests?|TestMixin)$/.test(last) || /^Test/.test(last))) return true;
  return hasTests && (/Test|Mixin$|Base$/.test(name) || lasts.some((last) => /Test|Mixin$|Base$|Case$/.test(last)));
}

const SKIP_CALL = /^(?:await\s+)?(?:pytest\.skip|self\.skipTest|cls\.skipTest)\s*\(|^raise\s+(?:unittest\.)?(?:case\.)?SkipTest\b/;
const XFAIL_CALL = /^(?:await\s+)?pytest\.xfail\s*\(/;

/** In-body `pytest.skip()` / `self.skipTest()` / `pytest.xfail()`. Directly in the body they always run; anywhere deeper they depend on a condition. */
function inBodySkips(body: PyStmt[]): string[] {
  const mods: string[] = [];
  const visit = (stmts: PyStmt[], top: boolean) => {
    for (const s of stmts) {
      if (s.keyword === 'def' || s.keyword === 'class') continue;
      if (SKIP_CALL.test(s.mask)) mods.push(top ? 'skip' : 'skipIf');
      if (XFAIL_CALL.test(s.mask)) mods.push('fails');
      visit(s.body, false);
    }
  };
  visit(body, true);
  return mods;
}

const HANDLER_FAILS = /\braise\b|\bassert|\bfail\s*\(|\bskip(Test)?\s*\(|\bxfail\s*\(|\bSkipTest\b|\bexit\s*\(/;
/** `except: exc_info = sys.exc_info()` keeps the exception to inspect it. */
const HANDLER_CAPTURES = /\bexc_info\s*\(\s*\)/;

interface Collected {
  assertions: Assertion[];
  swallowingTry: number[];
  earlyReturns: number[];
}

function collectBody(body: PyStmt[]): Collected {
  const assertions: Assertion[] = [];
  const swallowingTry: number[] = [];
  const earlyReturns: number[] = [];
  const push = (s: PyStmt, checks: Check[], text = s.code) => {
    for (const c of checks) {
      assertions.push({
        line: s.line,
        subject: c.subject,
        matcher: c.matcher,
        negated: c.negated,
        args: c.args,
        strength: checkStrength(c),
        tautology: c.tautology,
        text: text.replace(/\s+/g, ' ').slice(0, 200),
      });
    }
  };

  /** `nested` is set inside a function or class defined in the test: a helper's own try/except is not the test swallowing its failures. */
  const visitBlock = (stmts: PyStmt[], nested = false) => {
    stmts.forEach((s, i) => {
      if (s.keyword === 'assert') {
        const cond = splitCommas(slice({ code: s.code, mask: s.mask }, 6))[0];
        if (cond) push(s, conditionChecks(cond));
      } else if (s.keyword === 'with') {
        const head = ex(s.code, s.mask);
        const items = slice(head, /^(?:async\s+)?with/.exec(head.mask)![0].length, head.mask.length - 1);
        const { e: unwrapped } = stripParens(items);
        for (const item of splitCommas(unwrapped)) {
          const asAt = topLevel(item.mask, (k) => (keywordAt(item.mask, k, 'as') ? 2 : 0))[0]?.[0];
          const call = readCall(asAt === undefined ? item : slice(item, 0, asAt));
          if (!call) continue;
          if (/(^|\.)suppress$/.test(call.callee) && !nested) swallowingTry.push(s.line);
          const checks = callChecks(call);
          if (checks) push(s, checks);
        }
      } else if (s.keyword === 'try' && !nested && !s.body.every((c) => c.keyword === 'raise')) {
        // A try that only raises is there to capture an exception, not to hide a failure.
        for (let j = i + 1; j < stmts.length && /^(except\*?|else|finally)$/.test(stmts[j]!.keyword); j++) {
          const h = stmts[j]!;
          if (h.keyword !== 'except' && h.keyword !== 'except*') continue;
          const handlerText = [...walkStmts(h.body)].map((x) => x.mask).join('\n');
          if (!HANDLER_FAILS.test(handlerText) && !HANDLER_CAPTURES.test(handlerText)) {
            swallowingTry.push(s.line);
            break;
          }
        }
      } else if (!s.compound) {
        let e = ex(s.code, s.mask);
        const assign = topLevel(e.mask, (k) => (e.mask[k] === '=' && !/[=!<>:+\-*/%&|^@]/.test(e.mask[k - 1] ?? '') && e.mask[k + 1] !== '=' ? 1 : 0))[0];
        if (assign) e = slice(e, assign[0] + 1);
        const call = readCall(e);
        const checks = call ? callChecks(call) : null;
        if (checks) push(s, checks);
      }
      visitBlock(s.body, nested || s.keyword === 'def' || s.keyword === 'class');
    });
  };
  visitBlock(body);

  const lastAssertLine = assertions.reduce((m, a) => Math.max(m, a.line), 0);
  for (const s of body) {
    const isReturn = s.keyword === 'return' || (s.keyword === 'if' && s.body.some((c) => c.keyword === 'return'));
    if (isReturn && s.line < lastAssertLine) earlyReturns.push(s.line);
  }
  return { assertions, swallowingTry, earlyReturns };
}

export function analyzePythonTestFile(_fileName: string, text: string): TestFileModel {
  try {
    const mod = parsePython(text);
    if (mod.ok) return readTests(mod, text);
  } catch {
    // Blocks nested deep enough overflow the stack of the recursive walks.
  }
  return { ok: false, tests: [], suites: [], mocks: [] };
}

function readTests(mod: PyModule, text: string): TestFileModel {
  const tests: TestCase[] = [];
  const suites: TestCase[] = [];
  const byKey = new Map<string, TestCase>();

  // A docstring describes the test and often changes with its name, so it is left out of the body.
  const isDocstring = (st: PyStmt | undefined) => !!st && !st.compound && /^[rRuU]?("""|'''|"|')[^]*\1$/.test(st.mask);
  const bodyHash = (stmts: PyStmt[]) => {
    const span = blockSpan(isDocstring(stmts[0]) ? stmts.slice(1) : stmts);
    return hashText(span ? mod.code.slice(span[0], span[1]) : '');
  };

  const fileMods = pytestmarkMods(mod.body);
  suites.push({ key: FILE_SUITE, name: FILE_SUITE, suitePath: [], kind: 'suite', line: 1, endLine: mod.lineAt(text.length), modifiers: fileMods, assertions: [], bodyHash: '', swallowingTry: [], earlyReturns: [] });

  /** Python keeps the last definition of a name, so an earlier one with the same key never runs. */
  const add = (tc: TestCase) => {
    const prev = byKey.get(tc.key);
    const list = tc.kind === 'suite' ? suites : tests;
    if (prev && prev.kind === tc.kind) list.splice(list.indexOf(prev), 1);
    byKey.set(tc.key, tc);
    list.push(tc);
  };

  const testClasses = new Set<string>();
  const walk = (stmts: PyStmt[], suitePath: string[], inherited: string[], inClass: boolean) => {
    let decorators: PyStmt[] = [];
    for (const s of stmts) {
      if (s.keyword === '@') {
        decorators.push(s);
        continue;
      }
      const decs = decorators;
      decorators = [];
      if (s.keyword === 'def') {
        const name = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(s.mask)?.[1];
        if (!name || !/^test/.test(name)) continue;
        const mods = [...new Set([...inherited, ...decoratorMods(decs), ...inBodySkips(s.body)])];
        const tc: TestCase = {
          key: [...suitePath, name].join(' › '),
          name,
          suitePath,
          kind: 'test',
          line: s.line,
          endLine: s.endLine,
          modifiers: mods,
          assertions: [],
          bodyHash: bodyHash(s.body),
          swallowingTry: [],
          earlyReturns: [],
        };
        Object.assign(tc, collectBody(s.body));
        add(tc);
      } else if (s.keyword === 'class') {
        const m = /^class\s+([A-Za-z_]\w*)\s*(\()?/.exec(s.mask);
        if (!m) continue;
        const name = m[1]!;
        let bases: string[] = [];
        if (m[2]) {
          const open = m[0].length - 1;
          const close = matching(s.mask, open);
          if (close > open) bases = splitCommas(slice(ex(s.code, s.mask), open + 1, close)).filter((b) => !/^\w+\s*=/.test(b.mask)).map((b) => b.mask.replace(/\s+/g, ''));
        }
        const hasTests = s.body.some((c) => c.keyword === 'def' && /^(?:async\s+)?def\s+test/.test(c.mask));
        if (!isTestClass(name, bases, testClasses, hasTests)) continue;
        testClasses.add(name);
        const mods = [...new Set([...inherited, ...decoratorMods(decs), ...pytestmarkMods(s.body)])];
        const path = [...suitePath, name];
        add({ key: path.join(' › '), name, suitePath, kind: 'suite', line: s.line, endLine: s.endLine, modifiers: mods, assertions: [], bodyHash: bodyHash(s.body), swallowingTry: [], earlyReturns: [] });
        walk(s.body, path, mods, true);
      } else if (s.compound && !inClass && ['if', 'elif', 'else', 'try', 'except', 'finally', 'with', 'for', 'while'].includes(s.keyword)) {
        // Tests defined under `if sys.version_info >= ...:` and the like are still collected.
        walk(s.body, suitePath, inherited, inClass);
      }
    }
  };
  walk(mod.body, [], fileMods, false);
  return { ok: true, tests, suites, mocks: [] };
}

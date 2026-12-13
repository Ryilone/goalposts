import type { Strength, TestCase, TestFileModel } from '../testModel.js';
import { alwaysEqual, buildModel, check, comparison, conditionChecks, isLiteral, type Check, type Found, type Reader } from './build.js';
import { calls, clausesOf, flat, openers, readEndSource, stringValue, topWord, withoutModifier, type Call, type EBlock, type EndSource } from './endSource.js';
import type { SuppressPattern } from './index.js';
import { argsOf, matching, norm, sliceEx, walk, type Block, type Ex, type Stmt } from './source.js';

/**
 * Ruby tests: RSpec (describe/context/it, expect and should, mocks), Minitest (Test classes,
 * `def test_*`, assert_* and refute_*, spec-style `_(x).must_equal`) and Rails' `test "name" do`.
 * Matchers and assertions get a strength from 0 (weak) to 2 (exact); equivalent forms in the
 * different styles read as the same check, so `assert_equal 1, x` and `expect(x).to eq(1)` match.
 */

/** A Ruby literal: the shared ones plus symbols and empty collections. */
const rbLiteral = (text: string) => isLiteral(text) || /^(:\w+[?!=]?|:"[^"]*"|\[\]|\{\}|%[wi]\[\])$/.test(norm(text));
/** A literal that is truthy: anything but nil and false. */
const truthyLiteral = (text: string) => rbLiteral(text) && !/^(nil|false)$/.test(norm(text));

/** A value written out in the test (a literal or a collection of them), which is the expected side of an equality. */
const rbValue = (text: string) => rbLiteral(text) || /^(%[wWiI]|\[|\{|-?\d|:|"|')/.test(text.trim());

const FLIP: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(FLIP, null);

/**
 * comparison() knows only the literals every language shares, so a value such as `[1, 2]`, `:ok`
 * or `%{a: 1}` can land on the subject side. This puts it back on the expected side.
 */
export function orient(c: Check, isValue: (text: string) => boolean): Check {
  if (!/^(===?|!==?|<=?|>=?)$/.test(c.matcher) || !isValue(c.subject) || isValue(c.args)) return unify(c);
  const exact = c.matcher === '==' || c.matcher === '===';
  const strength: Strength = exact ? (/^(true|false)$/.test(c.subject) ? 1 : 2) : c.strength;
  return unify({ ...c, subject: c.args, args: c.subject, matcher: FLIP[c.matcher] ?? c.matcher, strength });
}

/** An equality or ordering between two Ruby expressions. */
const compare = (left: string, op: string, right: string): Check => orient(comparison(left, op, right), rbValue);

/** A string literal (not a regex): `"x"`, `'x'`, `%q(x)`, `%(x)`. */
const isText = (code: string) => /^(["']|%[qQ]?[^\w\s])/.test(code.trim());

/** Arguments that accept a range of values (`anything`, `hash_including(...)`), which make a check one step looser. */
const LOOSE_ARGS = /\b(anything|any_args|hash_including|a_hash_including|array_including|a_collection_including|instance_of|kind_of|an_instance_of|a_kind_of|duck_type|a_string_including|a_string_starting_with|a_value)\b/;

export const lower = (s: Strength): Strength => (s > 0 ? ((s - 1) as Strength) : 0);

/** Nil and emptiness checks read the same in every style: `be_nil`, `assert_nil x`, `x.nil?`, `x == nil`. */
export function unify(c: Check): Check {
  if ((c.matcher === '==' || c.matcher === '!=') && c.args === 'nil') {
    const negated = c.matcher === '!=';
    return { ...c, matcher: 'nil', args: '', negated, strength: negated ? 0 : 2 };
  }
  if ((c.matcher === 'nil' || c.matcher === 'empty' || c.matcher === 'zero') && c.negated) return { ...c, strength: 0 };
  return c;
}

const textOf = (e: Ex | undefined | null) => (e ? e.code.trim() : '');

// ------------------------------------------------------------------ conditions

const PREDICATES: Record<string, [string, Strength]> = {
  'nil?': ['nil', 2], 'empty?': ['empty', 2], 'zero?': ['zero', 2], 'blank?': ['blank', 0], 'present?': ['truthy', 0],
  'include?': ['include', 1], 'key?': ['include', 1], 'has_key?': ['include', 1], 'member?': ['include', 1], 'cover?': ['include', 1],
  'is_a?': ['kind_of', 1], 'kind_of?': ['kind_of', 1], 'instance_of?': ['instance_of', 1], 'start_with?': ['start_with', 1], 'end_with?': ['end_with', 1],
  'match?': ['match', 2], 'eql?': ['==', 2], 'equal?': ['equal', 2], 'between?': ['between', 1], 'respond_to?': ['respond_to', 1],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(PREDICATES, null);

/** Calls in a condition that compare values: `x =~ /re/`, `x.nil?`, `list.include?(y)`. */
function rbPredicate(code: string, mask: string): Check | null {
  const e: Ex = { code, mask };
  const tilde = topOp(mask, '=~');
  if (tilde > 0) return check(code.slice(0, tilde), 'match', code.slice(tilde + 2), 2);
  const m = /\.\s*([a-z_]\w*\?)\s*(\(|$)/.exec(lastSegment(mask));
  if (!m) return null;
  const spec = PREDICATES[m[1]!];
  if (!spec) return null;
  const dot = lastDot(mask);
  if (dot < 0) return null;
  const receiver = code.slice(0, dot);
  const after = sliceEx(e, dot + 1);
  const call = calls(after, 'ruby').links[0];
  const arg = call?.args.map((a) => a.code).join(',') ?? '';
  const [matcher, strength] = spec;
  if (matcher === '==' || matcher === 'equal') return check(receiver, matcher, arg, strength, { tautology: alwaysEqual(receiver, arg) });
  return check(receiver, matcher, arg, strength);
}

/** Index of a top-level operator, or -1. */
function topOp(mask: string, op: string): number {
  let depth = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && mask.startsWith(op, k)) return k;
  }
  return -1;
}
/** Index of the last top-level `.`, or -1. */
function lastDot(mask: string): number {
  let depth = 0;
  for (let k = mask.length - 1; k >= 0; k--) {
    const ch = mask[k]!;
    if (')]}'.includes(ch)) depth++;
    else if ('([{'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '.' && mask[k - 1] !== '.' && mask[k + 1] !== '.') return k;
  }
  return -1;
}
const lastSegment = (mask: string) => {
  const d = lastDot(mask);
  return d < 0 ? '' : mask.slice(d);
};

/** A condition that must hold (or must not, with `negated`), one check per `&&`-ed part. */
const cond = (e: Ex | undefined, negated = false): Check[] => (e ? conditionChecks(e.code, e.mask, negated, rbPredicate).map((c) => orient(c, rbValue)) : []);

// ------------------------------------------------------------------ RSpec

const VERBS = /(^|\.\s*)(not_to|to_not|to|should_not|should)(?![\w?!])/g;

interface Expectation {
  subject: string;
  negated: boolean;
  matcher: Ex;
}

/** `expect(x).to m`, `expect { }.not_to m`, `is_expected.to m`, `x.should m`, `should m`. */
function expectation(e: Ex): Expectation | null {
  VERBS.lastIndex = 0;
  let hit: RegExpExecArray | null = null;
  for (let m = VERBS.exec(e.mask); m; m = VERBS.exec(e.mask)) {
    if (depthAt(e.mask, m.index) === 0) {
      hit = m;
      break;
    }
  }
  if (!hit) return null;
  const verb = hit[2]!;
  const before = sliceEx(e, 0, hit.index);
  let after = sliceEx(e, hit.index + hit[0].length);
  if (after.mask.startsWith('(') && matching(after.mask, 0) === after.mask.length - 1) after = sliceEx(after, 1, after.mask.length - 1);
  after = argsOf(after)[0] ?? after;
  const negated = /not/.test(verb);
  let subject: string;
  if (verb.startsWith('should')) subject = before.mask ? before.code : 'subject';
  else if (/^(is_expected|are_expected)$/.test(before.mask)) subject = 'subject';
  else {
    const head = calls(before, 'ruby').links[0];
    if (!head || !/^(expect|expect_any_instance_of)$/.test(head.name)) return null;
    subject = head.block ? head.block.code : textOf(head.args[0]);
  }
  return { subject, negated, matcher: after };
}

/**
 * `include(a, b)` and `have_attributes(a: 1, b: 2)` check each argument, negated or not, so they
 * count as one check apiece: folding three `include` lines into one loses nothing.
 */
function eachArg(x: Expectation): Expectation[] {
  const { links, end } = calls(x.matcher, 'ruby');
  const first = links[0];
  if (!first || links.length !== 1 || first.block || first.args.length < 2 || x.matcher.mask.slice(end).trim()) return [x];
  if (!/^(include|have_attributes|have_key|contain)$/.test(first.name)) return [x];
  // `not_to have_attributes(a: 1, b: 2)` passes when either differs: one check, not two.
  if (first.name === 'have_attributes' && x.negated) return [x];
  return first.args.map((a) => ({ ...x, matcher: { code: `${first.name}(${a.code})`, mask: `${first.name}(${a.mask})` } }));
}

const depthAt = (mask: string, at: number) => {
  let depth = 0;
  for (let k = 0; k < at; k++) {
    if ('([{'.includes(mask[k]!)) depth++;
    else if (')]}'.includes(mask[k]!)) depth = Math.max(0, depth - 1);
  }
  return depth;
};

const RSPEC: Record<string, [string, Strength]> = {
  equal: ['equal', 2], match: ['match', 2], match_array: ['contain_exactly', 2], contain_exactly: ['contain_exactly', 2],
  be_nil: ['nil', 2], be_empty: ['empty', 2], be_zero: ['zero', 2], have_http_status: ['have_http_status', 2], redirect_to: ['redirect_to', 2],
  render_template: ['render_template', 2], have_current_path: ['have_current_path', 2], yield_with_no_args: ['yield', 2], yield_successive_args: ['yield', 2],
  include: ['include', 1], have_attributes: ['have_attributes', 1], be_a: ['kind_of', 1], be_an: ['kind_of', 1], be_kind_of: ['kind_of', 1], be_a_kind_of: ['kind_of', 1],
  be_an_instance_of: ['instance_of', 1], be_instance_of: ['instance_of', 1], start_with: ['start_with', 1], end_with: ['end_with', 1], be_between: ['between', 1],
  respond_to: ['respond_to', 1], have_key: ['include', 1], have_value: ['include', 1], all: ['all', 1], satisfy: ['satisfy', 1], cover: ['include', 1],
  yield_control: ['yield', 1], have_content: ['have_content', 1], have_text: ['have_content', 1],
  be_truthy: ['truthy', 0], be_present: ['truthy', 0], exist: ['truthy', 0], be_falsey: ['falsey', 0], be_falsy: ['falsey', 0], be_blank: ['blank', 0],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(RSPEC, null);

/** The matcher of an expectation, read into one check. */
function rspecCheck(x: Expectation): Check | null {
  const { subject, negated } = x;
  const m = x.matcher;
  const op = /^(===|==|=~|!=|!~|>=|<=|>|<)/.exec(m.mask);
  // `x.should == 1`, `x.should =~ /re/`
  if (op) return operatorCheck(subject, op[1]!, m.code.slice(op[0].length), negated);
  const { links, end } = calls(m, 'ruby');
  const first = links[0];
  if (!first) return null;
  const name = first.name;
  const rest = m.mask.slice(end).trim();
  const argText = textOf(first.args[0]);
  const allArgs = first.args.map((a) => a.code).join(',');
  const chained = (n: string) => links.slice(1).find((l) => l.name === n);
  const loose = (c: Check): Check => (LOOSE_ARGS.test(c.args) ? { ...c, strength: lower(c.strength) } : c);
  const finish = (matcher: string, args: string, strength: Strength, extra: Partial<Check> = {}): Check => {
    let s = strength;
    if (negated) s = /^(nil|empty|zero|truthy|falsey|blank)$/.test(matcher) ? 0 : /^(receive|have_received)$/.test(matcher) ? 2 : (Math.min(s, 1) as Strength);
    return unify(loose(check(subject, matcher, args, s, { negated, ...extra })));
  };

  if (name === 'eq' || name === 'eql') return compare(subject, negated ? '!=' : '==', argText);
  if (name === 'be') {
    // `be > 3`, `be == 3`, `be(x)`, and a bare `be` (truthy)
    const bop = /^(===|==|=~|!=|>=|<=|>|<)/.exec(rest);
    if (!first.args.length && bop) return operatorCheck(subject, bop[1]!, m.code.slice(m.code.length - rest.length + bop[0].length), negated);
    if (!first.args.length) return finish('truthy', '', 0, { tautology: !negated && truthyLiteral(subject) });
    if (/^nil$/.test(norm(argText))) return finish('nil', '', 2, { tautology: !negated && norm(subject) === 'nil' });
    return finish('equal', argText, /^(true|false)$/.test(norm(argText)) ? 1 : 2, { tautology: !negated && alwaysEqual(subject, argText) });
  }
  if (name === 'equal') return finish('equal', argText, 2, { tautology: !negated && alwaysEqual(subject, argText) });
  if (name === 'be_within') {
    const of = chained('of');
    return finish('in_delta', `${textOf(of?.args[0])},${argText}`, 1);
  }
  if (name === 'raise_error' || name === 'raise_exception') {
    const message = chained('with_message');
    // A block (`raise_error(E) { |e| expect(e.message)... }`) checks the error itself.
    const strength: Strength = first.args.length >= 2 || message || first.block || (first.args.length === 1 && /^["'/%]/.test(first.args[0]!.mask)) ? 2 : first.args.length ? 1 : 0;
    return finish('raise_error', [allArgs, textOf(message?.args[0])].filter(Boolean).join(','), strength);
  }
  if (name === 'change') {
    const what = first.block ? first.block.code : allArgs;
    const by = links.slice(1).map((l) => l.name);
    const strength: Strength = by.some((b) => /^(by|from|to)$/.test(b)) ? 2 : 1;
    const detail = links.slice(1).map((l) => `${l.name}(${l.args.map((a) => a.code).join(',')})`).join('.');
    return finish('change', [norm(what), detail].filter(Boolean).join('.'), strength);
  }
  if (/^(receive|have_received|receive_messages|receive_message_chain)$/.test(name)) {
    const matcher = name === 'have_received' ? 'have_received' : 'receive';
    const withArgs = chained('with');
    const detail = links.slice(1).filter((l) => !/^and_/.test(l.name)).map((l) => `${l.name}(${l.args.map((a) => a.code).join(',')})`).join('.');
    return finish(matcher, [allArgs, detail].filter(Boolean).join('.'), withArgs ? 2 : 1);
  }
  if (/^(output|throw_symbol|yield_with_args)$/.test(name)) return finish(name, allArgs, first.args.length ? 2 : 1);
  // `have_attributes(size: 3)` is `expect(x.size).to eq 3`, so moving between the two changes nothing.
  if (name === 'have_attributes' && first.args.length === 1 && !negated) {
    const pair = /^\s*(?::(\w+[?!]?)\s*=>\s*|(\w+[?!]?):\s+)/.exec(first.args[0]!.code);
    const key = pair?.[1] ?? pair?.[2];
    const value = pair ? norm(first.args[0]!.code.slice(pair[0].length)) : '';
    // `have_attributes(installed?: true)` is `be_installed`.
    if (key?.endsWith('?') && /^(true|false)$/.test(value)) return { ...finish(`be_${key.slice(0, -1)}`, '', 1), negated: value === 'false' };
    // A value given by a matcher (`a: kind_of(Integer)`, `a: a_string_including("x")`) is a loose check.
    if (pair && key) {
      if (LOOSE_ARGS.test(value) || /^(a|an|be|match|include|start_with|end_with|satisfy)(_\w+)?\(/.test(value)) return check(subject, 'have_attributes', allArgs, 1);
      return compare(`${subject}.${key}`, '==', first.args[0]!.code.slice(pair[0].length));
    }
  }
  // `match("text")` finds the text anywhere, like include; `match(/re/)` and `match(a: 1)` are exact.
  if (name === 'match' && first.args[0] && isText(first.args[0].code)) return finish('match', allArgs, 1);
  const known = RSPEC[name];
  if (known) {
    const [matcher, strength] = known;
    const taut = !negated && ((matcher === 'truthy' && truthyLiteral(subject)) || (matcher === 'falsey' && /^(nil|false)$/.test(norm(subject))) || (matcher === 'nil' && norm(subject) === 'nil'));
    return finish(matcher, allArgs, strength, { tautology: taut });
  }
  // Predicate matchers (`be_valid`, `have_key`) and custom ones constrain without pinning a value.
  if (/^[a-z_]\w*[?!]?$/.test(name)) return finish(name, allArgs, 1);
  return null;
}

function operatorCheck(subject: string, op: string, rhs: string, negated: boolean): Check {
  if (op === '=~') return unify(check(subject, 'match', rhs, negated ? 1 : 2, { negated }));
  if (op === '!~') return unify(check(subject, 'match', rhs, negated ? 2 : 1, { negated: !negated }));
  const NEG: Record<string, string> = { '==': '!=', '===': '!==', '!=': '==', '<': '>=', '>=': '<', '>': '<=', '<=': '>' };
  return compare(subject, negated ? (NEG[op] ?? op) : op, rhs);
}

// ------------------------------------------------------------------ Minitest

/** `assert_x` and its negations: `refute_x`, `assert_not_x`, `assert_no_x`. */
function minitestCheck(name: string, args: Ex[], block: Ex | null): Check[] | null {
  const a = (i: number) => textOf(args[i]);
  const negated = /^(refute|assert_not|assert_no)(_|$)/.test(name) && !/^assert_no_(difference|changes|queries|emails|enqueued_jobs|performed_jobs)$/.test(name);
  const base = name.replace(/^(refute|assert_not|assert_no)(?=_|$)/, 'assert');
  const blockText = block ? block.code : '';
  const one = (subject: string, matcher: string, expected: string, strength: Strength, extra: Partial<Check> = {}) => [unify(check(subject, matcher, expected, negated ? (/^(nil|empty)$/.test(matcher) ? 0 : (Math.min(strength, 1) as Strength)) : strength, { negated, ...extra }))];
  switch (base) {
    case 'assert':
      return cond(args[0], negated);
    case 'assert_equal':
      if (!args[1]) return null;
      return [compare(a(1), negated ? '!=' : '==', a(0))];
    case 'assert_same':
      return one(a(1), 'equal', a(0), 2, { tautology: !negated && alwaysEqual(a(0), a(1)) });
    case 'assert_nil':
      return one(a(0), 'nil', '', 2, { tautology: !negated && norm(a(0)) === 'nil' });
    case 'assert_empty':
      return one(a(0), 'empty', '', 2);
    case 'assert_includes':
      return one(a(0), 'include', a(1), 1);
    case 'assert_match':
      // A string is searched for anywhere in the text, like include.
      return one(a(1), 'match', a(0), isText(a(0)) ? 1 : 2);
    case 'assert_in_delta':
    case 'assert_in_epsilon':
      return one(a(1), 'in_delta', `${a(0)},${a(2)}`, 1);
    case 'assert_predicate':
      return one(a(0), 'predicate', a(1), 1);
    case 'assert_kind_of':
      return one(a(1), 'kind_of', a(0), 1);
    case 'assert_instance_of':
      return one(a(1), 'instance_of', a(0), 1);
    case 'assert_respond_to':
      return one(a(0), 'respond_to', a(1), 1);
    case 'assert_operator': {
      const op = /^:(\S+)$/.exec(norm(a(1)))?.[1];
      if (!op || !args[2]) return one(a(0), 'operator', `${a(1)},${a(2)}`, 1);
      const NEG: Record<string, string> = { '==': '!=', '!=': '==', '<': '>=', '>=': '<', '>': '<=', '<=': '>' };
      return [compare(a(0), negated ? (NEG[op] ?? op) : op, a(2))];
    }
    case 'assert_raises': {
      const classes = args.filter((x) => !/^["']/.test(x.mask.trim()));
      return [check(blockText, 'raise_error', classes.map((x) => x.code).join(','), negated ? 0 : classes.length ? 1 : 0, { negated })];
    }
    case 'assert_nothing_raised':
      return [check(blockText, 'raise_error', '', 0, { negated: true })];
    case 'assert_throws':
      return one(blockText, 'throw', a(0), 1);
    case 'assert_output':
      return one(blockText, 'output', args.map((x) => x.code).join(','), args.length ? 2 : 1);
    case 'assert_silent':
      return one(blockText, 'output', '', 2);
    case 'assert_difference':
      return [check(a(0) || blockText, 'difference', name === 'assert_no_difference' ? '0' : a(1) || '1', 2)];
    case 'assert_changes': {
      if (name === 'assert_no_changes') return [check(a(0), 'changes', '', 2, { negated: true })];
      const exact = args.some((x) => /^(from|to):/.test(x.mask.trim()));
      return [check(a(0), 'changes', args.slice(1).map((x) => x.code).join(','), exact ? 2 : 1)];
    }
    case 'assert_response':
      return one('response', 'response', a(0), 2);
    case 'assert_redirected_to':
      return one('response', 'redirected_to', args.map((x) => x.code).join(','), 2);
    case 'assert_pattern':
    case 'assert_mock':
    case 'assert_path_exists':
    case 'assert_send':
      return one(a(0) || blockText, base.slice(7), args.slice(1).map((x) => x.code).join(','), 1);
  }
  if (/^assert_(template|select|dom_equal|enqueued_jobs|performed_jobs|emails|enqueued_with|enqueued_email_with|performed_with|queries|routing|generates|recognizes|no_queries|no_emails|no_enqueued_jobs|no_performed_jobs)$/.test(name)) {
    return [check(a(0) || name, name.replace(/^assert_/, ''), args.slice(1).map((x) => x.code).join(','), 2)];
  }
  if (/^assert_\w+$/.test(base)) return one(a(0), base.replace(/^assert_/, ''), args.slice(1).map((x) => x.code).join(','), 1);
  return null;
}

/** Minitest's spec style: `_(x).must_equal y`, `value(x).must_be_nil`, `_ { }.must_raise E`. */
function specCheck(subject: string, name: string, args: Ex[]): Check[] | null {
  const m = /^(must|wont)_(\w+)$/.exec(name);
  if (!m) return null;
  const negated = m[1] === 'wont';
  const what = m[2]!;
  const a = (i: number) => textOf(args[i]);
  const one = (matcher: string, expected: string, strength: Strength, extra: Partial<Check> = {}) => [unify(check(subject, matcher, expected, negated ? (/^(nil|empty)$/.test(matcher) ? 0 : (Math.min(strength, 1) as Strength)) : strength, { negated, ...extra }))];
  switch (what) {
    case 'equal':
      return [compare(subject, negated ? '!=' : '==', a(0))];
    case 'be_nil':
      return one('nil', '', 2);
    case 'be_empty':
      return one('empty', '', 2);
    case 'include':
      return one('include', a(0), 1);
    case 'match':
      return one('match', a(0), 2);
    case 'be_kind_of':
      return one('kind_of', a(0), 1);
    case 'be_instance_of':
      return one('instance_of', a(0), 1);
    case 'be_within_delta':
    case 'be_close_to':
    case 'be_within_epsilon':
      return one('in_delta', `${a(0)},${a(1)}`, 1);
    case 'be_same_as':
      return one('equal', a(0), 2);
    case 'raise':
      return one('raise_error', args.map((x) => x.code).join(','), args.length ? 1 : 0);
    case 'output':
      return one('output', args.map((x) => x.code).join(','), args.length ? 2 : 1);
    case 'be_silent':
      return one('output', '', 2);
    case 'be': {
      const op = /^:(\S+)$/.exec(norm(a(0)))?.[1];
      if (op && args[1] && /^(==|<|>|<=|>=)$/.test(op)) return [compare(subject, op, a(1))];
      return one('predicate', a(0), 1);
    }
  }
  return one(what, args.map((x) => x.code).join(','), 1);
}

/** Mocha's matchers that accept a range of values. */
const MOCHA_LOOSE = /\b(any_parameters|anything|has_entry|has_entries|has_key|has_value|includes|instance_of|is_a|kind_of|regexp_matches|optionally|responds_with|yaml_equivalent)\b/;

/**
 * A mock expectation, verified when the test ends: Mocha's `obj.expects(:m).with(x)` and
 * `obj.expects(:m).never`, and Minitest::Mock's `mock.expect(:m, ret, [args])`.
 */
function mockCheck(links: Call[]): Check | null {
  const i = links.findIndex((l) => /(^|\.)(expects|expect)$/.test(l.name) && l.name !== 'expect' && l.args.length > 0);
  if (i < 0) return null;
  const l = links[i]!;
  const receiver = l.name.replace(/\.?(expects|expect)$/, '') || 'self';
  const method = textOf(l.args[0]);
  const rest = links.slice(i + 1);
  if (l.name.endsWith('.expect')) {
    // Minitest::Mock: the third argument lists the arguments the call must get.
    const args = l.args[2];
    const strength: Strength = args ? (LOOSE_ARGS.test(args.code) ? 1 : 2) : 1;
    return check(receiver, 'receive', [method, args?.code ?? ''].filter(Boolean).join('.with'), strength);
  }
  const never = rest.some((x) => x.name === 'never');
  const withArgs = rest.find((x) => x.name === 'with');
  const detail = rest.filter((x) => /^(with|never|once|twice|times|at_least|at_most|at_least_once|at_most_once|in_sequence)$/.test(x.name)).map((x) => `${x.name}(${x.args.map((a) => a.code).join(',')})`).join('.');
  if (never) return check(receiver, 'receive', [method, detail].filter(Boolean).join('.'), 2, { negated: true });
  let strength: Strength = withArgs ? 2 : 1;
  if (withArgs && (MOCHA_LOOSE.test(withArgs.args.map((a) => a.code).join(',')) || LOOSE_ARGS.test(withArgs.args.map((a) => a.code).join(',')))) strength = 1;
  return check(receiver, 'receive', [method, detail].filter(Boolean).join('.'), strength);
}

// ------------------------------------------------------------------ declarations

const TESTS: Record<string, string[]> = {
  it: [], specify: [], example: [], scenario: [], its: [], test: [],
  xit: ['skip'], xspecify: ['skip'], xexample: ['skip'], xscenario: ['skip'], skip: ['skip'],
  fit: ['only'], fspecify: ['only'], fexample: ['only'], fscenario: ['only'], focus: ['only'],
  pending: ['fails'],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(TESTS, null);
const SUITES: Record<string, string[]> = {
  describe: [], context: [], feature: [], example_group: [], shared_examples: [], shared_examples_for: [], shared_context: [],
  xdescribe: ['skip'], xcontext: ['skip'], xfeature: ['skip'], fdescribe: ['only'], fcontext: ['only'], ffeature: ['only'],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(SUITES, null);
const INCLUDES = new Set(['it_behaves_like', 'it_should_behave_like', 'include_examples']);

/** Metadata on an example or group: `:focus`, `skip: "why"`, `if: cond`. Returns the description arguments and modifiers. */
interface RubyMetaKey {
  key: string;
  end: number;
  symbol: boolean;
  quoted: boolean;
}

/** Reads a Ruby symbol, quoted symbol/string key, or bare keyword from the start of an argument. */
function rubyMetaKey(raw: string): RubyMetaKey | null {
  const text = raw.trim();
  let k = 0;
  let symbol = false;
  let quoted = false;
  if (text[k] === ':') {
    symbol = true;
    k++;
  }
  const q = text[k];
  if (q === '"' || q === "'") {
    quoted = true;
    const from = ++k;
    while (k < text.length) {
      if (text[k] === '\\') {
        k += 2;
        continue;
      }
      if (text[k] === q) {
        const value = text.slice(from, k).replace(/\\([\\'\"])/g, '$1');
        return { key: value, end: k + 1, symbol, quoted };
      }
      k++;
    }
    return null;
  }
  const m = /^[A-Za-z_]\w*[?!]?/.exec(text.slice(k));
  return m ? { key: m[0]!, end: k + m[0].length, symbol, quoted } : null;
}

function metaValueTruthy(value: string): boolean {
  return !/^(?:false|nil)$/.test(norm(value));
}

/** Ruby metadata hashes are sometimes blanked by the shared block mask; split their source text safely. */
function rubyMetaParts(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let from = 0;
  const stack: string[] = [];
  let quote = '';
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (quote) {
      if (ch === '\\') k++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if ('([{'.includes(ch)) stack.push(ch);
    else if (')]}'.includes(ch)) stack.pop();
    else if (ch === ',' && stack.length === 0) {
      if (text.slice(from, k).trim()) out.push([from, k]);
      from = k + 1;
    }
  }
  if (text.slice(from).trim()) out.push([from, text.length]);
  return out;
}

function rubyMetaMatching(text: string): number {
  const close = text[0] === '{' ? '}' : text[0] === '[' ? ']' : text[0] === '(' ? ')' : '';
  if (!close) return -1;
  let depth = 0;
  let quote = '';
  for (let k = 0; k < text.length; k++) {
    const ch = text[k]!;
    if (quote) {
      if (ch === '\\') k++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === text[0]) depth++;
    else if (ch === close && --depth === 0) return k;
  }
  return -1;
}

function metadata(args: Ex[]): { desc: Ex[]; mods: string[] } {
  const desc: Ex[] = [];
  const mods: string[] = [];
  const parts: Ex[] = [];
  /** Unwrap a braced hash or a double-splat hash, preserving each top-level pair. */
  const collect = (arg: Ex) => {
    let t = arg.code.trim();
    while (t.startsWith('**')) t = t.slice(2).trimStart();
    const close = rubyMetaMatching(t);
    if (!t.startsWith('{') || close !== t.length - 1) {
      parts.push(arg);
      return;
    }
    const inner = t.slice(1, -1);
    const spans = rubyMetaParts(inner);
    // `{:skip, true}` / `{"skip", true}` is a tuple, not two independent metadata arguments.
    if (spans.length === 2) {
      const firstCode = inner.slice(spans[0]![0], spans[0]![1]);
      const key = rubyMetaKey(firstCode);
      if (key?.symbol || key?.quoted) {
        parts.push({ code: `${firstCode} => ${inner.slice(spans[1]![0], spans[1]![1])}`, mask: `${firstCode} => ${inner.slice(spans[1]![0], spans[1]![1])}` });
        return;
      }
    }
    const innerEx: Ex = { code: inner, mask: inner };
    for (const [from, to] of spans) collect(sliceEx(innerEx, from, to));
  };
  args.forEach(collect);

  const apply = (key: string, value: string | undefined) => {
    if (key === 'skip' && (value === undefined || metaValueTruthy(value))) mods.push('skip');
    else if (key === 'pending' && (value === undefined || metaValueTruthy(value))) mods.push('fails');
    else if (key === 'focus' && (value === undefined || metaValueTruthy(value))) mods.push('only');
    else if (key === 'if' && value !== undefined) mods.push(/^true$/.test(norm(value)) ? '' : /^(false|nil)$/.test(norm(value)) ? 'skip' : 'skipIf');
    else if (key === 'unless' && value !== undefined) mods.push(/^(false|nil)$/.test(norm(value)) ? '' : /^true$/.test(norm(value)) ? 'skip' : 'skipIf');
  };
  for (const arg of parts) {
    const text = arg.code.trim();
    const key = rubyMetaKey(text);
    if (!key) {
      desc.push(arg);
      continue;
    }
    const tail = text.slice(key.end).trimStart();
    const op = tail.startsWith('=>') ? 2 : tail.startsWith(':') && !tail.startsWith('::') ? 1 : 0;
    if (op) apply(key.key, tail.slice(op).trim());
    else if (key.symbol) apply(key.key, undefined);
    else if (key.quoted && key.key === 'skip') desc.push(arg);
    else desc.push(arg);
  }
  return { desc, mods: mods.filter(Boolean) };
}

const describe = (parts: Ex[]) => parts.map((p) => stringValue(p.code) ?? norm(p.code)).join(' ');

/** A block that stands for a test with no body (`it "does x"` with no block: not yet implemented). */
function emptyBlock(s: Stmt): EBlock {
  return { open: s.end - 1, close: s.end - 1, line: s.line, head: s.mask, headCode: s.code, body: [], kw: '', at: s.end, endAt: s.end, groupAt: s.end };
}

/** The block holding a call's body: its first `do ... end` or `{ ... }` given to a call. */
const bodyBlock = (s: Stmt): EBlock | undefined => openers(s).find((b) => b.kw === 'do' || (b.kw === '{' && b.call));

const RESCUE_HANDLES = /\b(raise|fail|flunk|retry|skip|pending|exit|abort|is_expected|should|expect)\b|\b(assert|refute)\w*|\b(must|wont)_\w+/;

function swallowsIn(s: Stmt, b: Block): boolean {
  const eb = b as EBlock;
  if (eb.kw !== 'rescue') return false;
  // `x = begin ... rescue ... end` keeps the value to check.
  if (/^[@$]?\w+\s*(\|\||&&)?=(?![=~>])/.test(s.mask)) return false;
  const text = [...walk(b.body)].map((x) => x.mask).join('\n');
  if (RESCUE_HANDLES.test(text)) return false;
  // `rescue => e` followed by `error = e` keeps the error to check.
  const bound = /=>\s*([@$]?\w+)\s*(?:then)?\s*$/.exec(eb.head)?.[1];
  if (bound && new RegExp(`(?:=|<<)\\s*${bound.replace(/\$/g, '\\$')}\\b`).test(text)) return false;
  return true;
}

/**
 * `%w[a b]` with commas between the words in the code (the mask is unchanged), so the words stay
 * apart when norm() drops spaces.
 */
function wordLists(e: Ex): Ex {
  if (!/%[wWiI]/.test(e.code)) return e;
  const c = e.code.split('');
  const re = /%[wWiI]/g;
  for (let m = re.exec(e.code); m; m = re.exec(e.code)) {
    if (e.mask[m.index] !== '"') continue;
    const end = e.mask.indexOf('"', m.index + 1);
    if (end < 0) continue;
    let k = m.index + 3;
    while (k < end - 1 && /\s/.test(c[k]!)) k++;
    let last = end - 1;
    while (last > k && /\s/.test(c[last]!)) last--;
    for (let i = k; i <= last; i++) if (/\s/.test(e.code[i]!) && !/\s/.test(e.code[i - 1]!)) c[i] = ',';
  }
  return { code: c.join(''), mask: e.mask };
}

/**
 * A statement that fails the test: `flunk`, or `fail` with a message or none. `raise Error` is left
 * out: inside a stub it simulates a failure rather than checking anything.
 */
const FAILS = /^\s*(?:flunk\b(?![?!:=.])|fail\b(?![?!:=.])(?=[ \t]*(?:\(?[ \t]*["'%]|\n|$|(?:if|unless)\b)))/;
const fails = (e: { code: string }) => FAILS.test(e.code);

/** Exceptions used by Minitest and RSpec to terminate an example as skipped/pending. */
const SKIP_RAISE = /^\s*raise\s+(?:new\s+)?(?:::)?(?:Minitest::Skip|(?:RSpec(?:::\w+)*::)(?:Skip\w*|Skipped\w*|Pending\w*)(?:Error)?)\b/;

const ASSIGN = /^\s*[@$]?[A-Za-z_]\w*\s*(?:\|\||&&)?=(?![=~>])\s*/;

interface RubyClassState {
  visibility: 'public' | 'private' | 'protected';
  nonPublic: Set<string>;
  /** Visibility already resolved for test methods, including `private :test_name` after a def. */
  testVisibility: Map<string, boolean>;
}

const TEST_BASE = /(?:TestCase|(?:^|::)Test)$/;

function rubyClassHeader(head: string): { name: string; parent: string } | null {
  const m = /^class\s+([A-Z][\w:]*)\s*(?:<\s*([A-Z][\w:]*(?:\s*::\s*[A-Z][\w:]*)*))?/.exec(head);
  if (!m) return null;
  return { name: m[1]!, parent: (m[2] ?? '').replace(/\s+/g, '') };
}

function rubyClassState(body: EBlock): RubyClassState {
  let visibility: RubyClassState['visibility'] = 'public';
  const nonPublic = new Set<string>();
  const testVisibility = new Map<string, boolean>();
  for (const member of body.body) {
    const first = openers(member)[0];
    const method = first?.kw === 'def' ? /^def\s+(test_\w*[?!]?)/.exec(first.head)?.[1] : undefined;
    if (method) {
      testVisibility.set(method, visibility !== 'public' || nonPublic.has(method));
      continue;
    }
    const directive = /^\s*(private|protected|public)\b/.exec(member.mask)?.[1] as RubyClassState['visibility'] | undefined;
    if (!directive) continue;
    const names = [...member.mask.slice(directive.length).matchAll(/:([A-Za-z_]\w*[?!]?)/g)].map((x) => x[1]!);
    if (names.length) {
      for (const name of names) {
        if (directive === 'public') nonPublic.delete(name);
        else nonPublic.add(name);
        if (testVisibility.has(name)) testVisibility.set(name, directive !== 'public');
      }
    } else visibility = directive;
  }
  return { visibility, nonPublic, testVisibility };
}

function makeReader(src: EndSource, declared: Array<{ s: Stmt; body: EBlock; name: string }>): Reader {
  const classStates = new Map<string, RubyClassState>();
  const classKey = (suitePath: string[]) => suitePath.join(' › ');
  /** Heredoc openers in an argument, replaced by the heredoc's text so a changed body reads as a changed expectation. */
  const withHeredocs = (s: Stmt, args: string): string => {
    if (!/<<[~-]?/.test(args)) return args;
    const docs = src.heredocs.filter((h) => h.at >= s.start && h.at < s.end);
    let i = 0;
    return args.replace(/<<[~-]?(["'`]?)\w+\1/g, (m) => {
      const h = docs[i++];
      return h ? norm(src.code.slice(h.from, h.to)) : m;
    });
  };

  return {
    declares(s, at) {
      if (at.test) return [];
      const first = openers(s)[0];
      if (first?.kw === 'def' && first.at === s.start) {
        const m = /^def\s+(test_\w*[?!]?)/.exec(first.head);
        if (!m) return [];
        const state = classStates.get(classKey(at.suitePath));
        const nonPublic = !!state && (state.testVisibility.get(m[1]!) ?? (state.visibility !== 'public' || state.nonPublic.has(m[1]!)));
        declared.push({ s, body: first, name: m[1]! });
        return [{ kind: 'test', name: m[1]!, mods: nonPublic ? ['skip'] : [], body: first }];
      }
      if (first?.kw === 'class' && first.at === s.start) {
        const header = rubyClassHeader(first.head);
        if (!header) return [];
        classStates.set(classKey([...at.suitePath, header.name]), rubyClassState(first));
        const mods = /Test$/.test(header.name) && !TEST_BASE.test(header.parent) ? ['skip'] : [];
        return [{ kind: 'suite', name: header.name, mods, body: first }];
      }
      const classState = classStates.get(classKey(at.suitePath));
      if (classState && first?.kw !== 'def' && first?.kw !== 'class') {
        const visibility = /^\s*(private|protected|public)\b/.exec(s.mask)?.[1] as RubyClassState['visibility'] | undefined;
        if (visibility) {
          const rest = s.mask.slice(visibility.length);
          const names = [...rest.matchAll(/:([A-Za-z_]\w*[?!]?)/g)].map((x) => x[1]!);
          if (names.length) {
            for (const name of names) {
              if (visibility === 'public') classState.nonPublic.delete(name);
              else classState.nonPublic.add(name);
            }
          } else classState.visibility = visibility;
          return [];
        }
      }
      const link = calls(flat(s), 'ruby').links[0];
      if (!link) return [];
      const word = link.name.replace(/^(?:::)?RSpec\./, '');
      const body = bodyBlock(s);
      const { desc, mods } = metadata(link.args);
      if (Object.hasOwn(SUITES, word)) {
        if (!body) return [];
        return [{ kind: 'suite', name: describe(desc) || '(anonymous)', mods: [...SUITES[word]!, ...mods], body }];
      }
      if (INCLUDES.has(word) && link.args[0]) {
        const name = `behaves like ${describe([link.args[0]])}`;
        return [{ kind: 'test', name, mods: [], body: body ?? emptyBlock(s) }];
      }
      if (!Object.hasOwn(TESTS, word)) return [];
      const hasDesc = desc.length > 0 && /^["'%]/.test(desc[0]!.mask.trim());
      // `it` alone is Ruby 3.4's block parameter. `skip "why"` and `pending "why"` without a block
      // mark the test or hook they're in, so only an example with a block is a test of its own.
      if (!body && (!hasDesc || word === 'skip' || word === 'pending' || word === 'focus')) return [];
      if (word === 'test' && !hasDesc) return [];
      let name: string;
      if (word === 'its') name = `its(${norm(textOf(link.args[0]))})`;
      else if (desc.length) name = describe(desc);
      else name = (body ? src.code.slice(body.open + 1, body.close) : '').replace(/\s+/g, ' ').trim().slice(0, 100) || '(empty)';
      const found: Found = { kind: 'test', name, mods: [...TESTS[word]!, ...mods, ...(body ? [] : ['todo'])], body: body ?? emptyBlock(s) };
      if (body) declared.push({ s, body, name });
      return [found];
    },

    checks(s, at) {
      const tc = at.test!;
      const whole = wordLists(flat(s));
      const { e: core, modifier } = withoutModifier(whole);
      // `do_thing rescue nil` hides any error; `x = parse(y) rescue nil` keeps a value to check.
      if (modifier === 'rescue' && !ASSIGN.test(core.mask)) tc.swallowingTry.push(s.line);
      // `skip "why" if cond`
      if ((modifier === 'if' || modifier === 'unless') && /^\s*(skip|skip_until|omit|omit_if|omit_unless|pend|pend_if|pend_unless)\b(?![?!:=.])/.test(core.mask)) {
        tc.modifiers.push('skipIf');
        return [];
      }
      // `flunk "x" if cond` and `raise "x" unless cond` assert something about cond.
      if (fails(core)) {
        if (modifier === 'if' || modifier === 'unless') {
          const k = topWord(whole.mask, 1, modifier);
          return cond(sliceEx(whole, k + modifier.length), modifier === 'if');
        }
        return [];
      }
      const out: Check[] = [];
      // if cond\n flunk\n end
      for (const b of openers(s)) {
        if ((b.kw === 'if' || b.kw === 'unless') && b.body.some((x) => fails(x))) {
          const kw = /^.*?\b(if|unless)\b/s.exec(b.head);
          if (!kw) continue;
          const head = sliceEx({ code: b.headCode, mask: b.head }, kw[0].length);
          const then = /\bthen\s*$/.exec(head.mask);
          out.push(...cond(then ? sliceEx(head, 0, then.index) : head, b.kw === 'if'));
        }
      }
      let e = core;
      const assign = ASSIGN.exec(e.mask);
      if (assign) e = sliceEx(e, assign[0].length);
      const done = (cs: Check[] | null) => [...out, ...(cs ?? []).map((c) => ({ ...c, args: withHeredocs(s, c.args) }))];
      const x = expectation(e);
      if (x) return done(eachArg(x).flatMap((y) => rspecCheck(y) ?? []));
      const { links } = calls(e, 'ruby');
      const head = links[0];
      if (!head) return out;
      if (/^(assert|refute)(_\w+)?$/.test(head.name)) return done(minitestCheck(head.name, head.args, head.block));
      const mock = mockCheck(links);
      if (mock) return done([mock]);
      // RuboCop's `expect_offense(src)` and a project's own `expect_*` helpers. RuboCop's pin the
      // whole report; how much a project's helper checks is unknown.
      if (/^expect_\w+$/.test(head.name) && head.name !== 'expect_any_instance_of' && links.length === 1 && (head.args[0] || head.block)) {
        const exact = /^expect_(offense|no_offenses|correction|no_corrections)$/.test(head.name);
        // The source is usually a heredoc: it goes in the arguments, where its text is filled in.
        const first = head.args[0] ? textOf(head.args[0]) : head.block!.code;
        const subject = /^<</.test(first) ? head.name : first;
        const args = head.args.slice(/^<</.test(first) ? 0 : 1).map((x) => x.code).join(',');
        return done([check(subject, head.name.slice('expect_'.length), args, exact ? 2 : 1)]);
      }
      // Spec style: the subject is the call before `must_*`, or the receiver of `x.must_*`.
      const i = links.findIndex((l) => /(^|\.)(must|wont)_\w+$/.test(l.name));
      if (i >= 0) {
        const l = links[i]!;
        const dot = l.name.lastIndexOf('.');
        let subject: string;
        if (dot >= 0) subject = l.name.slice(0, dot);
        else {
          const prev = links[i - 1];
          if (!prev || !/^(_|value|expect)$/.test(prev.name)) return out;
          subject = prev.block ? prev.block.code : textOf(prev.args[0]);
        }
        return done(specCheck(subject, l.name.slice(dot + 1), l.args));
      }
      return out;
    },

    skip(s) {
      const { e, modifier } = withoutModifier(flat(s));
      if (SKIP_RAISE.test(e.mask)) return 'skip';
      const m = /^\s*(skip|skip_until|pending|omit|omit_if|omit_unless|pend|pend_if|pend_unless)\b(?![?!:=.])/.exec(e.mask);
      if (!m) return null;
      if (m[1] === 'pending') return 'fails';
      if (/^(?:omit_|pend_)/.test(m[1]!) || modifier === 'if' || modifier === 'unless') return 'skipIf';
      return 'skip';
    },

    swallows: swallowsIn,

    returns(s) {
      if (/^\s*(return|next)\b(?![?!:])/.test(s.mask)) return true;
      if (/^\s*raise\b/.test(s.mask) && !SKIP_RAISE.test(s.mask)) return true;
      const b = openers(s)[0];
      return !!b && b.at === s.start && (b.kw === 'if' || b.kw === 'unless') && b.body.some((x) => /^\s*(return|next)\b(?![?!:])/.test(x.mask)) && !b.body.some((x) => fails(x));
    },

    isHelper(s) {
      return openers(s)[0]?.kw === 'def' || /^\s*(define_method|define_singleton_method)\b/.test(s.mask) || /^\s*[@$]?\w+\s*=\s*(lambda|proc|->|Proc\.new)/.test(s.mask);
    },
  };
}

export function analyzeRubyTestFile(_file: string, text: string): TestFileModel {
  const src = readEndSource(text, 'ruby');
  const declared: Array<{ s: Stmt; body: EBlock; name: string }> = [];
  const model = buildModel(src, makeReader(src, declared));
  rescueOnTest(model.tests, declared, swallowsIn);
  return model;
}

/** `it "x" do ... rescue ... end` and `def test_x ... rescue ... end`: a rescue on the test itself. */
export function rescueOnTest(tests: TestCase[], declared: Array<{ s: Stmt; body: EBlock; name: string }>, swallows: (s: Stmt, b: Block) => boolean) {
  for (const d of declared) {
    const clauses = clausesOf(d.s, d.body).filter((b) => b !== d.body && swallows(d.s, b));
    if (!clauses.length) continue;
    const t = tests.find((x) => x.line === d.s.line && x.name === d.name);
    if (t) t.swallowingTry.push(...clauses.map((b) => b.line));
  }
}

/**
 * The code a Ruby test file tests: `spec/models/user_spec.rb` tests `app/models/user.rb` or
 * `lib/user.rb`; `test/foo/bar_test.rb` tests `lib/foo/bar.rb`.
 */
export function rubySubjects(testPath: string): string[] {
  const m = /^(.*?)(?:^|\/)(spec|test)\/(.*?)([^/]+?)(?:_spec|_test)\.rb$/.exec(testPath) ?? /^(.*?)(?:^|\/)(test)\/(.*?)test_([^/]+)\.rb$/.exec(testPath);
  if (!m) {
    const same = /^(.*?)([^/]+?)_(?:spec|test)\.rb$/.exec(testPath);
    return same ? [`${same[1]}${same[2]}.rb`] : [];
  }
  const root = m[1] ? `${m[1]}/` : '';
  const dir = m[3]!;
  const base = m[4]!;
  const out = [`${root}app/${dir}${base}.rb`, `${root}lib/${dir}${base}.rb`, `${root}lib/${base}.rb`];
  if (dir.startsWith('lib/')) out.push(`${root}${dir}${base}.rb`);
  if (dir.startsWith('app/')) out.push(`${root}${dir}${base}.rb`);
  return [...new Set(out)];
}

// ------------------------------------------------------------------ suppressions

const COPS = /#\s*rubocop\s*:\s*(?:disable|todo)\s+([^#\n]*)/;
const copList = (text: string) => text.split(',').map((c) => c.trim().split(/\s+/)[0]!).filter(Boolean);

const disableToEndCache = new WeakMap<string[], Uint8Array>();
const nocovPrefixCache = new WeakMap<string[], Uint32Array>();

/** Computes which own-line disable directives have no matching enable later in one reverse pass. */
function disabledToEndFlags(lines: string[]): Uint8Array {
  const cached = disableToEndCache.get(lines);
  if (cached) return cached;
  const flags = new Uint8Array(lines.length);
  const enabled = new Set<string>();
  let allEnabled = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (/^\s*#/.test(line)) {
      const cops = copList(COPS.exec(line)?.[1] ?? '');
      if (cops.length && !cops.every((c) => SIGIL_COP.test(c)) && !allEnabled && !cops.some((c) => enabled.has(c))) flags[i] = 1;
      const m = /#\s*rubocop\s*:\s*enable\s+([^#\n]*)/.exec(line);
      if (m) {
        const next = copList(m[1]!);
        if (next.includes('all')) allEnabled = true;
        for (const cop of next) enabled.add(cop);
      }
    }
  }
  disableToEndCache.set(lines, flags);
  return flags;
}

/** An own-line `# rubocop:disable X` with no later `# rubocop:enable X`: X is off to the end of the file. */
function disabledToEnd(lines: string[], i: number): boolean {
  return !!disabledToEndFlags(lines)[i];
}

/** `:nocov:` comes in pairs; the first of each pair starts the hidden region. */
function opensRegion(lines: string[], i: number): boolean {
  let prefix = nocovPrefixCache.get(lines);
  if (!prefix) {
    prefix = new Uint32Array(lines.length);
    let n = 0;
    for (let j = 0; j < lines.length; j++) {
      if (/#\s*:nocov:/.test(lines[j]!)) n++;
      prefix[j] = n;
    }
    nocovPrefixCache.set(lines, prefix);
  }
  return !!(prefix[i]! & 1);
}

const SIGIL_COP = /^Sorbet\/\w*Sigil$/;
const SIGIL_ON = /^\s*#\s*typed:\s*(true|strict|strong)\b/m;

export const RUBY_SUPPRESSIONS: SuppressPattern[] = [
  { rule: 'suppress/lint', re: /#\s*rubocop\s*:\s*(?:disable|todo)\s+(?:[\w/]+\s*,\s*)*all\b/, label: '# rubocop:disable all', severity: 'error', hint: 'Remove the blanket disable and fix what RuboCop reports.' },
  { rule: 'suppress/lint', re: COPS, when: disabledToEnd, label: '# rubocop:disable (to the end of the file)', severity: 'error', hint: 'Fix what RuboCop reports, or add a matching # rubocop:enable right after the code that needs the exception.' },
  { rule: 'suppress/lint', re: /#\s*rubocop\s*:\s*disable\b/, label: '# rubocop:disable', hint: 'Remove the directive and fix what RuboCop reports.' },
  { rule: 'suppress/lint', re: /#\s*rubocop\s*:\s*todo\b/, label: '# rubocop:todo', hint: 'Remove the directive and fix what RuboCop reports.' },
  { rule: 'suppress/lint', re: /#\s*standard\s*:\s*disable\b/, label: '# standard:disable', hint: 'Remove the directive and fix what Standard reports.' },
  { rule: 'suppress/coverage', re: /#\s*:nocov:/, when: opensRegion, label: '# :nocov:', hint: 'Test the code instead of hiding it from SimpleCov.' },
  { rule: 'suppress/type-check', re: /^\s*#\s*typed:\s*(?:false|ignore)\b/, when: (_lines, _i, before) => !!before && SIGIL_ON.test(before), label: 'Sorbet sigil lowered to # typed: false', severity: 'error', hint: 'Restore the stricter sigil and fix the type errors in the file.' },
  { rule: 'suppress/type-check', re: /\bT\.unsafe\(/, code: true, label: 'T.unsafe', hint: 'Fix the type instead of hiding it from Sorbet.' },
  { rule: 'suppress/type-check', re: /#\s*steep:ignore\b/, label: '# steep:ignore', hint: 'Remove the comment and fix the type error.' },
];

import type { Strength, TestFileModel } from '../testModel.js';
import { buildModel, check, conditionChecks, symmetric, type Check, type Found, type Reader } from './build.js';
import { calls, flat, openers, readEndSource, stringValue, type EBlock } from './endSource.js';
import type { SuppressPattern } from './index.js';
import { norm, sliceEx, walk, type Block, type Ex, type Stmt } from './source.js';
import { orient, rescueOnTest } from './ruby.js';

/**
 * ExUnit tests: `defmodule XTest do use ExUnit.Case`, `describe`, `test "name" do`, the one-line
 * `test "name", do: expr`, `doctest Mod`, and `@tag`, `@describetag` and `@moduletag` skips.
 * Assertions are `assert`/`refute` on a comparison, a pattern match or a predicate, and the
 * `assert_raise`, `assert_receive` and `assert_in_delta` families.
 */

/** A value written out in the test, which is the expected side of an equality. */
const exValue = (text: string) => /^(:|"|'|~|\[|\{|%|<<|-?\d)/.test(text.trim()) || /^(nil|true|false)$/.test(norm(text));

const TEST_WORDS = new Set(['test', 'property', 'feature']);

/** `@tag :skip`, `@tag skip: "why"`: the modifiers a tag gives. */
function tagMods(code: string): string[] {
  const m = /^@(?:tag|describetag|moduletag)\b\s*\(?\s*([^]*)$/.exec(code.trim());
  if (!m) return [];
  const v = m[1]!;
  // The same tag can be written as an atom, a quoted atom/string key, a keyword/map pair, or a
  // tuple in a list. Scan each candidate once and inspect only its immediate value; this avoids
  // repeatedly searching a long tag expression while preserving false/nil as non-skips.
  const token = /(?<![\w?!])(?::skip|skip|:"skip"|:'skip'|"skip"|'skip')(?![\w?!])/g;
  const scalar = (from: number): string => {
    let k = from;
    while (k < v.length && /\s/.test(v[k]!)) k++;
    let end = k;
    let depth = 0;
    while (end < v.length) {
      const ch = v[end]!;
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (ch === ',' || ch === ']' || ch === '}')) break;
      end++;
    }
    return v.slice(k, end).trim();
  };
  token.lastIndex = 0;
  for (let hit = token.exec(v); hit; hit = token.exec(v)) {
    let k = hit.index + hit[0].length;
    while (k < v.length && /\s/.test(v[k]!)) k++;
    const raw = hit[0]!;
    const before = hit.index > 0 ? v.slice(0, hit.index).trimEnd().at(-1) : undefined;
    const quotedKey = raw.startsWith('"') || raw.startsWith("'");
    const atom = raw.startsWith(':');
    // A string value such as `reason: "skip"` is not the skip tag. Quoted keys are handled only
    // when followed by a key/value separator; quoted atoms (`:"skip"`) remain valid bare tags.
    if (raw === 'skip' && (v[hit.index - 1] === '"' || v[hit.index - 1] === "'")) continue;
    if (v.startsWith('=>', k)) k += 2;
    else if (v[k] === ':') k++;
    else if (v[k] === ',') {
      // `{:skip, false}` is a tuple value. A bare `:skip` outside a tuple has no value.
      if (!atom || (before !== '{' && before !== '[' && before !== ',')) continue;
      const value = scalar(k + 1);
      if (/^(?:false|nil)$/.test(norm(value))) continue;
      return ['skip'];
    } else {
      // A keyword/string candidate must have a value separator. A bare atom is a tag only when it
      // starts the tag expression (possibly inside parentheses), not when it is a value after `:`
      // or `=` such as `reason: :skip`.
      if (quotedKey || !atom || (before !== undefined && before !== '(')) continue;
      return ['skip'];
    }
    const value = scalar(k);
    if (!/^(?:false|nil)$/.test(norm(value))) return ['skip'];
  }
  return [];
}

/** Modifiers from the `@describetag` or `@moduletag` lines directly in a block. */
const blockTags = (b: Block, attr: string): string[] => b.body.filter((x) => x.mask.trimStart().startsWith(`@${attr}`) && /^@\w+\b/.exec(x.mask.trim())?.[0] === `@${attr}`).flatMap((x) => tagMods(x.code));

/** A block standing for the given statements, for a test with no `do ... end` of its own. */
function syntheticBlock(s: Stmt, from: number, body: Stmt[]): EBlock {
  return { open: from - 1, close: s.end, line: s.line, head: s.mask, headCode: s.code, body, kw: '', at: s.end, endAt: s.end, groupAt: s.end };
}

/** The statement after `do:` in `test "x", do: expr`. */
function keywordBody(s: Stmt): Stmt | null {
  const m = flat(s).mask;
  let depth = 0;
  for (let k = 0; k < m.length; k++) {
    const ch = m[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && m.startsWith('do:', k) && !/\w/.test(m[k - 1] ?? '')) {
      let from = k + 3;
      while (from < m.length && /\s/.test(m[from]!)) from++;
      const start = s.start + from;
      const before = s.code.slice(0, from);
      const line = s.line + (before.match(/\n/g)?.length ?? 0);
      return { start, end: s.end, line, endLine: s.endLine, code: s.code.slice(from), mask: s.mask.slice(from), lead: '', blocks: s.blocks.filter((b) => (b as EBlock).at >= start) };
    }
  }
  return null;
}

// ------------------------------------------------------------------ conditions

/**
 * The condition with Elixir's operators made readable by the shared condition reader: `and`/`or`
 * as `&&`/`||`, a leading `not` as `!`, and `|>`, `<>`, `~>`, `<~` blanked so their `<` and `>` are
 * not read as comparisons.
 */
function shared(e: Ex): Ex {
  const c = e.code.split('');
  const m = e.mask.split('');
  const put = (k: number, text: string) => {
    for (let i = 0; i < text.length; i++) {
      c[k + i] = text[i]!;
      m[k + i] = text[i]!;
    }
  };
  for (const op of ['|>', '<>', '~>', '<~', '<<~', '~>>']) {
    for (let k = e.mask.indexOf(op); k >= 0; k = e.mask.indexOf(op, k + op.length)) put(k, ' '.repeat(op.length));
  }
  const word = /(?<![\w.:@])(and|or|not)(?![\w?!:])/g;
  for (let w = word.exec(e.mask); w; w = word.exec(e.mask)) {
    if (w[1] === 'not' && /^\s+in\b/.test(e.mask.slice(w.index + 3))) continue;
    put(w.index, w[1] === 'and' ? '&& ' : w[1] === 'or' ? '||' : '!  ');
  }
  return { code: c.join(''), mask: m.join('') };
}

/** Index of a top-level `=` that is a match, not part of another operator, or -1. */
function matchAt(mask: string): number {
  let depth = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '=' && !'=<>!~\\'.includes(mask[k - 1] ?? '') && !'=~>'.includes(mask[k + 1] ?? '')) return k;
  }
  return -1;
}

/** Index of a top-level operator or word, or -1. */
function topAt(mask: string, op: string, word = false): number {
  let depth = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && mask.startsWith(op, k) && (!word || (!/\w/.test(mask[k - 1] ?? '') && !/[\w?!:]/.test(mask[k + op.length] ?? '')))) return k;
  }
  return -1;
}

/**
 * How much a pattern pins down: one with only literals and pinned (`^x`) values is exact; one that
 * binds variables, ignores parts with `_`, or matches a map or struct on some keys is loose; a lone
 * variable matches anything.
 */
export function patternStrength(e: Ex): Strength {
  const m = e.mask.trim();
  if (/^[a-z_]\w*$/.test(m)) return 0;
  if (/%[\w.]*\{/.test(m)) return 1;
  const ids = m.replace(/\^\s*[a-z_]\w*/g, ' ').match(/(?<![\w:.@?])[a-z_]\w*(?![\w?!:(])/g) ?? [];
  if (ids.some((id) => !/^(nil|true|false|when|in)$/.test(id))) return 1;
  return 2;
}

const PREDICATES: Record<string, [string, Strength, 'first' | 'second']> = {
  is_nil: ['nil', 2, 'first'],
  'Enum.empty?': ['empty', 2, 'first'],
  'Enum.member?': ['include', 1, 'first'],
  'MapSet.member?': ['include', 1, 'first'],
  'Map.has_key?': ['include', 1, 'first'],
  'Keyword.has_key?': ['include', 1, 'first'],
  'String.contains?': ['include', 1, 'first'],
  'String.starts_with?': ['start_with', 1, 'first'],
  'String.ends_with?': ['end_with', 1, 'first'],
  'Regex.match?': ['match', 2, 'second'],
  'Enum.all?': ['all', 1, 'first'],
  'Enum.any?': ['any', 1, 'first'],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(PREDICATES, null);

/** Calls and operators in a condition that compare values. */
function exPredicate(code: string, mask: string): Check | null {
  const e: Ex = { code, mask };
  const eq = matchAt(mask);
  if (eq > 0) {
    const pattern = sliceEx(e, 0, eq);
    const value = sliceEx(e, eq + 1);
    return check(value.code, 'pattern', pattern.code, patternStrength(pattern));
  }
  const tilde = topAt(mask, '=~');
  if (tilde > 0) {
    const right = sliceEx(e, tilde + 2);
    return check(code.slice(0, tilde), 'match', right.code, /^~[rR]/.test(right.code) ? 2 : 1);
  }
  const notIn = topAt(mask, 'not in', true);
  if (notIn > 0) return check(code.slice(0, notIn), 'include', code.slice(notIn + 6), 1, { negated: true });
  const inAt = topAt(mask, 'in', true);
  if (inAt > 0) return check(code.slice(0, inAt), 'include', code.slice(inAt + 2), 1);
  const link = calls(e, 'elixir').links[0];
  if (!link || !link.paren) return null;
  const a = link.args;
  if (link.name === 'match?' && a.length === 2) return check(a[1]!.code, 'pattern', a[0]!.code, patternStrength(a[0]!));
  if (/^is_(atom|binary|bitstring|boolean|float|function|integer|list|map|number|pid|port|reference|tuple|struct|exception)$/.test(link.name) && a[0]) {
    return check(a[0].code, 'kind_of', link.name.slice(3), 1);
  }
  const spec = PREDICATES[link.name];
  if (!spec || !a[0]) return null;
  const [matcher, strength, side] = spec;
  const subject = side === 'first' ? a[0] : a[1];
  const other = side === 'first' ? a[1] : a[0];
  if (!subject) return null;
  return check(subject.code, matcher, other?.code ?? '', strength);
}

/** A condition that must hold (or must not, with `negated`). */
function cond(e: Ex | undefined, negated = false): Check[] {
  if (!e) return [];
  const x = shared(e);
  return conditionChecks(x.code, x.mask, negated, exPredicate).map((c) => orient(c, exValue));
}

// ------------------------------------------------------------------ assertions

/** The checks of one `assert`-family call. */
function assertion(name: string, args: Ex[]): Check[] {
  const a = (i: number) => args[i]?.code.trim() ?? '';
  const negated = name.startsWith('refute');
  switch (name) {
    case 'assert':
    case 'refute':
      return cond(args[0], negated);
    case 'assert_raise': {
      const fn = args[args.length - 1];
      const body = fn ? fn.code.trim().replace(/^fn\s*(\(\s*\))?\s*->/, '').replace(/\bend$/, '') : '';
      const message = args.length >= 3 ? a(1) : '';
      return [check(body, 'raise_error', [a(0), message].filter(Boolean).join(','), message ? 2 : 1)];
    }
    case 'assert_receive':
    case 'assert_received':
    case 'refute_receive':
    case 'refute_received': {
      const pattern = args[0];
      if (!pattern) return [];
      const tag = /^\{\s*(:\w+|"[^"]*")/.exec(pattern.code.trim())?.[1] ?? pattern.code;
      // Read like a match: `{:saved, 12}` pins the message, `{:saved, _}` takes any value there.
      const strength: Strength = negated ? 1 : patternStrength(pattern);
      return [check(tag, 'receive', pattern.code, strength, { negated })];
    }
    case 'assert_in_delta':
    case 'refute_in_delta': {
      const [subject, expected] = symmetric(a(0), a(1));
      return [check(subject, 'in_delta', `${expected},${a(2)}`, 1, { negated })];
    }
  }
  // A project's own assertion helper (`assert_file`, `assert_html`): it checks something, how much is unknown.
  if (/^(assert|refute)_\w+$/.test(name) && args[0]) return [check(a(0), name.replace(/^(assert|refute)_/, ''), args.slice(1).map((x) => x.code).join(','), 1, { negated })];
  return [];
}

// ------------------------------------------------------------------ reader

/** A `try` clause that catches errors and then neither fails nor reraises. */
function swallowsIn(s: Stmt, b: Block): boolean {
  const eb = b as EBlock;
  if (eb.kw !== 'rescue' && eb.kw !== 'catch') return false;
  // `result = try do ... rescue ... end` keeps a value to check.
  if (/^[a-z_]\w*\s*=(?![=~>])/.test(s.mask.trim())) return false;
  const text = [...walk(b.body)].map((x) => x.mask).join('\n');
  return !/\b(raise|reraise|flunk|throw|exit|send)\b|\b(assert|refute)\w*/.test(text);
}

/** Strips a clause head (`{:ok, v} ->`) from a statement inside `case`, `fn`, `rescue` and the like. */
function clauseBody(e: Ex): Ex {
  const k = topAt(e.mask, '->');
  return k >= 0 ? sliceEx(e, k + 2) : e;
}

function makeReader(tags: Map<Stmt, string[]>, declared: Array<{ s: Stmt; body: EBlock; name: string }>): Reader {
  return {
    declares(s, at) {
      if (at.test) return [];
      const whole = flat(s);
      const link = calls(whole, 'elixir').links[0];
      if (!link) return [];
      const body = openers(s).find((b) => b.kw === 'do');
      if (link.name === 'defmodule') {
        if (!body || !link.args[0]) return [];
        return [{ kind: 'suite', name: norm(link.args[0].code), mods: blockTags(body, 'moduletag'), body }];
      }
      if (link.name === 'describe') {
        const name = link.args[0] ? (stringValue(link.args[0].code) ?? norm(link.args[0].code)) : '';
        if (!body || !name) return [];
        return [{ kind: 'suite', name, mods: blockTags(body, 'describetag'), body }];
      }
      if (link.name === 'doctest' || link.name === 'doctest_file') {
        if (!link.args[0]) return [];
        return [{ kind: 'test', name: `${link.name} ${norm(link.args[0].code)}`, mods: [], body: syntheticBlock(s, s.start, [s]) }];
      }
      if (!TEST_WORDS.has(link.name)) return [];
      const first = link.args[0];
      const name = first ? stringValue(first.code) : null;
      if (name === null) return [];
      const mods = tags.get(s) ?? [];
      if (body) {
        declared.push({ s, body, name });
        return [{ kind: 'test', name, mods, body }];
      }
      const one = keywordBody(s);
      if (one) return [{ kind: 'test', name, mods, body: syntheticBlock(s, one.start, [one]) }];
      // `test "name"` with no body is a test still to write.
      return [{ kind: 'test', name, mods: [...mods, 'todo'], body: syntheticBlock(s, s.end, []) }];
    },

    checks(s) {
      const e = clauseBody(flat(s));
      const link = calls(e, 'elixir').links[0];
      if (!link) return [];
      if (link.name === 'doctest' || link.name === 'doctest_file') {
        // Every example in the docs is checked; `except:` and `only:` leave some out.
        const partial = link.args.slice(1).some((x) => /^(except|only):/.test(x.mask.trim()));
        return [check(link.args[0]?.code ?? '', 'doctest', link.args.slice(1).map((x) => x.code).join(','), partial ? 1 : 2)];
      }
      if (!/^(assert|refute)(_\w+)?$/.test(link.name)) return [];
      return assertion(link.name, link.args);
    },

    swallows: swallowsIn,

    isHelper(s) {
      return /^\s*(def|defp|defmacro|defmacrop)\b/.test(s.mask);
    },
  };
}

/** The `@tag` modifiers that apply to each test: the tags written since the previous test. */
function testTags(body: Stmt[], out: Map<Stmt, string[]>) {
  let pending: string[] = [];
  for (const s of body) {
    const t = s.mask.trim();
    if (/^@tag\b/.test(t)) pending.push(...tagMods(s.code));
    else if (/^(test|property|feature)\b(?![?!:])/.test(t)) {
      out.set(s, pending);
      pending = [];
    }
    for (const b of s.blocks) testTags(b.body, out);
  }
}

export function analyzeElixirTestFile(_file: string, text: string): TestFileModel {
  const src = readEndSource(text, 'elixir');
  const tags = new Map<Stmt, string[]>();
  testTags(src.body, tags);
  const declared: Array<{ s: Stmt; body: EBlock; name: string }> = [];
  const model = buildModel(src, makeReader(tags, declared));
  rescueOnTest(model.tests, declared, swallowsIn);
  return model;
}

/** `test/foo/bar_test.exs` tests `lib/foo/bar.ex`; in an umbrella, under the same app. */
export function elixirSubjects(testPath: string): string[] {
  const m = /^(.*?)(?:^|\/)test\/(.*?)([^/]+)_test\.exs$/.exec(testPath);
  if (!m) return [];
  const root = m[1] ? `${m[1]}/` : '';
  return [`${root}lib/${m[2]}${m[3]}.ex`];
}

export const ELIXIR_SUPPRESSIONS: SuppressPattern[] = [
  { rule: 'suppress/lint', re: /#\s*credo:disable-for-this-file\b/, label: '# credo:disable-for-this-file', severity: 'error', hint: 'Remove the comment and fix what Credo reports in the file.' },
  { rule: 'suppress/lint', re: /#\s*credo:disable-for-(?:next-line|previous-line|lines:)/, label: '# credo:disable', hint: 'Remove the comment and fix what Credo reports.' },
  { rule: 'suppress/type-check', re: /@dialyzer[\s([{]*(?::no_\w+|:nowarn_function\b)/, code: true, label: '@dialyzer (warnings off)', hint: 'Remove the attribute and fix what Dialyzer reports.' },
  { rule: 'suppress/coverage', re: /#\s*coveralls-ignore-(?:start|next-line)\b/, label: '# coveralls-ignore', hint: 'Test the code instead of hiding it from coverage.' },
];

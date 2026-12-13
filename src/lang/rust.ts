import type { Strength, TestFileModel } from '../testModel.js';
import { buildModel, check, conditionChecks, FILE_SUITE, isLiteral, type Check, type Found, type Reader } from './build.js';
import { assertion, callsIn, methodCall, ordered, splitText, type Call } from './macros.js';
import { afterWord, argsOf, chain, matching, norm, quoted, raw, readSource, sliceEx, splitTop, trimEx, type Block, type Ex, type Lit, type Source, type Stmt, type Syntax } from './source.js';

/**
 * Rust tests: functions marked `#[test]`, `#[tokio::test]` and the like, `#[rstest]` with its
 * `#[case]` rows and `#[test_case]`, in `mod` blocks (the suites), including the
 * `#[cfg(test)] mod tests` that lives inside an ordinary source file. Assertions are the assert
 * macros (std, pretty_assertions, assert_matches, claims, approx), insta snapshots,
 * `#[should_panic]`, and `if cond { panic!(...) }`. `#[ignore]` skips a test; `#[cfg(...)]` and
 * `#[cfg_attr(..., ignore)]` make it conditional.
 */

/** A character literal (`'a'`, `'\n'`, `'\u{1F600}'`), told apart from a lifetime or a label (`'a`, `'outer:`). */
function charLit(src: string, i: number): Lit | null {
  let j = i + 1;
  const c = src[j];
  if (c === undefined || c === '\n' || c === '\r' || c === "'") return null;
  if (c === '\\') {
    const e = src[j + 1];
    if (e === 'u' && src[j + 2] === '{') {
      const close = src.indexOf('}', j + 3);
      if (close < 0 || close - j > 10) return null;
      j = close + 1;
    } else if (e === 'x') j += 4;
    else j += 2;
  } else j += src.codePointAt(j)! > 0xffff ? 2 : 1;
  return src[j] === "'" ? { end: j + 1, from: i + 1, to: j } : null;
}

/** `r"..."`, `r#"..."#` and so on, with `at` on the `r`. */
function rawString(src: string, at: number): Lit | null {
  let j = at + 1;
  let hashes = 0;
  while (src[j] === '#') {
    hashes++;
    j++;
  }
  if (src[j] !== '"') return null;
  return raw(src, j + 1, `"${'#'.repeat(hashes)}`);
}

export const RUST_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  nestedComments: true,
  newlineEnds: false,
  literal(src, i) {
    const c = src[i];
    if (c === '"') return quoted(src, i, '"', true);
    if (c === "'") return charLit(src, i);
    if ((c === 'r' || c === 'b' || c === 'c') && !afterWord(src, i)) {
      if (c === 'r') return rawString(src, i);
      const next = src[i + 1];
      if (next === '"') return quoted(src, i, '"', true, i + 1);
      if (next === 'r') return rawString(src, i + 1);
      if (c === 'b' && next === "'") return charLit(src, i + 1);
    }
    return null;
  },
};

// ------------------------------------------------------------------ attributes

interface Attr {
  /** `test`, `tokio::test`, `cfg`, `case::name`. */
  name: string;
  /** What follows the name, such as `(feature = "x")` or `= "reason"`. */
  rest: Ex;
  /** `#![...]`, which applies to the enclosing module or file. */
  inner: boolean;
  /** Offset of the `#`. */
  at: number;
  text: string;
}

/** The attributes at `from`, up to the item they belong to. */
function attrsAt(src: Source, from: number, to: number): { attrs: Attr[]; rest: number } {
  const attrs: Attr[] = [];
  let k = from;
  for (;;) {
    while (k < to && /\s/.test(src.mask[k]!)) k++;
    if (src.mask[k] !== '#') break;
    let j = k + 1;
    const inner = src.mask[j] === '!';
    if (inner) j++;
    while (j < to && /\s/.test(src.mask[j]!)) j++;
    if (src.mask[j] !== '[') break;
    const close = matching(src.mask, j);
    if (close < 0 || close >= to) break;
    const body: Ex = sliceEx({ code: src.code, mask: src.mask }, j + 1, close);
    const name = /^[\w:]+/.exec(body.mask)?.[0] ?? '';
    attrs.push({ name: name.replace(/\s+/g, ''), rest: sliceEx(body, name.length), inner, at: k, text: src.code.slice(k, close + 1) });
    k = close + 1;
  }
  return { attrs, rest: k };
}

/** The text inside the parentheses that follow an attribute's name, or null. */
function parens(e: Ex): Ex | null {
  if (!e.mask.startsWith('(')) return null;
  const close = matching(e.mask, 0);
  return close < 0 ? null : sliceEx(e, 1, close);
}

const KNOWN_FALSE = /^(miri|tarpaulin|tarpaulin_include|coverage|coverage_nightly|fuzzing|kani|loom|doc|doctest|rustfmt|clippy)$/;

/** What a `cfg` predicate is during a plain `cargo test`: true, false, or null when it depends on the build. */
export function evalCfg(mask: string): boolean | null {
  const t = mask.trim();
  const m = /^(all|any|not)\s*\(/.exec(t);
  if (m) {
    const open = m[0].length - 1;
    if (matching(t, open) !== t.length - 1) return null;
    const inner = t.slice(open + 1, -1);
    const parts = splitTop(inner).map(([a, b]) => evalCfg(inner.slice(a, b)));
    if (m[1] === 'not') return parts.length === 1 && parts[0] !== null ? !parts[0] : null;
    if (m[1] === 'all') return parts.some((p) => p === false) ? false : parts.every((p) => p === true) ? true : null;
    return parts.some((p) => p === true) ? true : parts.length === 0 || parts.every((p) => p === false) ? false : null;
  }
  if (/^(test|debug_assertions)$/.test(t)) return true;
  if (KNOWN_FALSE.test(t)) return false;
  return null;
}

type CfgState = true | false | null;

function combineCfg(a: CfgState, b: CfgState): CfgState {
  if (a === false || b === false) return false;
  if (a === null || b === null) return null;
  return true;
}

/** Turns an attribute written inside cfg_attr into the same shape as a source attribute. */
function attrFromExpr(e: Ex): Attr | null {
  const name = /^[\w:]+/.exec(e.mask)?.[0] ?? '';
  if (!name) return null;
  return { name: name.replace(/\s+/g, ''), rest: sliceEx(e, name.length), inner: false, at: 0, text: e.code };
}

/**
 * skip, skipIf or nothing, from `#[ignore]`, `#[cfg(...)]` and recursively applied cfg_attr
 * attributes. `active` records whether an enclosing cfg_attr predicate is known to hold.
 */
function attrMods(attrs: Attr[], includeInner = false): string[] {
  const mods: string[] = [];
  const add = (m: 'skip' | 'skipIf') => {
    if (!mods.includes(m)) mods.push(m);
  };
  const visit = (a: Attr, active: CfgState): void => {
    if (a.inner && !includeInner) return;
    if (active === false) return;
    if (a.name === 'ignore') {
      add(active === true ? 'skip' : 'skipIf');
      return;
    }
    if (a.name === 'should_panic') {
      if (active === true) mods.push('fails');
      else add('skipIf');
      return;
    }
    if (a.name === 'cfg') {
      const p = parens(a.rest);
      if (p && (active !== true || evalCfg(p.mask) !== true)) add('skipIf');
      return;
    }
    if (a.name !== 'cfg_attr') return;
    const p = parens(a.rest);
    if (!p) return;
    const [pred, ...applied] = argsOf(p);
    if (!pred) return;
    const state = combineCfg(active, evalCfg(pred.mask));
    for (const x of applied) {
      const nested = attrFromExpr(x);
      if (nested) visit(nested, state);
    }
  };
  for (const a of attrs) visit(a, true);
  return mods;
}

/** Inner `#![cfg(...)]` attributes that may leave a whole file or module out of the build. */
function innerCfg(attrs: Attr[]): string[] {
  const relevant = attrs.filter((a) => a.inner && (a.name === 'cfg' || a.name === 'cfg_attr' || a.name === 'ignore'));
  return attrMods(relevant, true);
}

const TEST_ATTRS = new Set(['test', 'rstest', 'test_case', 'test_matrix', 'wasm_bindgen_test', 'quickcheck', 'proptest', 'gtest']);
const isTestAttr = (name: string) => TEST_ATTRS.has(name.split('::').pop() ?? name) && !/^(case|values)$/.test(name);

const FN = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+(?:r#)?(\w+)/;
const MOD = /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?mod\s+(?:r#)?(\w+)\s*$/;

// ------------------------------------------------------------------ literals and predicates

const R_NUM = /^-?(?:0x[\da-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?:[iu](?:8|16|32|64|128|size)|f32|f64)?$/;
const WRAPPERS = /^(?:Some|Ok|Err|Box::new|String::from|Vec::from|PathBuf::from|Path::new|Cow::Borrowed|Cow::from|Rc::new|Arc::new|OsStr::new|OsString::from)\((.*)\)$/s;

/** A value written out in full, such as `42u8`, `"x".to_string()`, `Some(3)` or `vec![1, 2]`. */
export function rustLiteral(text: string): boolean {
  const t = norm(text).replace(/^&+/, '');
  if (!t) return false;
  if (isLiteral(t) || R_NUM.test(t) || /^(?:true|false|None|\(\))$/.test(t)) return true;
  if (/^(?:b|c)?r(#*)"[^]*"\1$/.test(t) || /^(?:b|c)?"(?:[^"\\]|\\.)*"$/s.test(t) || /^b?'(?:[^'\\]|\\u\{[\da-fA-F]+\}|\\x[\da-fA-F]{2}|\\.)'$/.test(t)) return true;
  let m = /^(.*)\.(?:to_string|to_owned|into|to_vec|as_str|as_bytes|as_slice)\(\)$/s.exec(t);
  if (m) return rustLiteral(m[1]!);
  m = WRAPPERS.exec(t);
  if (m) return splitText(m[1]!).length === 1 && rustLiteral(m[1]!);
  m = /^(?:vec!)?\[(.*)\]$/s.exec(t) ?? /^\((.*,.*)\)$/s.exec(t);
  if (m) return splitText(m[1]!).every(rustLiteral);
  return false;
}

/** Hides turbofish generics (`parse::<i32>()`) so their angle brackets don't read as comparisons. */
function hideTurbofish(mask: string): string {
  const out = mask.split('');
  for (let i = 0; i + 2 < mask.length; i++) {
    if (mask[i] !== ':' || mask[i + 1] !== ':' || mask[i + 2] !== '<') continue;
    let depth = 1;
    let j = i + 3;
    for (; j < mask.length; j++) {
      if (mask[j] === '<') depth++;
      else if (mask[j] === '>') {
        depth--;
        if (depth === 0) break;
      }
    }
    if (j >= mask.length) break;
    for (let k = i + 2; k <= j; k++) out[k] = ' ';
    i = j;
  }
  return out.join('');
}

/** A pattern pins one value unless it has a wildcard, a rest, a binding, alternatives or a guard. */
export function patternStrength(mask: string): Strength {
  if (/(^|[^\w])_([^\w]|$)/.test(mask) || mask.includes('..') || /\bif\b/.test(mask) || /(^|[^|])\|([^|]|$)/.test(mask)) return 1;
  const re = /(?<![\w:.'])([a-z_][a-z0-9_]*)\b(?!\s*(?:::|\(|\{|!|:(?!:)))/g;
  for (const m of mask.matchAll(re)) {
    if (!/^(true|false|ref|mut|box)$/.test(m[1]!)) return 1;
  }
  return 2;
}

function matchesCheck(subject: Ex | undefined, pattern: Ex | undefined): Check | null {
  if (!subject || !pattern) return null;
  return check(subject.code, 'matches', pattern.code, patternStrength(pattern.mask));
}

const METHOD_STRENGTH: Record<string, Strength> = {
  is_none: 2, is_empty: 2, is_ok: 1, is_err: 1, is_some: 0, contains: 1, contains_key: 1, starts_with: 1, ends_with: 1,
  is_some_and: 1, is_ok_and: 1, is_err_and: 1, is_none_or: 1, is_nan: 1, is_finite: 1, exists: 1, is_file: 1, is_dir: 1,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(METHOD_STRENGTH, null);

/** Calls in a condition that check something: `matches!(x, P)`, `x.is_none()`, `s.contains("y")`. */
function rustPredicate(code: string, mask: string): Check | null {
  const e: Ex = { code, mask };
  const c = chain(e);
  if (c.links.length === 1 && c.end >= mask.trim().length && /^(?:std\.|core\.)?matches!$/.test(c.links[0]!.name)) return matchesCheck(c.links[0]!.args[0], c.links[0]!.args[1]);
  const m = methodCall(e);
  if (!m || !(m.name in METHOD_STRENGTH)) return null;
  return check(m.receiver.code, m.name, m.args.map((a) => a.code).join(','), METHOD_STRENGTH[m.name]!);
}

const cond = (e: Ex | undefined, negated = false): Check[] => (e ? conditionChecks(e.code, hideTurbofish(e.mask), negated, rustPredicate) : []);

const equality = (a: Ex | undefined, op: string, b: Ex | undefined): Check[] => (a && b ? [ordered(a.code, op, b.code, rustLiteral)] : []);

// ------------------------------------------------------------------ assertion macros

/** The matcher of insta's inline snapshots, so an updated one reads like a rewritten .snap file. */
export const INSTA_INLINE = 'insta_inline_snapshot';

function snapshotCheck(name: string, args: Ex[]): Check[] {
  const last = args.at(-1);
  const inline = !!last && last.mask.startsWith('@');
  const rest = inline ? args.slice(0, -1) : args;
  const named = rest.length >= 2 && /^(?:r#*)?"/.test(rest[0]!.mask);
  const value = named ? rest[1] : rest[0];
  if (inline) return [check(value?.code ?? '', INSTA_INLINE, last.code.slice(1), 2)];
  return [check(value?.code ?? '', name, named ? rest[0]!.code : '', 1)];
}

const OPS: Record<string, string> = { lt: '<', le: '<=', gt: '>', ge: '>=' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(OPS, null);

/** Checks one assertion macro makes, or null for a macro that isn't one. */
function macroChecks(call: Call): Check[] | null {
  const { name, args } = call;
  const [a, b] = args;
  if (/^(?:debug_assert|prop_assert|assert|ensure)$/.test(name)) return cond(a);
  if (/^(?:debug_|prop_)?assert_eq$|^assert_str_eq$|^assert_json_eq$/.test(name)) return equality(a, '==', b);
  if (/^(?:debug_|prop_)?assert_ne$/.test(name)) return equality(a, '!=', b);
  if (/^(?:debug_)?assert_matches$/.test(name)) {
    const c = matchesCheck(a, b);
    return c ? [c] : [];
  }
  const op = /^(?:debug_)?assert_(lt|le|gt|ge)$/.exec(name);
  if (op) return equality(a, OPS[op[1]!]!, b);
  if (/^assert_\w*snapshot$/.test(name)) return snapshotCheck(name, args);
  if (/^assert_(?:abs_diff_eq|relative_eq|ulps_eq|approx_eq|float_eq|f32_near|f64_near|float_absolute_eq|float_relative_eq|in_delta|in_epsilon)$/.test(name)) return [check(a?.code ?? '', 'approx', b?.code ?? '', 1)];
  // claims and similar crates
  const claim: Record<string, [string, Strength]> = { assert_ok: ['is_ok', 1], assert_err: ['is_err', 1], assert_some: ['is_some', 0], assert_none: ['is_none', 2], assert_pending: ['is_pending', 1], assert_ready: ['is_ready', 1] };
  if (name in claim) return [check(a?.code ?? '', claim[name]![0], '', claim[name]![1])];
  const eqClaim = /^assert_(ok|err|some|ready)_eq$/.exec(name);
  if (eqClaim) return a && b ? [{ ...ordered(a.code, '==', b.code, rustLiteral), matcher: `${eqClaim[1]}==` }] : [];
  if (/^(?:debug_|prop_)?assert_\w+$/.test(name)) return [check(a?.code ?? '', name, args.slice(1).map((x) => x.code).join(','), 1)];
  return null;
}

const MACRO = /(?<![\w.$'])((?:[A-Za-z_]\w*\s*::\s*)*)([A-Za-z_]\w*)\s*!\s*\(/g;
const isAssertMacro = (name: string) => /^(?:(?:debug_|prop_)?assert(?:_\w+)?|ensure)$/.test(name);

/** Statements that fail the test, so an `if` around one asserts the opposite of its condition. */
const FAIL = /^(?:(?:std|core)\s*::\s*)?(?:panic|unreachable)\s*!|^(?:anyhow\s*::\s*)?bail\s*!|^return\s+Err\b|^Err\s*\(|^assert\s*!\s*\(\s*false\s*[,)]|^(?:std\s*::\s*)?process\s*::\s*exit\s*\(/;
const failsIn = (b: Block | undefined) => !!b && b.body.some((s) => FAIL.test(s.mask));
const PASS_RETURN = /^return\s*(?:;|$|Ok\s*\()/;

/** The text before block `i` of a statement: from the statement's start, or from the previous block's `}`. */
function headOf(s: Stmt, i: number): Ex {
  const from = i === 0 ? 0 : s.blocks[i - 1]!.close + 1 - s.start;
  return sliceEx(s, from, s.blocks[i]!.open - s.start);
}

/** Offset of the `=` of a `let` at the top level of `mask` (not `==`, `=>`, `<=`, `>=` or `!=`), or -1. */
function assignAt(mask: string): number {
  let depth = 0;
  for (let k = 0; k < mask.length; k++) {
    const c = mask[k]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === '=' && depth === 0 && mask[k + 1] !== '=' && mask[k + 1] !== '>' && !'=!<>'.includes(mask[k - 1] ?? '')) return k;
  }
  return -1;
}

/** `let P = e` or `if let P = e`: the pattern and the value. */
function letParts(h: Ex, lead: RegExp): { pattern: Ex; value: Ex } | null {
  const m = lead.exec(h.mask);
  if (!m) return null;
  const body = sliceEx(h, m[0].length);
  const at = assignAt(body.mask);
  if (at < 0) return null;
  const value = sliceEx(body, at + 1);
  const v = /\belse\s*$/.exec(value.mask);
  return { pattern: sliceEx(body, 0, at), value: v ? sliceEx(value, 0, v.index) : value };
}

// ------------------------------------------------------------------ the reader

interface Extra {
  body: Block;
  checks: Array<{ line: number; check: Check; text: string }>;
}

function rowChecks(src: Source, attrs: Attr[]): Extra['checks'] {
  const out: Extra['checks'] = [];
  for (const a of attrs) {
    if (a.inner) continue;
    const line = src.lineAt(a.at);
    // #[case(1, 2)] and #[case::name(1, 2)] (rstest), #[test_case(1, 2 => 3 ; "name")]
    if (a.name === 'case' || a.name.startsWith('case::') || a.name === 'test_case' || a.name.endsWith('::test_case')) {
      const p = parens(a.rest);
      if (!p) continue;
      let name = a.name.startsWith('case::') ? a.name.slice(6) : '';
      const semi = splitTop(p.mask, ';');
      const values = semi.length > 1 ? sliceEx(p, semi[0]![0], semi[0]![1]) : p;
      if (!name && semi.length > 1) name = sliceEx(p, semi.at(-1)![0], semi.at(-1)![1]).code;
      if (!name) name = argsOf(values)[0]?.code ?? '';
      out.push({ line, check: check(`case ${name}`, 'case', p.code, 2), text: a.text });
    } else if (a.name === 'should_panic') {
      // #[should_panic], #[should_panic(expected = "...")] or #[should_panic = "..."]
      const p = parens(a.rest);
      const key = p ? /^expected\s*=/.exec(p.mask) : null;
      const expected = p && key ? sliceEx(p, key[0].length).code : a.rest.mask.startsWith('=') ? sliceEx(a.rest, 1).code : '';
      // An empty expected string means that any panic is accepted, not that the panic message is
      // exactly the empty string.
      const specific = expected !== '' && !/^(?:r#*)?""$/.test(norm(expected));
      out.push({ line, check: check('panic', 'should_panic', specific ? expected : '', specific ? 2 : 1), text: a.text });
    }
  }
  return out;
}

function makeReader(extras: Map<string, Extra>): Reader {
  return {
    declares(s, at) {
      if (at.test) return [];
      const out: Found[] = [];
      s.blocks.forEach((b, i) => {
        const from = i === 0 ? s.start : s.blocks[i - 1]!.close + 1;
        const { attrs, rest } = attrsAt(at.src, from, b.open);
        const item = at.src.mask.slice(rest, b.open).trim();
        const fn = FN.exec(item);
        if (fn && attrs.some((a) => !a.inner && isTestAttr(a.name))) {
          const name = fn[1]!;
          // Rust permits inner attributes at the start of a function body. They still apply to
          // the function, so read them before collecting its assertions.
          const bodyAttrs = attrsAt(at.src, b.open + 1, b.close).attrs;
          out.push({ kind: 'test', name, mods: [...new Set([...attrMods(attrs), ...attrMods(bodyAttrs, true)])], body: b });
          extras.set(`${at.src.lineAt(s.start)}\0${name}`, { body: b, checks: rowChecks(at.src, attrs) });
          return;
        }
        const mod = MOD.exec(item);
        if (mod) {
          const inner = attrsAt(at.src, b.open + 1, b.close).attrs;
          out.push({ kind: 'suite', name: mod[1]!, mods: [...new Set([...attrMods(attrs), ...innerCfg(inner)])], body: b });
        }
      });
      return out;
    },

    checks(s) {
      const out: Check[] = [];
      s.blocks.forEach((b, i) => {
        const h = headOf(s, i);
        // if cond { panic!(...) } asserts that cond is false.
        const ifm = /^(?:else\s+)?if\s+(?!let\b)/.exec(h.mask);
        if (ifm && failsIn(b)) out.push(...cond(sliceEx(h, ifm[0].length), true));
        // if let P = e { ... } else { panic!() } asserts that e matches P; with the panic first, that it doesn't.
        const iflet = letParts(h, /^(?:else\s+)?if\s+let\s+/);
        if (iflet) {
          const next = s.blocks[i + 1];
          if (next && /^else$/.test(headOf(s, i + 1).mask) && failsIn(next)) {
            const c = matchesCheck(iflet.value, iflet.pattern);
            if (c) out.push(c);
          } else if (failsIn(b)) out.push(check(iflet.value.code, 'matches', iflet.pattern.code, 1, { negated: true }));
        }
        // let P = e else { panic!() };
        if (i === 0 && /\belse$/.test(h.mask) && failsIn(b)) {
          const lt = letParts(h, /^let\s+/);
          const c = lt && matchesCheck(lt.value, lt.pattern);
          if (c) out.push(c);
        }
      });
      for (const call of callsIn(s, MACRO, isAssertMacro)) out.push(...(macroChecks(call) ?? []));
      const helper = helperCheck(s);
      if (helper) out.push(helper);
      return out;
    },

    returns(s) {
      if (PASS_RETURN.test(s.mask)) return true;
      const b = s.blocks[0];
      if (!b || failsIn(b) || !b.body.some((x) => PASS_RETURN.test(x.mask))) return false;
      const h = headOf(s, 0).mask;
      return /^if\b/.test(h) || (/^let\b/.test(h) && /\belse$/.test(h));
    },

    isHelper(s) {
      return /^(?:pub\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s/.test(s.mask) || /^let\s+(?:mut\s+)?\w+(?:\s*:[^=]+)?\s*=\s*(?:async\s+)?(?:move\s+)?\|/.test(s.mask);
    },

    fileMods(src) {
      return innerCfg(attrsAt(src, 0, src.mask.length).attrs);
    },
  };
}

/** Functions named for the check they make, such as serde_test's `assert_tokens` or a project's own `check_roundtrip`. */
const CHECKING_HELPER = /^(?:assert|check|verify|expect|ensure|validate)_\w+$/;

/** A statement that only calls a checking helper (`assert_tokens(&v, &[...]);`): it counts as the check the helper makes. */
function helperCheck(s: Stmt): Check | null {
  const e = trimEx(s);
  const c = chain(e);
  const head = c.links[0];
  if (c.links.length !== 1 || !head || !/^\s*;?\s*$/.test(e.mask.slice(c.end))) return null;
  const name = head.name.split('.').at(-1)!;
  if (!CHECKING_HELPER.test(name) || !e.mask.slice(0, c.end).trimEnd().endsWith(')')) return null;
  return check(head.args[0]?.code ?? '', `helper:${name}`, head.args.slice(1).map((a) => a.code).join(','), 1);
}

/** `let _ = std::panic::catch_unwind(...)`, or the result dropped: a panic in the test then passes. */
const SWALLOW = /^(?:let\s+_\w*\s*(?::[^=]*)?=\s*)?(?:(?:std\s*::\s*)?panic\s*::\s*)?catch_unwind\s*\(/;

function swallowLines(body: Block): number[] {
  const out: number[] = [];
  const visit = (stmts: Stmt[]) => {
    for (const s of stmts) {
      if (/^(?:pub\s+)?(?:async\s+)?fn\s/.test(s.mask)) continue;
      const m = SWALLOW.exec(s.mask);
      if (m && !/\bassert\w*\s*!/.test(s.mask)) {
        // `.unwrap()` on the result raises the panic again.
        const close = matching(s.mask, m[0].length - 1);
        const tail = close < 0 ? '' : s.mask.slice(close + 1);
        if (!/^\s*\.\s*(?:unwrap|expect)\s*\(/.test(tail)) out.push(s.line);
      }
      for (const b of s.blocks) visit(b.body);
    }
  };
  visit(body.body);
  return out;
}

export function analyzeRustTestFile(_file: string, text: string): TestFileModel {
  const src = readSource(text, RUST_SYNTAX);
  const extras = new Map<string, Extra>();
  const model = buildModel(src, makeReader(extras));
  for (const t of model.tests) {
    const x = extras.get(`${t.line}\0${t.name}`);
    if (!x) continue;
    t.assertions.unshift(...x.checks.map((c) => assertion(c.line, c.check, c.text)));
    t.swallowingTry.push(...swallowLines(x.body));
  }
  if (!model.suites.some((s) => s.key === FILE_SUITE)) model.suites.unshift({ key: FILE_SUITE, name: FILE_SUITE, suitePath: [], kind: 'suite', line: 1, endLine: src.lineAt(text.length), modifiers: [], assertions: [], bodyHash: '', swallowingTry: [], earlyReturns: [] });
  return model;
}

/**
 * What a Rust test file tests: `foo_test.rs` and `foo/tests.rs` test `foo.rs`; a source file with
 * its tests inside tests itself. Integration tests under tests/ test the whole crate.
 */
export function rustSubjects(p: string): string[] {
  if (/_tests?\.rs$/.test(p)) return [p.replace(/_tests?\.rs$/, '.rs')];
  if (/(^|\/)tests\.rs$/.test(p)) {
    const dir = p.replace(/\/?tests\.rs$/, '');
    return dir ? [`${dir}.rs`, `${dir}/mod.rs`] : [];
  }
  if (/(^|\/)tests\//.test(p)) return [];
  return [p];
}

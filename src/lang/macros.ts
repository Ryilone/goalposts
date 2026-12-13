import type { Assertion } from '../testModel.js';
import { comparison, symmetric, type Check } from './build.js';
import { argsOf, matching, norm, sliceEx, type Ex, type Stmt } from './source.js';

/**
 * Helpers for the Rust and C/C++ readers, whose assertions are macros (`assert_eq!(a, b)`,
 * `EXPECT_EQ(a, b)`) that can sit anywhere in a statement, not only at its start.
 */

export interface Call {
  /** The path before the name (`pretty_assertions::`), if any. */
  path: string;
  name: string;
  /** Offset of the call in the statement. */
  at: number;
  args: Ex[];
  argText: Ex;
  /** Offset just past the closing parenthesis. */
  end: number;
}

/**
 * Calls in a statement whose name `keep` accepts, outside the brace blocks the statement holds
 * (those are read as statements of their own). `re` must be global, end its match at the `(`, and
 * capture the path in group 1 and the name in group 2. A call inside another kept call's arguments
 * is not listed again.
 */
export function callsIn(s: Stmt, re: RegExp, keep: (name: string, path: string) => boolean): Call[] {
  const out: Call[] = [];
  const inBlock = (k: number) => s.blocks.some((b) => k >= b.open - s.start && k <= b.close - s.start);
  let after = 0;
  re.lastIndex = 0;
  for (let m = re.exec(s.mask); m; m = re.exec(s.mask)) {
    const at = m.index;
    if (at < after || inBlock(at) || !keep(m[2]!, m[1] ?? '')) continue;
    const open = at + m[0].length - 1;
    const close = matching(s.mask, open);
    // An unclosed call makes the rest of this statement ambiguous.  Continuing
    // would ask `matching` to scan the same suffix for every later macro name.
    // Stop once, and let the source reader's unreadable result fail closed.
    if (close < 0) break;
    const argText = sliceEx(s, open + 1, close);
    out.push({ path: m[1] ?? '', name: m[2]!, at, args: argsOf(argText), argText, end: close + 1 });
    after = close + 1;
    re.lastIndex = close + 1;
  }
  return out;
}

/** The call that ends an expression: `x.contains(y)` is `contains` on `x` with `[y]`. */
export function lastCall(e: Ex): { before: Ex; name: string; args: Ex[] } | null {
  const m = e.mask.trimEnd();
  if (!m.endsWith(')')) return null;
  let depth = 0;
  let open = -1;
  for (let k = m.length - 1; k >= 0; k--) {
    if (m[k] === ')') depth++;
    else if (m[k] === '(') {
      depth--;
      if (depth === 0) {
        open = k;
        break;
      }
    }
  }
  if (open < 0) return null;
  const id = /([A-Za-z_]\w*)\s*$/.exec(m.slice(0, open));
  if (!id) return null;
  return { before: sliceEx(e, 0, id.index), name: id[1]!, args: argsOf(sliceEx(e, open + 1, m.length - 1)) };
}

/** A method called on a receiver at the end of an expression: `x.is_some()`, `v.empty()`, `p->ok()`. */
export function methodCall(e: Ex): { receiver: Ex; name: string; args: Ex[] } | null {
  const c = lastCall(e);
  if (!c) return null;
  const dot = /(\.|->)\s*$/.exec(c.before.mask);
  if (!dot || !c.before.mask.slice(0, dot.index).trim()) return null;
  return { receiver: sliceEx(c.before, 0, dot.index), name: c.name, args: c.args };
}

const FLIP: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(FLIP, null);

/**
 * A comparison of two sides, with the language's own idea of a literal: the literal side is the
 * expected value, and an equality between two expressions reads the same whichever way round it
 * is written.
 */
export function ordered(left: string, op: string, right: string, literal: (text: string) => boolean): Check {
  let l = left;
  let r = right;
  let o = op;
  const ll = literal(l);
  const rl = literal(r);
  if (ll && !rl) {
    [l, r] = [r, l];
    o = FLIP[o] ?? o;
  } else if (!ll && !rl && (o === '==' || o === '!=')) [l, r] = symmetric(l, r);
  const c = comparison(l, o, r);
  const same = norm(l) === norm(r);
  const always = ll && rl && ((same && (o === '==' || o === '<=' || o === '>=')) || (!same && o === '!='));
  const strength = o === '!=' && /^(nullptr|NULL|None|nil|null)$/.test(norm(r)) ? 0 : c.strength;
  return { ...c, subject: norm(l), args: norm(r), strength, tautology: c.tautology || always };
}

/** Splits text at top-level commas, keeping quoted strings whole (for literal tests on plain text). */
export function splitText(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (c === '"' || c === "'") {
      let j = k + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      k = j;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      out.push(text.slice(from, k));
      from = k + 1;
    }
  }
  out.push(text.slice(from));
  return out.map((x) => x.trim()).filter((x) => x !== '');
}

/** An assertion for the model, for checks read outside a statement (attributes, file headers). */
export function assertion(line: number, c: Check, text: string): Assertion {
  return { line, subject: c.subject, matcher: c.matcher, negated: c.negated, args: c.args, strength: c.strength, tautology: c.tautology, text: text.replace(/\s+/g, ' ').slice(0, 200) };
}

import { matching, splitTop, type Block, type Ex, type Source, type Stmt } from './source.js';

/**
 * Helpers for readers whose tests are calls that take a closure (`test('x', function () {...})`,
 * `test('x', () => ...)`): call arguments with their offsets, the block a closure opens, and a
 * stand-in block for an arrow function's expression body.
 */

/** Part of a statement, with offsets relative to the statement's start. */
export interface Span extends Ex {
  from: number;
  to: number;
}

/**
 * The mask with the commas inside type arguments (`Foo<A, B>(`, `<String, int>{}`) blanked, so
 * splitting at commas keeps them whole. `a < b, c > d` has spaces before its `<` and is left alone.
 */
const GENERICS_WINDOW = 400;

export function hideGenerics(mask: string): string {
  if (!mask.includes('<')) return mask;
  const out = mask.split('');
  for (let k = 0; k < mask.length; k++) {
    if (mask[k] !== '<') continue;
    // Type arguments are short: look a bounded way ahead, so many lone `<` stay linear.
    const window = mask.slice(k, k + GENERICS_WINDOW);
    const found = matching(window, 0);
    if (found < 0) continue;
    const close = k + found;
    const inner = mask.slice(k + 1, close);
    if (!inner.includes(',') || !/^[\w$\s,.?<>]*$/.test(inner) || !/[A-Za-z_]/.test(inner)) continue;
    const named = /[\w$]/.test(mask[k - 1] ?? '');
    const literal = /(^|[([{,:=>?]|\bconst|\breturn)\s*$/.test(mask.slice(Math.max(0, k - 12), k)) && /^\s*[[{(]/.test(mask.slice(close + 1));
    if (!named && !literal) continue;
    for (let j = k + 1; j < close; j++) if (out[j] === ',') out[j] = ' ';
    k = close;
  }
  return out.join('');
}

/** Top-level arguments of `e`, keeping type arguments whole. */
export function argsKeepingGenerics(e: Ex): Ex[] {
  return splitTop(hideGenerics(e.mask)).map(([a, b]) => {
    const code = e.code.slice(a, b);
    const mask = e.mask.slice(a, b);
    const lead = mask.length - mask.trimStart().length;
    const len = mask.trim().length;
    return { code: code.slice(lead, lead + len), mask: mask.slice(lead, lead + len) };
  });
}

/**
 * The arguments of the call or literal whose bracket is at `open` in the statement's mask, trimmed.
 * Null when it never closes. With `generics`, commas inside type arguments don't split.
 */
export function argSpans(s: Stmt, open: number, generics = false): Span[] | null {
  if (open < 0) return null;
  const close = matching(s.mask, open);
  if (close < 0) return null;
  const inner = s.mask.slice(open + 1, close);
  return splitTop(generics ? hideGenerics(inner) : inner).map(([a, b]) => {
    let from = open + 1 + a;
    let to = open + 1 + b;
    while (from < to && /\s/.test(s.mask[from]!)) from++;
    while (to > from && /\s/.test(s.mask[to - 1]!)) to--;
    return { from, to, code: s.code.slice(from, to), mask: s.mask.slice(from, to) };
  });
}

const FLOW = /^(?:if|else|elseif|for|foreach|while|do|switch|try|catch|finally|on)\b/;

/**
 * Records the statements a test runs itself: its body and what control flow (if, loops, try,
 * switch) nests in it, but not closures it passes along, which are fixtures such as a widget
 * builder or a fake command. A try that swallows errors only counts in the former.
 */
export function markFlow(body: Stmt[], into: WeakSet<Stmt>): void {
  for (const s of body) {
    into.add(s);
    for (const b of s.blocks) if (FLOW.test(b.head.trim())) markFlow(b.body, into);
  }
}

/**
 * Whether a block does nothing but what `quiet` allows (printing, logging, a bare return). A catch
 * that does more, such as setting a fallback value the test then checks, handles the error.
 */
export function idle(b: Block, quiet: RegExp): boolean {
  return b.body.every((x) => !x.blocks.length && quiet.test(x.mask.trim()));
}

/** The brace block of `s` that opens inside the span. */
export function blockIn(s: Stmt, span: { from: number; to: number }): Block | undefined {
  return s.blocks.find((b) => b.open - s.start >= span.from && b.open - s.start < span.to);
}

/**
 * A block standing for an expression body, such as the `expr` of `fn () => expr`, holding the
 * expression as its one statement. `from` and `to` are offsets in the statement.
 */
export function exprBlock(src: Source, s: Stmt, from: number, to: number): Block {
  let a = from;
  let z = to;
  while (a < z && /\s/.test(s.mask[a]!)) a++;
  while (z > a && /\s/.test(s.mask[z - 1]!)) z--;
  const start = s.start + a;
  const end = s.start + z;
  const stmt: Stmt = {
    start,
    end,
    line: src.lineAt(start),
    endLine: src.lineAt(Math.max(start, end - 1)),
    code: s.code.slice(a, z),
    mask: s.mask.slice(a, z),
    lead: '',
    blocks: s.blocks.filter((b) => b.open >= start && b.open < end),
  };
  return { open: start - 1, close: end, line: stmt.line, head: '', headCode: '', body: stmt.mask.trim() ? [stmt] : [] };
}

/** An empty block, for a test declared with no body of its own (a callback passed by name). */
export function emptyBlock(src: Source, s: Stmt, at: number): Block {
  const off = s.start + Math.max(0, at);
  return { open: off, close: off, line: src.lineAt(off), head: '', headCode: '', body: [] };
}

/** The statement with the insides of its brace blocks blanked, so a scan sees only its own text. */
const owned = new WeakMap<Stmt, Ex>();

/** The statement's text with its blocks' bodies blanked. Cached: walks over nested blocks ask for it again and again. */
export function own(s: Stmt): Ex {
  let hit = owned.get(s);
  if (!hit) owned.set(s, (hit = ownText(s)));
  return hit;
}

function ownText(s: Stmt): Ex {
  let code = s.code;
  let mask = s.mask;
  for (const b of s.blocks) {
    const a = b.open - s.start + 1;
    const z = Math.min(b.close - s.start, mask.length);
    if (z <= a) continue;
    const pad = (t: string) => t.slice(a, z).replace(/[^\n]/g, ' ');
    code = code.slice(0, a) + pad(code) + code.slice(z);
    mask = mask.slice(0, a) + pad(mask) + mask.slice(z);
  }
  return { code, mask };
}

/** `if (cond) rest` with no braces, or null. */
export function ifParts(e: Ex): { cond: Ex; rest: Ex } | null {
  const m = /^(?:else\s+)?if\s*(?=\()/.exec(e.mask);
  if (!m) return null;
  const open = m[0].length;
  const close = matching(e.mask, open);
  if (close < 0) return null;
  const restFrom = close + 1;
  const lead = e.mask.length - restFrom - e.mask.slice(restFrom).trimStart().length;
  return {
    cond: { code: e.code.slice(open + 1, close).trim(), mask: e.mask.slice(open + 1, close).trim() },
    rest: { code: e.code.slice(restFrom + lead).trimEnd(), mask: e.mask.slice(restFrom + lead).trimEnd() },
  };
}

/** The condition of a block's `if (...)`, `elseif (...)` or `else if (...)` head, or null. */
export function blockCondition(head: string, headCode: string): Ex | null {
  const m = /^(?:\}?\s*)?(?:else\s*if|elseif|if)\s*(?=\()/.exec(head);
  if (!m) return null;
  const open = m[0].length;
  const close = matching(head, open);
  if (close < 0 || head.slice(close + 1).trim() !== '') return null;
  return { code: headCode.slice(open + 1, close).trim(), mask: head.slice(open + 1, close).trim() };
}

/** True when any statement in the block, at any depth, matches. */
export function anyIn(b: Block, re: RegExp): boolean {
  const visit = (stmts: Stmt[]): boolean => stmts.some((x) => re.test(own(x).mask) || x.blocks.some((y) => visit(y.body)));
  return visit(b.body);
}

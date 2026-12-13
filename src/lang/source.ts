/**
 * A forgiving reader for languages whose blocks are braces: Go, Rust, Java, Kotlin, Scala, C#,
 * Swift, Dart, PHP, C, C++ and Objective-C. Like the Python reader it builds no expression tree. It
 * blanks comments, and the insides of strings in a second copy, splits each block into statements
 * and nests the brace blocks found in each statement, including blocks inside call arguments
 * (`t.Run("x", func(t *testing.T) { ... })`, `test('x', () { ... })`). The per-language readers
 * match test declarations and assertions on that text.
 */

export interface Syntax {
  /** Line comment openers, such as `//` or `#`. */
  lineComments: string[];
  /** `/* ... *\/` comments. */
  blockComments: boolean;
  /** Block comments nest (Rust, Swift, Kotlin, Scala, Dart). */
  nestedComments?: boolean;
  /** `#[` opens an attribute, not a comment (PHP 8). */
  hashBracketIsCode?: boolean;
  /** A newline ends a statement as well as `;` (Go, Kotlin, Swift, Scala). */
  newlineEnds: boolean;
  /** `;` inside an unbracketed `if`, `for` or `switch` header doesn't end it (Go's `if err := f(); err != nil {`). */
  headerSemicolons?: boolean;
  /** Reads a string or character literal that starts at `i`, or returns null when none does. */
  literal(src: string, i: number): Lit | null;
}

/** A literal: `end` is just past it, its content runs from `from` to `to`. */
export interface Lit {
  end: number;
  from: number;
  to: number;
}

export interface Stmt {
  /** Offsets in the source, the whole statement including its blocks. */
  start: number;
  end: number;
  line: number;
  endLine: number;
  /** The statement with comments blanked out. */
  code: string;
  /** The same with the insides of strings blanked out too, kept the same length as `code`. */
  mask: string;
  /** The raw source between the previous statement and this one: comments, doc blocks, blank lines. */
  lead: string;
  /** Brace blocks in this statement, in source order. */
  blocks: Block[];
}

export interface Block {
  /** Offsets of `{` and `}`. */
  open: number;
  close: number;
  line: number;
  /** Statement text before this block (from the statement's start, or from the previous block's `}`), masked. */
  head: string;
  /** The same with string contents kept. */
  headCode: string;
  body: Stmt[];
}

export interface Source {
  ok: boolean;
  /** Source with comments blanked out. */
  code: string;
  /** Source with comments and the insides of strings blanked out. */
  mask: string;
  body: Stmt[];
  lineAt(offset: number): number;
  /** The original text. */
  src: string;
}

// ------------------------------------------------------------------ literal readers

/** A string closed by `q`, with backslash escapes. Ends at a newline unless `multiline`. */
export function quoted(src: string, i: number, q: string, multiline = false, at = i): Lit | null {
  if (!src.startsWith(q, at)) return null;
  let j = at + q.length;
  while (j < src.length) {
    const c = src[j]!;
    if (c === '\\') {
      j += 2;
      continue;
    }
    if (c === '\n' && !multiline) return { end: j, from: at + q.length, to: j };
    if (src.startsWith(q, j)) return { end: j + q.length, from: at + q.length, to: j };
    j++;
  }
  return { end: src.length, from: at + q.length, to: src.length };
}

/** A string closed by `close` with no escapes at all (Go backticks, raw strings). */
export function raw(src: string, from: number, close: string): Lit {
  const k = src.indexOf(close, from);
  if (k < 0) return { end: src.length, from, to: src.length };
  return { end: k + close.length, from, to: k };
}

/** Matches words before a quote, such as `r`, `b`, `u8R`, `@$`. */
export function prefixAt(src: string, i: number, re: RegExp): RegExpExecArray | null {
  re.lastIndex = i;
  const m = re.exec(src);
  return m && m.index === i ? m : null;
}

const isWordChar = (c: string | undefined) => c !== undefined && /[\w$]/.test(c);

/** True when the character before `i` continues an identifier, so a quote-like prefix there is part of a name. */
export function afterWord(src: string, i: number): boolean {
  return isWordChar(src[i - 1]);
}

// ------------------------------------------------------------------ the reader

const OPEN = '([';
const CLOSE = ')]';

/** Characters that leave an expression unfinished at the end of a line. */
const CONTINUES = new Set([',', '(', '[', '{', '=', '+', '-', '*', '/', '%', '&', '|', '^', '.', ':']);

export function readSource(text: string, syn: Syntax): Source {
  const src = text.charCodeAt(0) === 0xfeff ? ` ${text.slice(1)}` : text;
  const n = src.length;
  const code = src.split('');
  const mask = src.split('');
  let ok = true;
  const blank = (arr: string[], from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (arr[k] !== '\n') arr[k] = ' ';
  };

  // Pass 1: comments and literals. Newlines inside a literal don't end a statement.
  const inLiteral = new Uint8Array(n);
  let i = 0;
  while (i < n) {
    const c = src[i]!;
    if (c === '/' && syn.blockComments && src[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (syn.nestedComments && src.startsWith('/*', j)) {
          depth++;
          j += 2;
        } else if (src.startsWith('*/', j)) {
          depth--;
          j += 2;
        } else j++;
      }
      if (depth > 0) ok = false;
      blank(code, i, j);
      blank(mask, i, j);
      i = j;
      continue;
    }
    const line = syn.lineComments.find((p) => src.startsWith(p, i) && !(p === '#' && syn.hashBracketIsCode && src[i + 1] === '['));
    if (line) {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      blank(code, i, j);
      blank(mask, i, j);
      i = j;
      continue;
    }
    const lit = syn.literal(src, i);
    if (lit) {
      blank(mask, lit.from, lit.to);
      inLiteral.fill(1, i, Math.min(lit.end, n));
      if (lit.end >= n && lit.to >= n) ok = false;
      i = Math.max(lit.end, i + 1);
      continue;
    }
    i++;
  }
  for (let k = 0; k < n; k++) {
    if (code[k] === '\r') code[k] = ' ';
    if (mask[k] === '\r') mask[k] = ' ';
  }
  const codeText = code.join('');
  const maskText = mask.join('');

  const lineStarts = [0];
  for (let k = 0; k < n; k++) if (src[k] === '\n') lineStarts.push(k + 1);
  const lineAt = (off: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  /** Index of the `}` matching the `{` at `open`, or -1. */
  const closeOf = (open: number, to: number): number => {
    let depth = 0;
    for (let k = open; k < to; k++) {
      const ch = maskText[k]!;
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return k;
      }
    }
    return -1;
  };

  const nextSignificant = (from: number, to: number): number => {
    let k = from;
    while (k < to && /\s/.test(maskText[k]!)) k++;
    return k;
  };

  /**
   * The statement so far holds only annotations or attributes (`@Test`, `#[test]`, `[Fact]`), so
   * the declaration they belong to is on a later line. Scanned by hand: a regex with nested
   * repetition here could take exponential time.
   */
  const onlyAnnotations = (s: string): boolean => {
    let k = 0;
    let any = false;
    while (k < s.length) {
      while (k < s.length && /\s/.test(s[k]!)) k++;
      if (k >= s.length) break;
      if (s[k] === '@') {
        const m = /^@[\w.]+/.exec(s.slice(k, k + 200));
        if (!m) return false;
        k += m[0].length;
        let j = k;
        while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++;
        if (s[j] === '(') {
          const c = matching(s, j);
          if (c < 0) return false;
          k = c + 1;
        }
      } else if (s[k] === '[' || (s[k] === '#' && s[k + 1] === '[')) {
        const c = matching(s, s[k] === '#' ? k + 1 : k);
        if (c < 0) return false;
        k = c + 1;
      } else return false;
      any = true;
    }
    return any;
  };

  const parse = (from: number, to: number, depthGuard: number): Stmt[] => {
    if (depthGuard > 200) {
      ok = false;
      return [];
    }
    const out: Stmt[] = [];
    let start = -1;
    let prevEnd = from;
    let paren = 0;
    let blocks: Block[] = [];
    let headFrom = -1;
    // The first part of this statement still to check for annotations. A declaration or
    // expression in any earlier part makes the whole statement more than annotations.
    let annotationFrom = -1;
    let last = '';
    const finish = (end: number) => {
      if (start < 0) return;
      let e = end;
      while (e > start && /\s/.test(maskText[e - 1]!)) e--;
      out.push({
        start,
        end: e,
        line: lineAt(start),
        endLine: lineAt(Math.max(start, e - 1)),
        code: codeText.slice(start, e),
        mask: maskText.slice(start, e),
        lead: src.slice(prevEnd, start),
        blocks,
      });
      prevEnd = end;
      start = -1;
      blocks = [];
      paren = 0;
      last = '';
    };
    let k = from;
    while (k < to) {
      const ch = maskText[k]!;
      if (/\s/.test(ch)) {
        if (ch === '\n' && start >= 0 && paren === 0 && !inLiteral[k]) {
          const nx = nextSignificant(k, to);
          const next = maskText[nx] ?? '';
          const rest = maskText.slice(nx, nx + 8);
          const joins = next === '.' || next === '?' || next === ')' || next === ']' || next === '{' || (/^(else|catch|finally|where)\b/.test(rest) || /^(&&|\|\|)/.test(rest));
          let ends = last === '}';
          if (syn.newlineEnds) {
            ends = !CONTINUES.has(last);
            if (ends && annotationFrom >= 0) {
              const annotations = onlyAnnotations(maskText.slice(annotationFrom, k));
              annotationFrom = annotations ? nx : -1;
              ends = !annotations;
            }
          }
          if (ends && !joins) finish(k);
          // Every other newline in this run would look ahead to the same character.
          k = nx;
          continue;
        }
        k++;
        continue;
      }
      if (start < 0) {
        start = k;
        headFrom = k;
        annotationFrom = k;
      }
      if (OPEN.includes(ch)) paren++;
      else if (CLOSE.includes(ch)) paren = Math.max(0, paren - 1);
      else if (ch === '{') {
        let close = closeOf(k, to);
        if (close < 0) {
          ok = false;
          close = to;
        }
        blocks.push({
          open: k,
          close,
          line: lineAt(k),
          head: maskText.slice(headFrom, k).trim(),
          headCode: codeText.slice(headFrom, k).trim(),
          body: parse(k + 1, Math.min(close, to), depthGuard + 1),
        });
        headFrom = close + 1;
        k = close + 1;
        last = '}';
        continue;
      } else if (ch === '}') {
        // A closer with no opener in this block.
        ok = false;
      } else if (ch === ';' && paren === 0 && !(syn.headerSemicolons && /^(?:else\s+)?(?:if|for|switch|select)\b/.test(maskText.slice(headFrom, k).trimStart()))) {
        finish(k + 1);
        k++;
        continue;
      }
      last = ch;
      k++;
    }
    finish(to);
    return out;
  };

  let body: Stmt[] = [];
  try {
    body = parse(0, n, 0);
  } catch {
    ok = false;
  }
  return { ok, code: codeText, mask: maskText, body, lineAt, src };
}

// ------------------------------------------------------------------ helpers for readers

/** Every statement in a list and in the blocks nested in it, in source order. */
export function* walk(stmts: Stmt[]): Generator<Stmt> {
  for (const s of stmts) {
    yield s;
    for (const b of s.blocks) yield* walk(b.body);
  }
}

/** Index of the bracket that closes the one at `open` in masked text, or -1. */
export function matching(mask: string, open: number): number {
  const o = mask[open]!;
  const c = o === '(' ? ')' : o === '[' ? ']' : o === '{' ? '}' : o === '<' ? '>' : '';
  if (!c) return -1;
  let depth = 0;
  for (let k = open; k < mask.length; k++) {
    if (mask[k] === o) depth++;
    else if (mask[k] === c) {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/** Splits masked text at top-level commas, returning [from, to) spans. */
export function splitTop(mask: string, sep = ','): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && mask.startsWith(sep, k)) {
      out.push([from, k]);
      from = k + sep.length;
      k += sep.length - 1;
    }
  }
  out.push([from, mask.length]);
  return out.filter(([a, b]) => mask.slice(a, b).trim() !== '');
}

/** A piece of statement text, with its masked twin. */
export interface Ex {
  code: string;
  mask: string;
}

export function trimEx(e: Ex): Ex {
  const lead = e.mask.length - e.mask.trimStart().length;
  const len = e.mask.trim().length;
  return { code: e.code.slice(lead, lead + len), mask: e.mask.slice(lead, lead + len) };
}

export const sliceEx = (e: Ex, from: number, to = e.mask.length): Ex => trimEx({ code: e.code.slice(from, to), mask: e.mask.slice(from, to) });

/** Top-level comma-separated parts. */
export function argsOf(e: Ex): Ex[] {
  return splitTop(e.mask).map(([a, b]) => sliceEx(e, a, b));
}

/** Text with whitespace removed and trailing commas dropped, for comparing expressions. */
export function norm(text: string): string {
  return text.replace(/\s+/g, '').replace(/,(?=[)\]}])/g, '');
}

/** One link of a call chain: `assert.Equal(t, a, b)` is `assert.Equal` with three arguments. */
export interface Link {
  /** The name called, with any receiver path before it on the first link (`assert.Equal`, `Expect`). */
  name: string;
  /** Generic arguments in angle brackets, if any (`assertThrows<Foo>`). */
  generic: string;
  args: Ex[];
  /** The raw argument text. */
  argText: Ex;
  /** Offset of the link in the expression. */
  at: number;
}

/**
 * Reads a call chain such as `assert.Equal(t, a, b)`, `expect(x).to(eq(y))` or
 * `assertThat(x).isEqualTo(y)` from the start of `e`. Each call is one link named by the path
 * before it (`assert.Equal`, then `to`). A trailing member access with no call (`.should.be.empty`)
 * becomes a final link with no arguments. Stops at anything else.
 */
export function chain(e: Ex): { links: Link[]; end: number } {
  const m = e.mask;
  const links: Link[] = [];
  const ws = (k: number) => {
    while (k < m.length && /\s/.test(m[k]!)) k++;
    return k;
  };
  const IDENT = /^[\p{L}_$#@][\p{L}\p{N}_$]*!?/u;
  const ACCESS = /^(\?\.|!!\.|\.|::|->)/;
  let k = ws(0);
  let name = '';
  let nameAt = k;
  for (;;) {
    const id = IDENT.exec(m.slice(k));
    if (!id) break;
    if (!name) nameAt = k;
    name = name ? `${name}.${id[0]}` : id[0];
    k += id[0].length;
    let generic = '';
    let g = ws(k);
    if (m[g] === '<') {
      const close = matching(m, g);
      if (close > 0 && /^[\w$.,\s<>?[\]*:]*$/.test(m.slice(g + 1, close)) && m[ws(close + 1)] === '(') {
        generic = e.code.slice(g + 1, close).trim();
        k = close + 1;
      }
    }
    g = ws(k);
    if (m[g] === '(') {
      const close = matching(m, g);
      if (close < 0) break;
      const argText = sliceEx(e, g + 1, close);
      links.push({ name, generic, args: argsOf(argText), argText, at: nameAt });
      name = '';
      k = close + 1;
    } else if (m[g] === '[' && name) {
      const close = matching(m, g);
      if (close < 0) break;
      name = `${name}[]`;
      k = close + 1;
    }
    const acc = ACCESS.exec(m.slice(ws(k)));
    if (!acc) break;
    const after = ws(k) + acc[0].length;
    if (!IDENT.test(m.slice(ws(after)))) break;
    k = ws(after);
  }
  if (name) links.push({ name, generic: '', args: [], argText: { code: '', mask: '' }, at: nameAt });
  return { links, end: k };
}

/** The part of a name after its last dot: `assert.Equal` → `Equal`. */
export const lastName = (name: string) => name.split('.').pop() ?? name;

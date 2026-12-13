/**
 * A small, forgiving reader for Python source. It does not build an expression tree; it finds
 * logical lines (joining bracketed and backslash-continued lines, skipping comments and the
 * insides of strings) and nests them into blocks by indentation. That is enough to find test
 * functions, their decorators and the statements in their bodies.
 */

export interface PyStmt {
  /** Offsets of the statement in the source. For a compound statement this is the header only. */
  start: number;
  end: number;
  /** 1-based line where the statement starts. */
  line: number;
  /** Last line of the statement, including its body. */
  endLine: number;
  indent: number;
  /** The statement's text with comments blanked out, trimmed. */
  code: string;
  /** The same text with the insides of strings blanked out too, so keywords and brackets in strings don't count. */
  mask: string;
  /** First keyword: def, class, if, try, except, with, assert, return, ... '@' for a decorator, '' otherwise. */
  keyword: string;
  /** For compound statements (def, if, try, ...): the statements of its block. */
  body: PyStmt[];
  compound: boolean;
}

export interface PyModule {
  ok: boolean;
  body: PyStmt[];
  /** Source with comments blanked out. */
  code: string;
  /** Source with comments and the insides of strings blanked out. */
  mask: string;
  lineAt(offset: number): number;
}

const COMPOUND = /^(?:async\s+)?(def|class|if|elif|else|for|while|try|except\*?|finally|with|match|case)\b/;
const OPEN = '([{';
const CLOSE = ')]}';

/** Indexes of `needle` matches at bracket depth 0 of an already-masked text. */
export function topLevel(mask: string, test: (i: number) => number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let depth = 0;
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i]!;
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const len = test(i);
      if (len > 0) {
        out.push([i, len]);
        i += len - 1;
      }
    }
  }
  return out;
}

/** Index of the bracket that closes the one at `open`, or -1. */
export function matching(mask: string, open: number): number {
  let depth = 0;
  for (let i = open; i < mask.length; i++) {
    const c = mask[i]!;
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const isWord = (c: string | undefined) => c !== undefined && /[\w]/.test(c);

/** A keyword at position i of a masked text, on word boundaries. */
export function keywordAt(mask: string, i: number, word: string): boolean {
  return mask.startsWith(word, i) && !isWord(mask[i - 1]) && !isWord(mask[i + word.length]);
}

/** The colon that ends a compound statement's header, skipping lambdas, slices and walruses. */
function headerColon(mask: string, from: number): number {
  let lambdas = 0;
  let found = -1;
  topLevel(mask.slice(from), (i) => {
    if (found >= 0) return 0;
    const j = i + from;
    if (keywordAt(mask, j, 'lambda')) {
      lambdas++;
      return 6;
    }
    if (mask[j] === ':' && mask[j + 1] !== '=') {
      if (lambdas > 0) lambdas--;
      else found = j;
    }
    return 0;
  });
  return found;
}

/**
 * Python ends a line at \n, \r\n or a lone \r, and skips a leading byte order mark. Git numbers
 * lines by \n alone, so the text is normalized to \n and each of its lines is mapped back to the
 * line git would give it: a lone \r starts a new line here but not in the diff.
 */
function normalize(source: string): { src: string; gitLine: number[] } {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const gitLine = [1];
  let line = 1;
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (c === '\n') gitLine.push(++line);
    else if (c === '\r') {
      if (text[k + 1] === '\n') {
        gitLine.push(++line);
        k++;
      } else gitLine.push(line);
    }
  }
  return { src: text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text, gitLine };
}

/**
 * PEP 263 applies a coding cookie on one of the first two physical lines. Git gives the reader a
 * JavaScript string rather than the original bytes, so the encodings that are equivalent to the
 * string representation need no conversion. An unsupported cookie is unreadable: guessing here
 * could turn bytes in a comment into executable Python and hide a test or a skip.
 */
function supportedCodingCookie(source: string): boolean {
  const firstTwo = source.split(/\r\n?|\n/, 3).slice(0, 2).join('\n');
  const cookie = /(?:^|\n)[ \t]*#.*?coding[=:][ \t]*([-\w.]+)/i.exec(firstTwo)?.[1];
  if (!cookie) return true;
  const codec = cookie.toLowerCase().replace(/[_]/g, '-');
  return new Set(['utf-8', 'utf8', 'ascii', 'latin-1', 'latin1', 'iso-8859-1', 'iso8859-1']).has(codec);
}

export function parsePython(source: string): PyModule {
  if (!supportedCodingCookie(source)) {
    const empty = (off: number) => 1;
    return { ok: false, body: [], code: '', mask: '', lineAt: empty };
  }
  const { src, gitLine } = normalize(source);
  const n = src.length;
  const code = src.split('');
  const mask = src.split('');
  let ok = true;
  const blank = (arr: string[], from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (arr[k] !== '\n') arr[k] = ' ';
  };

  /** Scans a string literal whose opening quote is at i. Returns the index just past it. */
  const scanString = (i: number): number => {
    let k = i;
    while (k > 0 && /[A-Za-z]/.test(src[k - 1]!)) k--;
    const prefix = src.slice(k, i);
    const validPrefix = /^(?:[rubft]|br|rb|fr|rf|tr|rt)?$/i.test(prefix) && !isWord(src[k - 1]);
    const isF = validPrefix && /[ft]/i.test(prefix);
    const q = src[i]!;
    const triple = src.startsWith(q + q + q, i);
    const delim = triple ? q + q + q : q;
    let j = i + delim.length;
    const contentStart = j;
    while (j < n) {
      const ch = src[j]!;
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (!triple && ch === '\n') break;
      if (src.startsWith(delim, j)) {
        blank(mask, contentStart, j);
        return j + delim.length;
      }
      if (isF && ch === '{') {
        if (src[j + 1] === '{') {
          j += 2;
          continue;
        }
        j = scanFExpr(j + 1);
        continue;
      }
      j++;
    }
    ok = false;
    blank(mask, contentStart, j);
    return j;
  };

  /**
   * Scans the expression inside an f-string's braces, from just after `{`. A format specification
   * is literal text, except for nested replacement fields. In particular, a quote in
   * `f'{value:"quoted"}'` cannot start a source string that runs past the end of the f-string.
   */
  const scanFExpr = (i: number): number => {
    let depth = 1;
    let mode: 'expression' | 'conversion' | 'format' = 'expression';
    let lambda = false;
    let j = i;
    while (j < n) {
      const ch = src[j]!;
      if (mode === 'format') {
        if (ch === '{') {
          if (src[j + 1] === '{') {
            j += 2;
            continue;
          }
          j = scanFExpr(j + 1);
          continue;
        }
        if (ch === '}' && src[j + 1] === '}') {
          j += 2;
          continue;
        }
        if (ch === '}') return j + 1;
        j++;
        continue;
      }
      if (ch === '#') {
        // Python 3.12 permits comments in replacement fields. A closing brace in one is text.
        const end = src.indexOf('\n', j);
        j = end < 0 ? n : end;
        continue;
      }
      if (ch === '"' || ch === "'") {
        j = scanString(j);
        continue;
      }
      if (ch === '\\') {
        j += Math.min(2, n - j);
        continue;
      }
      if (OPEN.includes(ch)) {
        depth++;
        j++;
        continue;
      }
      if (CLOSE.includes(ch)) {
        depth--;
        if (depth === 0) return j + 1;
        j++;
        continue;
      }
      if (depth === 1 && (mode === 'expression' || mode === 'conversion')) {
        if (keywordBoundaryAt(src, j, 'lambda')) {
          lambda = true;
          j += 6;
          continue;
        }
        if (mode === 'expression' && ch === '!' && src[j + 1] !== '=') {
          mode = 'conversion';
          j++;
          continue;
        }
        if (ch === ':') {
          if (mode === 'conversion') mode = 'format';
          else if (lambda) lambda = false;
          else mode = 'format';
          j++;
          continue;
        }
      }
      j++;
    }
    return j;
  };

  const keywordBoundaryAt = (text: string, at: number, word: string): boolean =>
    text.startsWith(word, at) && !isWord(text[at - 1]) && !isWord(text[at + word.length]);

  const logical: Array<[number, number]> = [];
  let depth = 0;
  let lineStart = 0;
  let i = 0;
  while (i < n) {
    const c = src[i]!;
    if (c === '#') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      blank(code, i, j);
      blank(mask, i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'") {
      i = scanString(i);
      continue;
    }
    if (c === '\\' && src[i + 1] === '\n') {
      code[i] = ' ';
      mask[i] = ' ';
      i += 2;
      continue;
    }
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth = Math.max(0, depth - 1);
    else if (c === '\n' && depth === 0) {
      logical.push([lineStart, i]);
      lineStart = i + 1;
    }
    i++;
  }
  logical.push([lineStart, n]);
  if (depth > 0) ok = false;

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
    return gitLine[lo] ?? lo + 1;
  };

  const make = (start: number, end: number, indent: number, compound: boolean): PyStmt | null => {
    while (start < end && /\s/.test(maskText[start]!)) start++;
    while (end > start && /\s/.test(maskText[end - 1]!)) end--;
    if (start >= end) return null;
    const m = maskText.slice(start, end);
    let keyword = '';
    if (m[0] === '@') keyword = '@';
    else {
      const cm = compound ? COMPOUND.exec(m) : null;
      keyword = cm ? cm[1]! : /^[A-Za-z_]\w*/.exec(m)?.[0] ?? '';
    }
    return { start, end, line: lineAt(start), endLine: lineAt(end - 1), indent, code: codeText.slice(start, end), mask: m, keyword, body: [], compound };
  };

  /** Simple statements separated by `;`. */
  const simple = (start: number, end: number, indent: number): PyStmt[] => {
    const m = maskText.slice(start, end);
    const cuts = topLevel(m, (k) => (m[k] === ';' ? 1 : 0)).map(([k]) => start + k);
    const out: PyStmt[] = [];
    let from = start;
    for (const cut of [...cuts, end]) {
      const s = make(from, cut, indent, false);
      if (s) out.push(s);
      from = cut + 1;
    }
    return out;
  };

  const root: PyStmt[] = [];
  const stack: Array<{ indent: number; body: PyStmt[] }> = [{ indent: -1, body: root }];
  for (const [s, e] of logical) {
    let first = s;
    while (first < e && /\s/.test(maskText[first]!)) first++;
    if (first >= e) continue;
    const physStart = src.lastIndexOf('\n', first - 1) + 1;
    let indent = 0;
    for (let k = physStart; k < first; k++) {
      // CPython treats a form feed in leading whitespace as a reset, not as one column.
      if (src[k] === '\f') indent = 0;
      else indent = src[k] === '\t' ? (Math.floor(indent / 8) + 1) * 8 : indent + 1;
    }
    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const parent = stack[stack.length - 1]!.body;
    const m = maskText.slice(first, e);
    const kw = COMPOUND.exec(m);
    const colon = kw ? headerColon(maskText.slice(0, e), first) : -1;
    const rest = colon >= 0 ? maskText.slice(colon + 1, e).trim() : '';
    if (kw && colon >= 0 && !((kw[1] === 'match' || kw[1] === 'case') && rest)) {
      const head = make(first, colon + 1, indent, true);
      if (!head) continue;
      parent.push(head);
      if (rest) head.body.push(...simple(colon + 1, e, indent + 1));
      else stack.push({ indent, body: head.body });
    } else {
      parent.push(...simple(first, e, indent));
    }
  }

  const finish = (stmts: PyStmt[]): number => {
    let last = 0;
    for (const st of stmts) {
      if (st.body.length) st.endLine = Math.max(st.endLine, finish(st.body));
      last = Math.max(last, st.endLine);
    }
    return last;
  };
  finish(root);
  return { ok, body: root, code: codeText, mask: maskText, lineAt };
}

/** Every statement in a block and its nested blocks, in source order. */
export function* walkStmts(stmts: PyStmt[]): Generator<PyStmt> {
  for (const s of stmts) {
    yield s;
    yield* walkStmts(s.body);
  }
}

/** Offsets spanning a block's statements, for hashing a function body. */
export function blockSpan(stmts: PyStmt[]): [number, number] | null {
  if (!stmts.length) return null;
  let end = 0;
  for (const s of walkStmts(stmts)) end = Math.max(end, s.end);
  return [stmts[0]!.start, end];
}

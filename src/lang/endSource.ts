import { argsOf, matching, sliceEx, type Block, type Ex, type Source, type Stmt } from './source.js';

/**
 * A forgiving reader for languages whose blocks end with a keyword: Ruby and Elixir. It gives the
 * same statements and blocks as the brace reader (source.ts), so buildModel and the shared
 * judgments work unchanged.
 *
 * Pass 1 blanks comments, and the insides of literals in a second copy (`mask`). Literals that
 * aren't quoted strings (regular expressions, percent literals, heredoc openers, character
 * literals, sigils) read as `"..."` in the mask, so later passes see a plain string.
 * Pass 2 pairs each opener (`do`, `def`, `if` at the start of an expression, `fn`, `{`) with its
 * `end` or `}`, noting the clauses between (`rescue`, `else`, `when`, ...).
 * Pass 3 splits statements and nests the blocks, one Block per clause, each with a head such as
 * `rescue StandardError => e`, the way try/catch reads in brace languages.
 *
 * When it is unsure whether a word opens a block, it takes the reading that keeps blocks balanced:
 * a valid file must never read as unbalanced.
 */

export type EndLang = 'ruby' | 'elixir';

export interface EBlock extends Block {
  /** The keyword that opens this block or clause (`do`, `def`, `if`, `rescue`, `else`, `fn`), or `{`. */
  kw: string;
  /** Offset of that keyword. */
  at: number;
  /** Offset of the `end` or `}` that closes the whole construct. */
  endAt: number;
  /** Offset of the keyword that opened the construct (the `at` of its first block). */
  groupAt: number;
  /** For `{`: a block given to a call (`expect { }`), not a hash or a lambda's body. */
  call?: boolean;
}

export interface Heredoc {
  /** Offset of the opener (`<<~EOS`). */
  at: number;
  /** The body, without the terminator line. */
  from: number;
  to: number;
}

export interface EndSource extends Source {
  lang: EndLang;
  heredocs: Heredoc[];
}

interface Group {
  kw: string;
  at: number;
  headerEnd: number;
  mids: Array<{ kw: string; at: number; headerEnd: number }>;
  endAt: number;
  call?: boolean;
  /** For `while`/`until`/`for`: offset of the `do` that ends the header, which opens no block of its own. */
  loopDo?: number;
}

const isWord = (c: string | undefined): boolean => c !== undefined && /\w/.test(c);
const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v';

const PAIRS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '<': '>' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(PAIRS, null);

/** Words after which an expression starts, so `/` or `%` there opens a literal. */
const BEG_WORDS = new Set(['if', 'unless', 'while', 'until', 'and', 'or', 'not', 'return', 'when', 'in', 'then', 'do', 'else', 'elsif', 'case', 'begin', 'yield', 'rescue', 'ensure', 'break', 'next']);
/** Text before a method name given to `alias` or `undef` (`alias def default`, `undef a, end`), not `def alias x`. */
const ALIASING = /(?:^|[^.\w])(?<!\bdef[ \t]+)(?:alias[ \t]+(?:\S+[ \t]+)?|undef[ \t]+(?:[^\n;]*,[ \t]*)?)$/;
/** Text that ends in a method name given to `alias` or `undef` (`undef =~`). */
const ALIASED = /(?:^|[^.\w])(?<!\bdef[ \t]+)(?:alias|undef)[ \t][^\n;]*$/;
/** Text just before a def's parameter list: `def name`, `def self.name?`, `def <=>`. */
const DEF_BEFORE_PARAMS = /\bdef[ \t]+(?:[\w:]+\.)?(?:[A-Za-z_]\w*[?!=]?|\[\]=?|<=>|===?|=~|!=|!~|<<|>>|<=|>=|\*\*|[-+!~]@|[-+*/%<>~^&|!`])[ \t]*$/;
/**
 * Words after which `if`, `unless`, `while` and `until` start a statement instead of modifying one.
 * Not `return`, `break` or `next`: `return if x` is a modifier.
 */
const STMT_WORDS = new Set(['then', 'do', 'else', 'begin', 'ensure', 'and', 'or', 'not', 'elsif', 'if', 'unless', 'while', 'until', 'when', 'case']);

const RUBY_CONT = new Set([',', '(', '[', '{', '=', '+', '-', '*', '/', '%', '&', '|', '^', '.', ':', '<', '>', '!', '?', '~', '\\']);
const ELIXIR_CONT = new Set([',', '(', '[', '{', '=', '+', '-', '*', '/', '&', '|', '^', '.', ':', '<', '>', '\\']);

const RUBY_MIDS = new Map<string, Set<string>>([
  ['else', new Set(['if', 'unless', 'case', 'begin', 'def', 'do', 'class', 'module'])],
  ['elsif', new Set(['if', 'unless'])],
  ['when', new Set(['case'])],
  ['in', new Set(['case'])],
  ['rescue', new Set(['begin', 'def', 'do', 'class', 'module'])],
  ['ensure', new Set(['begin', 'def', 'do', 'class', 'module'])],
]);
const ELIXIR_MIDS = new Set(['else', 'rescue', 'catch', 'after']);

/** An operator method name after `:`, such as `:+` or `:[]=`, which is a symbol, not the start of a regex. */
const OP_SYMBOL = /^(?:\[\]=?|\*\*|[+-]@|<=>|===?|=~|!=|!~|<<|>>|<=|>=|[+\-*/%<>!~^&|`])/;
const DEF_NAME = /^(?:(?:self|[A-Z]\w*|[a-z_]\w*)\.)?(?:[A-Za-z_]\w*[?!=]?|\[\]=?|<=>|===?|=~|!=|!~|<<|>>|<=|>=|\*\*|[+-]@|[+\-*/%<>!~^&|`])/;

export function readEndSource(text: string, lang: EndLang): EndSource {
  // A BOM is an encoding marker, not source text. Keeping it as a space means the first real
  // character is no longer at the beginning of a line, so `=begin` and `__END__` would be missed.
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const n = src.length;
  const code = src.split('');
  const mask = src.split('');
  const lit = new Uint8Array(n);
  let ok = true;
  const heredocAfter = new Map<number, number>();
  const heredocs: Heredoc[] = [];

  const blank = (arr: string[], from: number, to: number) => {
    for (let k = from; k < to && k < n; k++) if (arr[k] !== '\n') arr[k] = ' ';
  };
  /** Marks [from, to) as a literal whose contents run from `inFrom` to `inTo`. */
  const literal = (from: number, to: number, inFrom: number, inTo: number, asString: boolean) => {
    const end = Math.min(to, n);
    lit.fill(1, from, end);
    blank(mask, inFrom, inTo);
    if (asString) {
      blank(mask, from, end);
      if (mask[from] !== '\n') mask[from] = '"';
      if (end - 1 > from && mask[end - 1] !== '\n') mask[end - 1] = '"';
    }
  };
  const comment = (from: number, to: number) => {
    blank(code, from, to);
    blank(mask, from, to);
  };

  // ---------------------------------------------------------------- pass 1: comments and literals

  /** Scans a literal's contents from `j`; returns the offset of its closing delimiter, or n. */
  const body = (j: number, open: string, close: string, interp: boolean, nests = open !== close, limit = n): number => {
    let depth = 0;
    while (j < limit) {
      const ch = src[j]!;
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (interp && ch === '#' && src[j + 1] === '{') {
        j = interpolation(j + 2, limit);
        continue;
      }
      if (nests && ch === open) depth++;
      else if (ch === close) {
        if (depth === 0) return j;
        depth--;
      }
      j++;
    }
    return limit;
  };
  /** Ruby heredocs opened on the current line, whose bodies start after it. */
  const rubyHeredocs: Array<{ id: string; squiggly: boolean; at: number }> = [];
  /** Code inside `#{...}`, from just after `{`; returns the offset just past the closing `}`. */
  const interpolation = (j: number, limit = n): number => {
    let depth = 1;
    let prev = '{';
    while (j < limit) {
      const ch = src[j]!;
      // Outside a string, a backslash only escapes inside a regex or a char literal: `/\"/`, `?\"`.
      if (ch === '\\' || (lang === 'ruby' && ch === '$' && /[^\w\s]/.test(src[j + 1] ?? ' '))) {
        j += 2;
        prev = 'x';
        continue;
      }
      if (ch === '"' || ch === "'" || (ch === '`' && lang === 'ruby')) {
        j = body(j + 1, ch, ch, ch !== "'", false, limit) + 1;
        prev = ch;
        continue;
      }
      // A regex or a percent literal where a value starts: `#{s.gsub(/"/, '')}`, `#{s.split(%r{[/>]})}`.
      const valueStarts = '(,~!{['.includes(prev);
      if (lang === 'ruby' && ch === '/' && valueStarts) {
        j = body(j + 1, '/', '/', true, false, limit) + 1;
        prev = '"';
        continue;
      }
      const percent = lang === 'ruby' && ch === '%' && (valueStarts || prev === '=') ? /^%([qQwWiIrsx]?)([^\w\s=])/.exec(src.slice(j, j + 3)) : null;
      if (percent) {
        const open = percent[2]!;
        const close = PAIRS[open] ?? open;
        j = body(j + percent[0].length, open, close, percent[1] === '' || /[QWIrx]/.test(percent[1]!), open !== close, limit) + 1;
        prev = '"';
        continue;
      }
      // A heredoc opened inside interpolation (`"#{<<-"end;"}"`): its body starts on the next line.
      const doc = lang === 'ruby' && ch === '<' && src[j + 1] === '<' && valueStarts ? /^<<([~-]?)(?:(["'`])([^"'`\n]+)\2|([A-Za-z_]\w*))/.exec(src.slice(j, j + 200)) : null;
      if (doc && (doc[1] || doc[2] || /^[A-Z_]/.test(doc[4] ?? ''))) {
        rubyHeredocs.push({ id: doc[3] ?? doc[4]!, squiggly: !!doc[1], at: j });
        j += doc[0].length;
        prev = '"';
        continue;
      }
      // An Elixir sigil: `#{Regex.replace(~r/"/, s, "")}`.
      const sigil = lang === 'elixir' && ch === '~' ? /^~[a-zA-Z]\w*([/|"'([{<])/.exec(src.slice(j, j + 12)) : null;
      if (sigil) {
        const open = sigil[1]!;
        j = body(j + sigil[0].length, open, PAIRS[open] ?? open, true, false, limit) + 1;
        prev = '"';
        continue;
      }
      if (!/\s/.test(ch)) prev = ch;
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    return limit;
  };

  /**
   * Whether an expression starts at `i` (`beg`), a value just ended (`end`), or a method name and a
   * space came before it (`arg`), where `/x/` is an argument only if it closes on the line. Reads
   * the mask, which is final before `i`.
   */
  const stateAt = (i: number, words: Set<string>): 'beg' | 'end' | 'arg' => {
    let j = i - 1;
    let spaced = false;
    while (j >= 0) {
      const ch = mask[j]!;
      if (isBlank(ch)) {
        spaced = true;
        j--;
        continue;
      }
      if (ch === '\n') {
        let p = j - 1;
        while (p >= 0 && isBlank(mask[p])) p--;
        if (p >= 0 && mask[p] === '\\') {
          j = p - 1;
          spaced = true;
          continue;
        }
        return 'beg';
      }
      break;
    }
    if (j < 0) return 'beg';
    const ch = mask[j]!;
    if (lit[j] || ch === '"' || ch === "'" || ch === '`') return 'end';
    if (isWord(ch) || ((ch === '?' || ch === '!') && isWord(mask[j - 1]))) {
      let s = ch === '?' || ch === '!' ? j - 1 : j;
      while (s > 0 && isWord(mask[s - 1])) s--;
      const w = mask.slice(s, ch === '?' || ch === '!' ? j : j + 1).join('');
      const before = mask[s - 1];
      if (before === '@' || before === '$' || /^\d/.test(w)) return 'end';
      if (words.has(w) && before !== '.' && before !== ':') return 'beg';
      // `match? %r{x}` and `include? /x/` pass a literal, as after any method name.
      return spaced && /^[a-z_]/.test(w) ? 'arg' : 'end';
    }
    // `def f(x) /re/ end`: the body starts after a def's parameters.
    if (ch === ')' && defParams.has(j)) return 'beg';
    if (ch === ')' || ch === ']' || ch === '}') return 'end';
    // `undef name= if x`, `undef =~ if x`: a method name, not an operator.
    if (ch !== ',' && ALIASED.test(mask.slice(Math.max(0, j - 200), j + 1).join(''))) return 'end';
    return 'beg';
  };
  /** Offsets of the `)` that closes each def's parameter list. */
  const defParams = new Set<number>();

  // A `?` character literal only needs to know whether this line contains a spaced ternary colon.
  // The suffix flag is computed once, so many `?` characters on one line stay linear.
  const spacedColonFrom = new Uint8Array(n + 1);
  let spacedColon = 0;
  for (let k = n - 1; k >= 0; k--) {
    if (src[k] === '\n') spacedColon = 0;
    else if (isBlank(src[k]) && src[k + 1] === ':' && isBlank(src[k + 2])) spacedColon = 1;
    spacedColonFrom[k] = spacedColon;
  }
  const nextNewline = new Int32Array(n + 1);
  let lineEnd = n;
  for (let k = n - 1; k >= 0; k--) {
    if (src[k] === '\n') lineEnd = k;
    nextNewline[k] = lineEnd;
  }
  nextNewline[n] = n;

  /** Bodies of the heredocs opened on the line that ends at `nl`; returns the offset of the newline after the last one. */
  const heredocBodies = (nl: number, list: Array<{ id: string; squiggly: boolean; at: number }>): number => {
    let pos = nl + 1;
    for (const h of list) {
      let p = pos;
      let found = -1;
      let termStart = -1;
      while (p < n) {
        let e = src.indexOf('\n', p);
        if (e < 0) e = n;
        const line = src.slice(p, e).replace(/\r$/, '');
        // Ruby strips the CR and, for <<- / <<~, permits indentation before the label. It does
        // not trim trailing spaces: those make the line ordinary heredoc text.
        const candidate = h.squiggly ? line.replace(/^[ \t]*/, '') : line;
        if (candidate === h.id) {
          found = e;
          termStart = p;
          break;
        }
        p = e + 1;
      }
      if (found < 0) {
        ok = false;
        found = n;
        termStart = n;
      }
      blank(mask, pos, found);
      lit.fill(1, Math.min(pos, n), found);
      heredocs.push({ at: h.at, from: Math.min(pos, n), to: Math.max(Math.min(pos, n), termStart) });
      pos = Math.min(n, found + 1);
    }
    const stop = Math.min(n, Math.max(nl, pos - 1));
    heredocAfter.set(nl, stop);
    return stop;
  };

  const lexRuby = () => {
    const pending = rubyHeredocs;
    /** For each open `(`, whether it starts a def's parameters. */
    const parens: boolean[] = [];
    let i = 0;
    while (i < n) {
      const c = src[i]!;
      if (c === '\n') {
        if (pending.length) {
          i = heredocBodies(i, pending.splice(0));
          if (i >= n || src[i] !== '\n') continue;
        }
        i++;
        continue;
      }
      const bol = i === 0 || src[i - 1] === '\n';
      if (bol && c === '=' && src.startsWith('=begin', i) && !isWord(src[i + 6])) {
        const m = /^=end(?:[ \t\r].*)?$/m.exec(src.slice(i + 6));
        const end = m ? i + 6 + m.index + m[0].length : n;
        if (!m) ok = false;
        comment(i, end);
        i = end;
        continue;
      }
      if (bol && c === '_' && /^__END__\r?(?:\n|$)/.test(src.slice(i, i + 9))) {
        comment(i, n);
        break;
      }
      if (c === '#') {
        let e = src.indexOf('\n', i);
        if (e < 0) e = n;
        comment(i, e);
        i = e;
        continue;
      }
      // `def /(x)`, `def %(y)`, `` def `(cmd) ``: an operator method's name, not the start of a literal.
      if ('/%`<>+-*!=~[^&|'.includes(c) && /\bdef\s+(?:[\w:]+\.)?$/.test(mask.slice(Math.max(0, i - 60), i).join(''))) {
        const op = /^(?:\[\]=?|<=>|===?|=~|!=|!~|<<|>>|<=|>=|\*\*|[-+!~]@|[-+*/%<>~^&|!`])/.exec(src.slice(i, i + 4));
        if (op) {
          i += op[0].length;
          continue;
        }
      }
      if (c === '"' || c === '`' || c === "'") {
        const e = body(i + 1, c, c, c !== "'");
        if (e >= n) ok = false;
        literal(i, e + 1, i + 1, e, false);
        i = e + 1;
        continue;
      }
      if (c === ':' && src[i - 1] !== ':' && src[i + 1] !== ':') {
        const q = src[i + 1];
        if (q === '"' || q === "'") {
          const e = body(i + 2, q, q, q === '"');
          if (e >= n) ok = false;
          literal(i, e + 1, i + 2, e, false);
          i = e + 1;
          continue;
        }
        // A setter's symbol (`:name=`), so the `=` isn't read as an operator before `if`.
        const setter = /^:[A-Za-z_]\w*=(?![=>~])/.exec(src.slice(i, i + 100));
        if (setter && !isWord(src[i - 1])) {
          lit.fill(1, i, i + setter[0].length);
          i += setter[0].length;
          continue;
        }
        const op = OP_SYMBOL.exec(src.slice(i + 1, i + 4));
        if (op && !/[\w)\]]/.test(src[i - 1] ?? '')) {
          lit.fill(1, i, i + 1 + op[0].length);
          i += 1 + op[0].length;
          continue;
        }
      }
      if (c === '$') {
        // `$&`, `$'`, `$-w`: special globals. Their punctuation reads as a word in the mask, so
        // `next $& if x` is a modifier and `$'` opens no string.
        const nx = src[i + 1];
        const len = nx === '-' ? 3 : nx !== undefined && !isWord(nx) && !/\s/.test(nx) ? 2 : 1;
        for (let k = i + 1; k < i + len && k < n; k++) if (mask[k] !== '\n') mask[k] = '_';
        i += len;
        continue;
      }
      if (c === '?') {
        const nx = src[i + 1];
        // Right after a word, `?` ends a method name (`def if?(x)`), even after a keyword.
        const state = nx !== undefined && !/\s/.test(nx) && !isWord(src[i - 1]) ? stateAt(i, BEG_WORDS) : 'end';
        // After a method name and a space, `on ?{ do` passes a char; `cond ?(a) : b` is still a ternary.
        const argChar = state === 'arg' && !isWord(nx) && !spacedColonFrom[Math.min(n, i + 2)];
        if (state === 'beg' || argChar) {
          const esc = nx === '\\';
          if (esc || !(isWord(nx) && isWord(src[i + 2]))) {
            const end = Math.min(n, i + (esc ? 3 : 2));
            literal(i, end, i + 1, end, true);
            i = end;
            continue;
          }
        }
      }
      if (c === '%') {
        const m = /^%([qQwWiIrsx]?)([^\w\s=])/.exec(src.slice(i, i + 3));
        if (m) {
          const state = stateAt(i, BEG_WORDS);
          if (state === 'beg' || state === 'arg') {
            const open = m[2]!;
            const close = Object.hasOwn(PAIRS, open) ? PAIRS[open]! : open;
            const e = body(i + m[0].length, open, close, m[1] === '' || /[QWIrx]/.test(m[1]!));
            if (e >= n) ok = false;
            let end = Math.min(n, e + 1);
            if (m[1] === 'r') while (end < n && /[a-z]/.test(src[end]!)) end++;
            literal(i, end, i, end, true);
            i = end;
            continue;
          }
        }
      }
      if (c === '/') {
        const state = stateAt(i, BEG_WORDS);
        let isRegex = state === 'beg';
        if (state === 'arg' && !/[\s=]/.test(src[i + 1] ?? ' ')) {
          const limit = nextNewline[i] ?? n;
          const e = body(i + 1, '/', '/', true, false, limit);
          if (e >= limit) {
            // This throwaway lookahead found no closing delimiter on the line. Nothing later on
            // that line can turn this same slash into a regex, so consume the rest once.
            i = limit;
            continue;
          }
          isRegex = true;
        }
        if (isRegex) {
          const e = body(i + 1, '/', '/', true);
          if (e >= n) ok = false;
          let end = Math.min(n, e + 1);
          while (end < n && /[imxounse]/.test(src[end]!)) end++;
          literal(i, end, i, end, true);
          i = end;
          continue;
        }
      }
      if (c === '<' && src[i + 1] === '<') {
        const m = /^<<([~-]?)(?:(["'`])([^"'`\n]+)\2|([A-Za-z_]\w*))/.exec(src.slice(i, i + 200));
        if (m) {
          const state = stateAt(i, BEG_WORDS);
          const id = m[3] ?? m[4]!;
          if (state === 'beg' || (state === 'arg' && (m[1] || m[2] || /^[A-Z_]/.test(id)))) {
            pending.push({ id, squiggly: !!m[1], at: i });
            literal(i, i + m[0].length, i, i + m[0].length, true);
            i += m[0].length;
            continue;
          }
        }
      }
      if (c === '(') parens.push(DEF_BEFORE_PARAMS.test(mask.slice(Math.max(0, i - 100), i).join('')));
      else if (c === ')' && parens.pop()) defParams.add(i);
      i++;
    }
  };

  const lexElixir = () => {
    /** A `"""` or `'''` heredoc whose opener ends at `j`: returns the offset of the closing quotes, or n. */
    const heredocClose = (j: number, q: string): number => {
      let p = src.indexOf('\n', j);
      while (p >= 0 && p < n) {
        const lineStart = p + 1;
        let k = lineStart;
        while (k < n && isBlank(src[k])) k++;
        if (src.startsWith(q, k)) return k;
        p = src.indexOf('\n', lineStart);
      }
      return n;
    };
    let i = 0;
    while (i < n) {
      const c = src[i]!;
      if (c === '#') {
        let e = src.indexOf('\n', i);
        if (e < 0) e = n;
        comment(i, e);
        i = e;
        continue;
      }
      if (c === '"' || c === "'") {
        const triple = c.repeat(3);
        if (src.startsWith(triple, i) && /^[ \t\r]*\n/.test(src.slice(i + 3, i + 200))) {
          const close = heredocClose(i + 3, triple);
          if (close >= n) ok = false;
          const end = Math.min(n, close + 3);
          literal(i, end, i + 3, close, false);
          i = end;
          continue;
        }
        const e = body(i + 1, c, c, true);
        if (e >= n) ok = false;
        literal(i, e + 1, i + 1, e, false);
        i = e + 1;
        continue;
      }
      if (c === '~' && /[A-Za-z]/.test(src[i + 1] ?? '')) {
        const m = /^~([a-z]|[A-Z][A-Za-z0-9]*)("""|'''|[/|"'([{<])/.exec(src.slice(i, i + 40));
        if (m) {
          const interp = /^[a-z]/.test(m[1]!);
          const open = m[2]!;
          let close: number;
          let end: number;
          if (open.length === 3) {
            close = heredocClose(i + m[0].length, open);
            end = Math.min(n, close + 3);
          } else {
            const shut = PAIRS[open] ?? open;
            close = body(i + m[0].length, shut, shut, interp, false);
            end = Math.min(n, close + 1);
          }
          if (close >= n) ok = false;
          while (end < n && /[A-Za-z0-9]/.test(src[end]!)) end++;
          literal(i, end, i, end, true);
          i = end;
          continue;
        }
      }
      if (c === '?' && !isWord(src[i - 1]) && i + 1 < n) {
        const end = Math.min(n, i + (src[i + 1] === '\\' ? 3 : 2));
        literal(i, end, i + 1, end, true);
        i = end;
        continue;
      }
      if (c === ':' && (src[i + 1] === '"' || src[i + 1] === "'") && src[i - 1] !== ':') {
        const q = src[i + 1]!;
        const e = body(i + 2, q, q, true);
        if (e >= n) ok = false;
        literal(i, e + 1, i + 2, e, false);
        i = e + 1;
        continue;
      }
      i++;
    }
  };

  if (lang === 'ruby') lexRuby();
  else lexElixir();
  for (let k = 0; k < n; k++) {
    if (code[k] === '\r') code[k] = ' ';
    if (mask[k] === '\r') mask[k] = ' ';
  }
  const C = code.join('');
  const M = mask.join('');

  // Position indexes used by the lexer and statement splitter. They turn navigation over a long
  // whitespace run or a long line into one lookup instead of restarting a scan at each newline or
  // character literal.
  const prevNonSpace = new Int32Array(n + 1);
  prevNonSpace.fill(-1);
  let previous = -1;
  for (let k = 0; k < n; k++) {
    prevNonSpace[k] = previous;
    if (!/\s/.test(M[k]!)) previous = k;
  }
  prevNonSpace[n] = previous;
  const nextNonSpace = new Int32Array(n + 1);
  nextNonSpace.fill(n);
  let next = n;
  for (let k = n - 1; k >= 0; k--) {
    if (!/\s/.test(M[k]!)) next = k;
    nextNonSpace[k] = next;
  }
  nextNonSpace[n] = n;
  const wordStartAt = new Int32Array(n + 1);
  wordStartAt.fill(-1);
  let wordStart = -1;
  for (let k = 0; k < n; k++) {
    if (isWord(M[k])) {
      if (k === 0 || !isWord(M[k - 1])) wordStart = k;
      wordStartAt[k] = wordStart;
    } else wordStart = -1;
  }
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

  // ---------------------------------------------------------------- pass 2: openers, clauses and ends

  const CONT = lang === 'ruby' ? RUBY_CONT : ELIXIR_CONT;
  /** A line that ends at `nl` leaves its expression unfinished. */
  const continues = (nl: number): boolean => {
    const p = prevNonSpace[Math.min(n, Math.max(0, nl))] ?? -1;
    if (p < 0) return false;
    const c = M[p]!;
    if (lit[p] || c === '"' || c === "'") return false;
    if ((c === '?' || c === '!') && isWord(M[p - 1])) return false;
    if (CONT.has(c)) return true;
    if (isWord(c)) {
      const s = wordStartAt[p] ?? -1;
      if (s < 0) return false;
      const w = M.slice(s, p + 1);
      if (M[s - 1] === '.' || M[s - 1] === ':') return false;
      return w === 'and' || w === 'or' || w === 'not' || (lang === 'elixir' && (w === 'when' || w === 'in'));
    }
    return false;
  };
  /** The next line starts by continuing the expression (`.method`, `|> f()`, `&& x`). */
  const joinsNext = (nl: number, to: number): boolean => {
    const k = nextNonSpace[Math.min(n, Math.max(0, nl))] ?? n;
    if (k >= to) return false;
    const rest = M.slice(k, k + 6);
    return lang === 'ruby' ? /^(?:\.(?!\.)|&\.|&&|\|\||[)\]}])/.test(rest) : /^(?:\|>|\.(?!\.)|[)\]}]|\+\+|<>|&&|\|\||(?:and|or|when)\b)/.test(rest);
  };

  /** A word at `k` used as a keyword: not a method call (`x.end`), a symbol (`:end`) or a label (`end:`). */
  const keywordAt = (k: number, len: number): boolean => {
    const before = M[k - 1];
    if (before === '.' && M[k - 2] !== '.') return false;
    // A method called after a dot that ends the previous line: `specs.\n  for(deps)`.
    let p = k - 1;
    while (p >= 0 && /\s/.test(M[p]!)) p--;
    if (p < k - 1 && M[p] === '.' && M[p - 1] !== '.') return false;
    // `alias def default`, `undef end_tag, if`: method names, not keywords.
    if (lang === 'ruby' && ALIASING.test(M.slice(Math.max(0, k - 200), k))) return false;
    if (before === ':' || before === '@' || before === '$') return false;
    const after = M[k + len];
    if (after === ':' && M[k + len + 1] !== ':') return false;
    if (after === '?' || (after === '!' && M[k + len + 1] !== '=')) return false;
    return true;
  };
  const wordAt = (k: number): string => {
    let e = k;
    while (e < n && isWord(M[e])) e++;
    return M.slice(k, e);
  };

  /** Where a header that starts at `from` ends: a newline, `;`, `then`, or the `do` of a loop. */
  const scanHeader = (from: number, stops: Set<string>, loop: boolean): { end: number; loopDo?: number } => {
    let depth = 0;
    let j = from;
    while (j < n) {
      const ch = M[j]!;
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') {
        if (depth === 0) return { end: j };
        depth--;
      } else if (depth === 0) {
        if (ch === ';') return { end: j + 1 };
        if (ch === '\n' && !continues(j)) return { end: j };
        if (/[a-z]/.test(ch) && !isWord(M[j - 1])) {
          const w = wordAt(j);
          if (stops.has(w) && keywordAt(j, w.length)) {
            if (w === 'then') return { end: j + 4 };
            if (w === 'do' && loop) return { end: j + 2, loopDo: j };
            return { end: j };
          }
          j += w.length;
          continue;
        }
      }
      j++;
    }
    return { end: n };
  };
  const COND_STOPS = new Set(['then', 'end']);
  const CASE_STOPS = new Set(['when', 'in', 'then', 'end']);
  const LOOP_STOPS = new Set(['do', 'end']);
  const NO_STOPS = new Set<string>();

  /** Block parameters `|a, b|` right after `from`, skipped. */
  const params = (from: number): number => {
    let j = from;
    while (j < n && isBlank(M[j])) j++;
    if (M[j] !== '|') return from;
    if (M[j + 1] === '|') return j + 2;
    const close = M.indexOf('|', j + 1);
    return close < 0 ? from : close + 1;
  };

  /** The end of a `def` header, or null for a one-line `def x = expr`, which has no `end`. */
  /** The header of the `def` at `k`; `headerEnd` is -1 for an endless def. */
  const defHeader = (k: number): { headerEnd: number; nameEnd: number } => {
    let j = k + 3;
    while (j < n && isBlank(M[j])) j++;
    const m = DEF_NAME.exec(M.slice(j, j + 200));
    if (!m) return { headerEnd: scanHeader(k + 3, NO_STOPS, false).end, nameEnd: k + 3 };
    const name = m[0];
    let p = j + name.length;
    let q = p;
    while (q < n && isBlank(M[q])) q++;
    let parens = false;
    if (M[q] === '(') {
      const close = matching(M, q);
      if (close > 0) {
        p = close + 1;
        parens = true;
      }
    }
    let r = p;
    while (r < n && isBlank(M[r])) r++;
    const setter = /^(?:\w+\.)?[A-Za-z_]\w*=$/.test(name);
    if (M[r] === '=' && !'=~>'.includes(M[r + 1] ?? '') && !setter) return { headerEnd: -1, nameEnd: j + name.length };
    return { headerEnd: parens ? p : scanHeader(p, NO_STOPS, false).end, nameEnd: j + name.length };
  };

  // `braceIsCall` is consulted while pass 2 is pairing blocks. Build the parenthesis pairs before
  // that pass so it never walks back through a long expression for every `{`.
  const parenMatch = new Int32Array(n + 1);
  parenMatch.fill(-1);
  const parenStack: number[] = [];
  for (let p = 0; p < n; p++) {
    if (M[p] === '(') parenStack.push(p);
    else if (M[p] === ')' && parenStack.length) {
      const open = parenStack.pop()!;
      parenMatch[open] = p;
      parenMatch[p] = open;
    }
  }

  /** A `{` opens a block given to a call (`expect {`), a lambda's body (`-> {`) or a hash. */
  const braceIsCall = (k: number): boolean => {
    const j = prevNonSpace[Math.min(n, Math.max(0, k))] ?? -1;
    if (j < 0) return false;
    const ch = M[j]!;
    if (ch === '>' && M[j - 1] === '-') return false;
    if (ch === ')') {
      const p = parenMatch[j] ?? -1;
      if (p < 0) return true;
      const q = prevNonSpace[p] ?? -1;
      return !(M[q] === '>' && M[q - 1] === '-');
    }
    if (ch === ']') return true;
    if (!isWord(ch) && !((ch === '?' || ch === '!') && isWord(M[j - 1]))) return false;
    let s = ch === '?' || ch === '!' ? j - 1 : j;
    while (s > 0 && isWord(M[s - 1])) s--;
    const w = M.slice(s, j + 1);
    return !/^\d/.test(w) && !BEG_WORDS.has(w);
  };

  const groups = new Map<number, Group>();
  const stack: Group[] = [];
  const push = (g: Group) => {
    groups.set(g.at, g);
    stack.push(g);
  };
  const close = (k: number, brace: boolean) => {
    const top = stack[stack.length - 1];
    if (!top || (top.kw === '{') !== brace) {
      ok = false;
      return;
    }
    stack.pop();
    top.endAt = k;
  };

  let k = 0;
  while (k < n) {
    const ch = M[k]!;
    if (lang === 'ruby' && ch === '{') {
      push({ kw: '{', at: k, headerEnd: params(k + 1), mids: [], endAt: n, call: braceIsCall(k) });
      k++;
      continue;
    }
    if (lang === 'ruby' && ch === '}') {
      close(k, true);
      k++;
      continue;
    }
    if (!/[A-Za-z_]/.test(ch) || isWord(M[k - 1])) {
      k++;
      continue;
    }
    const w = wordAt(k);
    const after = k + w.length;
    if (!keywordAt(k, w.length)) {
      k = after;
      continue;
    }
    const top = stack[stack.length - 1];
    if (w === 'end') close(k, false);
    else if (lang === 'elixir') {
      if (w === 'do' || w === 'fn') push({ kw: w, at: k, headerEnd: after, mids: [], endAt: n });
      else if (ELIXIR_MIDS.has(w) && top?.kw === 'do') top.mids.push({ kw: w, at: k, headerEnd: after });
    } else if (w === 'do') {
      if (top && top.loopDo === k) top.loopDo = undefined;
      else push({ kw: 'do', at: k, headerEnd: params(after), mids: [], endAt: n });
    } else if (w === 'def') {
      // An endless `def x = expr` opens nothing, but its name (`def class = ...`) is still no keyword.
      const h = defHeader(k);
      if (h.headerEnd >= 0) push({ kw: 'def', at: k, headerEnd: h.headerEnd, mids: [], endAt: n });
      k = Math.max(after, h.nameEnd);
      continue;
    } else if (w === 'class' || w === 'module') {
      push({ kw: w, at: k, headerEnd: scanHeader(after, NO_STOPS, false).end, mids: [], endAt: n });
    } else if (w === 'begin') {
      push({ kw: w, at: k, headerEnd: after, mids: [], endAt: n });
    } else if (w === 'case') {
      push({ kw: w, at: k, headerEnd: scanHeader(after, CASE_STOPS, false).end, mids: [], endAt: n });
    } else if (w === 'for' || ((w === 'while' || w === 'until') && stateAt(k, STMT_WORDS) === 'beg')) {
      const h = scanHeader(after, LOOP_STOPS, true);
      push({ kw: w, at: k, headerEnd: h.end, mids: [], endAt: n, loopDo: h.loopDo });
    } else if ((w === 'if' || w === 'unless') && stateAt(k, STMT_WORDS) === 'beg') {
      push({ kw: w, at: k, headerEnd: scanHeader(after, COND_STOPS, false).end, mids: [], endAt: n });
    } else if (top && top.kw !== '{' && RUBY_MIDS.get(w)?.has(top.kw)) {
      // `x rescue nil` and `x in pattern` are modifiers, not clauses.
      if ((w === 'rescue' || w === 'in') && stateAt(k, STMT_WORDS) !== 'beg') {
        k = after;
        continue;
      }
      const headerEnd = w === 'else' || w === 'ensure' ? after : scanHeader(after, COND_STOPS, false).end;
      top.mids.push({ kw: w, at: k, headerEnd });
    }
    k = after;
  }
  if (stack.length) ok = false;

  // Brackets must pair up too. Literals are blank in the mask, so `?(` and `%w(` don't count.
  const brackets: string[] = [];
  const PAIR: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < n && ok; i++) {
    const ch = M[i]!;
    if (ch === '(' || ch === '[' || ch === '{') brackets.push(ch);
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (brackets.pop() !== PAIR[ch]) ok = false;
    }
  }
  if (brackets.length) ok = false;

  // ---------------------------------------------------------------- pass 3: statements and blocks

  const parse = (from: number, to: number, depth: number): Stmt[] => {
    if (depth > 200) {
      ok = false;
      return [];
    }
    const out: Stmt[] = [];
    let start = -1;
    let prevEnd = from;
    let paren = 0;
    let headFrom = -1;
    let blocks: EBlock[] = [];
    /** Ends the statement at `end`, trimming trailing space but not below `keep` (a heredoc's body is blank in the mask). */
    const finish = (end: number, keep = start) => {
      if (start < 0) return;
      let e = end;
      while (e > Math.max(start, keep) && /\s/.test(M[e - 1]!)) e--;
      out.push({ start, end: e, line: lineAt(start), endLine: lineAt(Math.max(start, e - 1)), code: C.slice(start, e), mask: M.slice(start, e), lead: src.slice(prevEnd, start), blocks });
      prevEnd = end;
      start = -1;
      blocks = [];
      paren = 0;
    };
    let k = from;
    while (k < to) {
      const ch = M[k]!;
      if (/\s/.test(ch)) {
        if (ch === '\n' && start >= 0 && paren === 0 && !lit[k] && !continues(k) && !joinsNext(k, to)) {
          const h = heredocAfter.get(k);
          if (h !== undefined && h > k && h <= to) {
            finish(h, h);
            k = h;
            continue;
          }
          finish(k);
        }
        k++;
        continue;
      }
      if (start < 0) {
        start = k;
        headFrom = k;
      }
      const g = groups.get(k);
      if (g) {
        const endAt = Math.min(g.endAt, to);
        const brace = g.kw === '{';
        const parts = [{ kw: g.kw, at: g.at, head: headFrom, headerEnd: g.headerEnd }, ...g.mids.map((m) => ({ kw: m.kw, at: m.at, head: m.at, headerEnd: m.headerEnd }))];
        parts.forEach((p, i) => {
          const shut = Math.min(i + 1 < parts.length ? parts[i + 1]!.at : endAt, endAt);
          const he = Math.max(Math.min(p.headerEnd, shut), p.at + 1);
          const headEnd = brace && i === 0 ? g.at : he;
          blocks.push({
            open: he - 1,
            close: shut,
            line: lineAt(p.at),
            head: M.slice(p.head, headEnd).trim(),
            headCode: C.slice(p.head, headEnd).trim(),
            body: parse(he, shut, depth + 1),
            kw: p.kw,
            at: p.at,
            endAt: g.endAt,
            groupAt: g.at,
            call: g.call,
          });
        });
        k = Math.min(to, endAt + (brace ? 1 : 3));
        headFrom = k;
        continue;
      }
      if (ch === '(' || ch === '[' || (lang === 'elixir' && ch === '{')) paren++;
      else if (ch === ')' || ch === ']' || (lang === 'elixir' && ch === '}')) paren = Math.max(0, paren - 1);
      else if (ch === ';' && paren === 0) {
        finish(k + 1);
        k++;
        continue;
      }
      k++;
    }
    finish(to);
    return out;
  };

  let stmts: Stmt[] = [];
  try {
    stmts = parse(0, n, 0);
  } catch {
    ok = false;
  }
  return { ok, code: C, mask: M, body: stmts, lineAt, src, lang, heredocs };
}

// ------------------------------------------------------------------ helpers for readers

/** The blocks of a statement that open a construct (the first clause of each), in order. */
export const openers = (s: Stmt): EBlock[] => (s.blocks as EBlock[]).filter((b) => b.at === b.groupAt);

/** All clauses of the construct that `b` opens. */
export const clausesOf = (s: Stmt, b: EBlock): EBlock[] => (s.blocks as EBlock[]).filter((x) => x.groupAt === b.groupAt);

/**
 * The statement with the insides of its blocks blanked in the mask (keeping `do`, `fn`, `{`,
 * `end` and `}`), so commas, operators and keywords inside them don't count.
 */
export function flat(s: Stmt): Ex {
  const m = s.mask.split('');
  for (const b of openers(s)) {
    const from = b.at - s.start + b.kw.length;
    const to = Math.min(b.endAt, s.end) - s.start;
    for (let i = Math.max(0, from); i < to && i < m.length; i++) if (m[i] !== '\n') m[i] = ' ';
  }
  return { code: s.code, mask: m.join('') };
}

/** One call of a chain: `expect(x)`, `to eq 1`, `assert_raises(Error) { ... }`. */
export interface Call {
  /** The name, with any receiver path that has no call of its own (`RSpec.describe`, `x.should`). */
  name: string;
  args: Ex[];
  /** The arguments were in brackets. */
  paren: boolean;
  /** The body of a block given to the call (`{ ... }` or `do ... end`), without its parameters. */
  block: Ex | null;
  /** Offset of the call in the text read. */
  at: number;
}

const KEYWORD_OPS = new Set(['if', 'unless', 'while', 'until', 'rescue', 'and', 'or', 'then', 'do', 'end', 'in', 'when', 'else', 'elsif', 'not']);
const MODIFIERS = /^(?:if|unless|while|until|rescue)\b/;

/** A word at `k` of masked text, standing alone. */
const wordIs = (m: string, k: number, w: string) => m.startsWith(w, k) && !isWord(m[k - 1]) && !isWord(m[k + w.length]) && m[k + w.length] !== ':' && m[k - 1] !== '.' && m[k - 1] !== ':';

/** Index of the first standalone `w` at bracket depth 0, from `from`, or -1. */
function topWord(m: string, from: number, w: string): number {
  let depth = 0;
  for (let k = from; k < m.length; k++) {
    const ch = m[k]!;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && wordIs(m, k, w)) return k;
  }
  return -1;
}

/** A block attached at `k` (after spaces): `{ |x| ... }` or `do |x| ... end`. Expects text from flat(). */
function blockAt(e: Ex, k: number, lang: EndLang): { body: Ex; end: number } | null {
  const m = e.mask;
  let g = k;
  while (g < m.length && /[ \t]/.test(m[g]!)) g++;
  let open = -1;
  let close = -1;
  if (lang === 'ruby' && m[g] === '{') {
    open = g + 1;
    close = matching(m, g);
    if (close < 0) return null;
  } else if (wordIs(m, g, 'do')) {
    open = g + 2;
    const shut = /\bend\b/.exec(m.slice(open));
    if (!shut) return null;
    close = open + shut.index;
  } else return null;
  let from = open;
  if (lang === 'ruby') {
    let p = open;
    while (p < close && /\s/.test(m[p]!)) p++;
    if (m[p] === '|') {
      const q = m.indexOf('|', p + 1);
      if (q > 0 && q < close) from = q + 1;
    }
  }
  // The mask of a block's body is blank in flat() text, so trim by the code.
  const raw = e.code.slice(from, close);
  const lead = raw.length - raw.trimStart().length;
  const len = raw.trim().length;
  return { body: { code: raw.slice(lead, lead + len), mask: e.mask.slice(from + lead, from + lead + len) }, end: close + (m[close] === '}' ? 1 : 3) };
}

/** Whether a paren-less argument starts after the spaces at `k`. */
function argStarts(m: string, k: number, lang: EndLang): boolean {
  if (!/[ \t]/.test(m[k] ?? '')) return false;
  let g = k;
  while (g < m.length && /[ \t]/.test(m[g]!)) g++;
  const c = m[g];
  const nx = m[g + 1] ?? '';
  if (c === undefined) return false;
  if (c === '"' || c === "'" || c === '`' || c === '[' || c === '(' || c === '@' || c === '$' || /\d/.test(c)) return true;
  if (c === ':') return /[\w"':]/.test(nx);
  if (/[A-Za-z_]/.test(c)) {
    const w = /^\w+/.exec(m.slice(g))![0];
    return !KEYWORD_OPS.has(w) || m[g + w.length] === ':';
  }
  if (lang === 'elixir' && (c === '%' || c === '^' || c === '{' || (c === '<' && nx === '<'))) return true;
  // `assert ! x`: `!` alone is never a binary operator.
  if (c === '!' && nx !== '=' && nx !== '~') return true;
  if ('-+*&!~'.includes(c)) return nx !== '' && !/\s/.test(nx) && !/^(?:&&|\|\||!=|!~|\+=|-=|\*=|&=|\*\*=)/.test(m.slice(g, g + 3));
  return false;
}

/**
 * The call chain at the start of `e`, which should come from flat(): `expect(x).to eq 1` is
 * `expect(x)` then `to` with the argument `eq 1`. Arguments without brackets run to the end of the
 * text, a `do` block, or a modifier such as ` if cond`.
 */
export function calls(e: Ex, lang: EndLang): { links: Call[]; end: number } {
  const m = e.mask;
  const IDENT = lang === 'ruby' ? /^(?:@@?|\$)?[A-Za-z_]\w*[?!]?/ : /^[A-Za-z_]\w*[?!]?/;
  const links: Call[] = [];
  let k = 0;
  while (k < m.length && /\s/.test(m[k]!)) k++;
  if (m.startsWith('::', k)) k += 2;
  let name = '';
  let at = k;
  for (;;) {
    const id = IDENT.exec(m.slice(k, k + 200));
    if (!id) break;
    if (!name) at = k;
    name += id[0];
    k += id[0].length;
    let args: Ex[] | null = null;
    let paren = false;
    if (m[k] === '(') {
      const close = matching(m, k);
      if (close < 0) break;
      args = argsOf(sliceEx(e, k + 1, close));
      paren = true;
      k = close + 1;
    }
    while (m[k] === '[') {
      const close = matching(m, k);
      if (close < 0) break;
      name += '[]';
      k = close + 1;
    }
    const b = blockAt(e, k, lang);
    if (b) k = b.end;
    if (args || b) {
      links.push({ name, args: args ?? [], paren, block: b?.body ?? null, at });
      name = '';
    }
    // `a.b`, `a\n  .b`, `a&.b`, `A::B`; but `assert_equal ::Foo, x` passes `::Foo`.
    const acc = /^(?:\s*(&\.|\.(?!\.))|(::))\s*/.exec(m.slice(k, k + 40));
    if (acc && IDENT.test(m.slice(k + acc[0].length))) {
      if (name) name += acc[2] ? '::' : '.';
      k += acc[0].length;
      continue;
    }
    if (!args && !b && name && argStarts(m, k, lang)) {
      let stop = m.length;
      let depth = 0;
      for (let p = k; p < m.length; p++) {
        const ch = m[p]!;
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
        else if (depth === 0 && /\s/.test(m[p - 1] ?? '') && (wordIs(m, p, 'do') || (lang === 'ruby' && MODIFIERS.test(m.slice(p, p + 7)) && wordIs(m, p, /^\w+/.exec(m.slice(p))![0])))) {
          stop = p;
          break;
        }
      }
      const block = wordIs(m, stop, 'do') ? blockAt(e, stop, lang) : null;
      links.push({ name, args: argsOf(sliceEx(e, k, stop)), paren: false, block: block?.body ?? null, at });
      name = '';
      k = block ? block.end : stop;
    }
    break;
  }
  if (name) links.push({ name, args: [], paren: false, block: null, at });
  return { links, end: k };
}

/** Text after a top-level modifier (`x if y`) is dropped; returns the text before it. */
export function withoutModifier(e: Ex): { e: Ex; modifier: string | null } {
  for (const w of ['if', 'unless', 'while', 'until', 'rescue']) {
    const k = topWord(e.mask, 1, w);
    if (k > 0 && /\s/.test(e.mask[k - 1]!)) return { e: sliceEx(e, 0, k), modifier: w };
  }
  return { e, modifier: null };
}

export { topWord };

/** The value of a string literal (`"x"`, `'x'`, `%q(x)`), or null. */
export function stringValue(code: string): string | null {
  const t = code.trim();
  const m = /^"((?:[^"\\]|\\.)*)"$/s.exec(t) ?? /^'((?:[^'\\]|\\.)*)'$/s.exec(t) ?? /^%[qQ]?([([{<|!/])([^]*)$/.exec(t);
  if (!m) return null;
  if (m.length === 3) {
    const close = PAIRS[m[1]!] ?? m[1]!;
    return m[2]!.endsWith(close) ? m[2]!.slice(0, -1) : null;
  }
  return m[1]!;
}

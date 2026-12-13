/**
 * Preprocessor lines (`#if`, `#region`, `#pragma`, `#define` in C# and Objective-C) are code to the
 * brace reader but not statements, and an `#if` with an `#else` can hold two versions of the same
 * opening line, which would leave the braces unbalanced. This blanks every directive line, and
 * the branches the compiler is known not to read or that the reader leaves out: an `#if false` or
 * `#if 0` branch, and every `#elif` and `#else` branch after one that was read. Offsets and line
 * numbers stay the same.
 *
 * `mask` is the text with comments and string contents blanked, so a `#` inside them isn't taken
 * for a directive. When the `#if`s and `#endif`s don't pair up, only the directive lines are blanked.
 */
export function blankDirectives(text: string, mask: string, continuation: boolean, only?: RegExp): string {
  const { lines, directives } = scanDirectives(text, mask, continuation, only);
  const blankLine = new Uint8Array(lines.length);
  for (const d of directives) for (let i = d.first; i <= d.last; i++) blankLine[i] = 1;

  // Branches: each frame is one #if ... #endif.
  const branchBlank = new Uint8Array(lines.length);
  const isFalse = (cond: string) => /^\(?\s*(false|0)\s*\)?$/.test(cond.replace(/\s+/g, ' ').trim());
  const stack: Array<{ start: number; active: boolean; taken: boolean }> = [];
  let balanced = true;
  const close = (endLine: number) => {
    const f = stack[stack.length - 1]!;
    if (!f.active) for (let i = f.start; i < endLine; i++) branchBlank[i] = 1;
  };
  for (const d of directives) {
    if (/^if(n?def)?$/.test(d.word)) {
      const active = !(d.word === 'if' && isFalse(d.rest));
      stack.push({ start: d.last + 1, active, taken: active });
    } else if (/^(elif|elseif|elifdef|elifndef|else)$/.test(d.word)) {
      if (!stack.length) {
        balanced = false;
        break;
      }
      close(d.first);
      const f = stack[stack.length - 1]!;
      f.active = !f.taken && !((d.word === 'elif' || d.word === 'elseif') && isFalse(d.rest));
      f.taken ||= f.active;
      f.start = d.last + 1;
    } else if (d.word === 'endif') {
      if (!stack.length) {
        balanced = false;
        break;
      }
      close(d.first);
      stack.pop();
    }
  }
  if (stack.length) balanced = false;

  const out = text.split('');
  for (let i = 0; i < lines.length; i++) {
    if (!blankLine[i] && !(balanced && branchBlank[i])) continue;
    const { from: a, to: b } = lines[i]!;
    for (let k = a; k < b; k++) if (out[k] !== '\r') out[k] = ' ';
  }
  return out.join('');
}

interface Directive {
  first: number;
  last: number;
  word: string;
  rest: string;
}

function scanDirectives(text: string, mask: string, continuation: boolean, only?: RegExp): {
  lines: Array<{ from: number; to: number }>;
  directives: Directive[];
} {
  if (mask === text) {
    const safe = text.split('');
    let k = 0;
    while (k < text.length) {
      if (text[k] === '/' && text[k + 1] === '*') {
        const close = text.indexOf('*/', k + 2);
        const end = close < 0 ? text.length : close + 2;
        for (let j = k; j < end; j++) if (safe[j] !== '\n') safe[j] = ' ';
        k = end;
      } else if (text[k] === '/' && text[k + 1] === '/') {
        const end = text.indexOf('\n', k + 2);
        const stop = end < 0 ? text.length : end;
        for (let j = k; j < stop; j++) safe[j] = ' ';
        k = stop;
      } else if (text[k] === '"' || text[k] === "'") {
        let j = k + 1;
        while (j < text.length && text[j] !== '\n') {
          if (text[j] === '\\') j += 2;
          else if (text[j] === text[k]) {
            j++;
            break;
          } else j++;
        }
        for (let p = k + 1; p < j; p++) if (safe[p] !== '\n') safe[p] = ' ';
        k = j;
      } else k++;
    }
    mask = safe.join('');
  }
  const lines: Array<{ from: number; to: number }> = [];
  let from = 0;
  for (let k = 0; k <= text.length; k++) {
    if (k === text.length || text[k] === '\n') {
      lines.push({ from, to: k });
      from = k + 1;
    }
  }
  const directives: Directive[] = [];
  for (let i = 0; i < lines.length; i++) {
    const { from: a, to: b } = lines[i]!;
    const m = /^[ \t]*#/.exec(mask.slice(a, b));
    if (!m) continue;
    let last = i;
    // `#define X \` goes on to the next line.
    while (continuation && last + 1 < lines.length && /\\[ \t\r]*$/.test(text.slice(lines[last]!.from, lines[last]!.to))) last++;
    // The syntax reader has already blanked comments and string contents in
    // `mask`; taking the rest from it avoids a nested comment regex over a
    // potentially very long directive line.
    const body = mask.slice(a + m[0].length, lines[last]!.to);
    const w = /^\s*(\w*)/.exec(body)!;
    // Swift keeps `#expect(...)` and other macros at the start of a line: those are code.
    if (only && !only.test(w[1]!)) continue;
    directives.push({ first: i, last, word: w[1]!, rest: body.slice(w[0].length).trim() });
    i = last;
  }
  return { lines, directives };
}

/** Lines in a branch whose condition is not provably true. */
export function unknownConditionalLines(text: string, mask = text, continuation = false, only?: RegExp): Set<number> {
  const { lines, directives } = scanDirectives(text, mask, continuation, only);
  const result = new Set<number>();
  const knownTrue = (word: string, rest: string): boolean => {
    const cond = rest.replace(/\s+/g, ' ').trim();
    if (word === 'if') return /^(?:1|true|DEBUG|defined\(\s*DEBUG\s*\))$/.test(cond);
    if (word === 'ifdef') return cond === 'DEBUG';
    if (word === 'ifndef') return false;
    return false;
  };
  const knownFalse = (word: string, rest: string): boolean => {
    const cond = rest.replace(/\s+/g, ' ').trim();
    if (word === 'if') return /^(?:0|false|!\s*DEBUG|!\s*defined\(\s*DEBUG\s*\))$/.test(cond);
    if (word === 'ifdef') return false;
    if (word === 'ifndef') return cond === 'DEBUG';
    return false;
  };
  const stack: Array<{ start: number; unknown: boolean; active: boolean; taken: boolean }> = [];
  const mark = (to: number) => {
    const f = stack[stack.length - 1];
    if (f?.unknown && f.active) for (let i = f.start; i < to; i++) result.add(i);
  };
  for (const d of directives) {
    if (/^if(n?def)?$/.test(d.word)) {
      const active = !knownFalse(d.word, d.rest);
      stack.push({ start: d.last + 1, unknown: !knownTrue(d.word, d.rest) && !knownFalse(d.word, d.rest), active, taken: active });
    } else if (/^(elif|elseif|elifdef|elifndef|else)$/.test(d.word) && stack.length) {
      mark(d.first);
      const f = stack[stack.length - 1]!;
      const active = !f.taken && (d.word === 'else' ? true : !knownFalse(d.word === 'elseif' ? 'if' : d.word, d.rest));
      f.active = active;
      f.taken ||= active;
      f.start = d.last + 1;
      if (active && d.word !== 'else') f.unknown = !knownTrue(d.word === 'elseif' ? 'if' : d.word, d.rest);
    } else if (d.word === 'endif' && stack.length) {
      mark(d.first);
      stack.pop();
    }
  }
  return new Set([...result].filter((line) => line >= 0 && line < lines.length));
}

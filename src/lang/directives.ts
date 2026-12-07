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
  const lines: Array<{ from: number; to: number }> = [];
  let from = 0;
  for (let k = 0; k <= text.length; k++) {
    if (k === text.length || text[k] === '\n') {
      lines.push({ from, to: k });
      from = k + 1;
    }
  }
  interface Directive {
    first: number;
    last: number;
    word: string;
    rest: string;
  }
  const directives: Directive[] = [];
  for (let i = 0; i < lines.length; i++) {
    const { from: a, to: b } = lines[i]!;
    const m = /^[ \t]*#/.exec(mask.slice(a, b));
    if (!m) continue;
    let last = i;
    // `#define X \` goes on to the next line.
    while (continuation && last + 1 < lines.length && /\\[ \t\r]*$/.test(text.slice(lines[last]!.from, lines[last]!.to))) last++;
    const body = text.slice(a + m[0].length, lines[last]!.to);
    const w = /^\s*(\w*)/.exec(body)!;
    // Swift keeps `#expect(...)` and other macros at the start of a line: those are code.
    if (only && !only.test(w[1]!)) continue;
    directives.push({ first: i, last, word: w[1]!, rest: body.slice(w[0].length).replace(/\/\/.*$|\/\*.*?\*\//g, '').trim() });
    i = last;
  }
  const blankLine = new Uint8Array(lines.length);
  for (const d of directives) for (let i = d.first; i <= d.last; i++) blankLine[i] = 1;

  // Branches: each frame is one #if ... #endif.
  const branchBlank = new Uint8Array(lines.length);
  const isFalse = (cond: string) => /^\(?\s*(false|0)\s*\)?$/.test(cond);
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

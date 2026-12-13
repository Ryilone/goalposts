import type { Assertion, Strength } from '../testModel.js';
import { alwaysEqual, check, conditionChecks, isLiteral, symmetric, type Check } from './build.js';
import { argsOf, chain, lastName, matching, norm, quoted, sliceEx, splitTop, trimEx, walk, type Block, type Ex, type Lit, type Source, type Stmt } from './source.js';

/**
 * What Java, Kotlin and Scala tests share: their literal readers, annotations, and the assertion
 * libraries that run on every JVM language (JUnit 4 and 5, TestNG, AssertJ, Google Truth,
 * Hamcrest, Mockito, kotest's and ScalaTest's matchers). Each language's reader finds the tests
 * and hands statements here to read their checks.
 */

// ------------------------------------------------------------------ literal readers

/**
 * A string closed by `q` whose `${ ... }` templates may hold braces and strings of their own
 * (Kotlin strings, Scala interpolators). `$$` is a literal dollar in Scala. A single-quoted string
 * that reaches the end of its line stops there, as `quoted` does.
 */
export function templated(
  src: string,
  i: number,
  q: '"' | '"""',
  opts: { escapes: boolean; templates: boolean; dollarEscape?: boolean; inner: (src: string, k: number) => Lit | null },
): Lit {
  const n = src.length;
  const from = i + q.length;
  let j = from;
  while (j < n) {
    const c = src[j]!;
    if (opts.escapes && c === '\\') {
      j += 2;
      continue;
    }
    if (q === '"' && c === '\n') return { end: j, from, to: j };
    if (opts.templates && c === '$') {
      if (opts.dollarEscape && src[j + 1] === '$') {
        j += 2;
        continue;
      }
      if (src[j + 1] === '{') {
        j = templateEnd(src, j + 2, opts.inner);
        continue;
      }
    }
    if (src.startsWith(q, j)) {
      if (q === '"""') {
        // Extra quotes before the closing three belong to the string: `"""a""""` holds `a"`.
        let e = j + 3;
        while (src[e] === '"') e++;
        return { end: e, from, to: e - 3 };
      }
      return { end: j + 1, from, to: j };
    }
    j++;
  }
  return { end: n, from, to: n };
}

/** Just past the `}` that closes a `${` template whose inside starts at `k`. */
function templateEnd(src: string, k: number, inner: (src: string, k: number) => Lit | null): number {
  let depth = 1;
  while (k < src.length) {
    const c = src[k]!;
    if (c === '"' || c === "'" || c === '`') {
      const lit = inner(src, k);
      if (lit) {
        k = Math.max(lit.end, k + 1);
        continue;
      }
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return k + 1;
    }
    k++;
  }
  return src.length;
}

/**
 * `import a.b.*` with the star made `_`, same length. A line that ends with `*` continues on the
 * next in Kotlin and Scala, which would join the import to the class after it. This is deliberately
 * a line scan: the old expression let its two whitespace loops revisit the same run of spaces.
 */
export function importStars(text: string): string {
  const chars = text.split('');
  let from = 0;
  for (let end = 0; end <= text.length; end++) {
    if (end !== text.length && text[end] !== '\n') continue;
    let lineEnd = end;
    if (lineEnd > from && text[lineEnd - 1] === '\r') lineEnd--;
    let k = from;
    while (k < lineEnd && (text[k] === ' ' || text[k] === '\t')) k++;
    if (text.startsWith('import', k) && (text[k + 6] === ' ' || text[k + 6] === '\t')) {
      k += 6;
      while (k < lineEnd && (text[k] === ' ' || text[k] === '\t')) k++;
      let codeEnd = lineEnd;
      for (let j = k; j + 1 < lineEnd; j++) {
        if (text[j] === '/' && text[j + 1] === '/') {
          codeEnd = j;
          break;
        }
      }
      while (codeEnd > k && (text[codeEnd - 1] === ' ' || text[codeEnd - 1] === '\t')) codeEnd--;
      if (codeEnd > k && text[codeEnd - 1] === '*' && codeEnd > k + 1 && text[codeEnd - 2] === '.') chars[codeEnd - 1] = '_';
    }
    from = end + 1;
  }
  return chars.join('');
}

/** A backtick name such as `` `adds two numbers` `` (Kotlin, Scala). One line; a stray backtick is no literal. */
export function backtick(src: string, i: number): Lit | null {
  const k = src.indexOf('`', i + 1);
  if (k < 0) return null;
  const nl = src.indexOf('\n', i + 1);
  if (nl >= 0 && nl < k) return null;
  return { end: k + 1, from: i + 1, to: k };
}

export const javaLiteral = (src: string, i: number): Lit | null => {
  const c = src[i];
  if (c === '"') return src.startsWith('"""', i) ? quoted(src, i, '"""', true) : quoted(src, i, '"');
  if (c === "'") return quoted(src, i, "'");
  return null;
};

// ------------------------------------------------------------------ statements and names

export const stmtEx = (s: Stmt): Ex => {
  let code = s.code;
  let mask = s.mask;
  while (mask.endsWith(';')) {
    code = code.slice(0, -1).trimEnd();
    mask = mask.slice(0, -1).trimEnd();
  }
  return { code, mask };
};

/** The text of a block's inside. */
export const blockEx = (src: Source, b: Block): Ex => trimEx({ code: src.code.slice(b.open + 1, b.close), mask: src.mask.slice(b.open + 1, b.close) });

/** The content of a string literal in code, without its quotes; null if `code` isn't one string. */
export function stringValue(code: string): string | null {
  const t = code.trim();
  const triple = /^"""([^]*)"""$/.exec(t);
  if (triple) return triple[1]!;
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(t);
  return m ? m[1]! : null;
}

/** The opening and closing quote of the string literal at `at` in masked text, or null. */
export function stringAt(mask: string, at: number): [number, number] | null {
  if (mask[at] !== '"') return null;
  if (mask.startsWith('"""', at)) {
    const close = mask.indexOf('"""', at + 3);
    if (close < 0) return null;
    let e = close + 3;
    while (mask[e] === '"') e++;
    return [at, e];
  }
  const close = mask.indexOf('"', at + 1);
  return close < 0 ? null : [at, close + 1];
}

/** A Kotlin or Scala name, without backticks. */
export const unquoteName = (name: string) => name.replace(/^`|`$/g, '');

/** A string literal in masked text, or a concatenation that starts with one, or a lambda: an assertion's message. */
const isMessage = (a: Ex) => /^"/.test(a.mask) || /^\(\s*\)\s*->/.test(a.mask) || /^String\.format\s*\(/.test(a.mask) || /^\{\s*"/.test(a.mask) || /^(message|msg|clue)\s*=[^=]/.test(a.mask);

/** `X.class`, `X::class`, `X::class.java`, `classOf[X]` → `X`. */
export const className = (code: string) => {
  const t = norm(code);
  return /^classOf\[(.+)\]$/.exec(t)?.[1] ?? t.replace(/(::class(\.java)?|\.class)$/, '');
};

/** A thrown type so broad that the check only says something was thrown. */
export const broadThrowable = (type: string) => /^(java\.lang\.|kotlin\.)?(Exception|Throwable)$/.test(className(type));

/** The body of a lambda passed as an argument, without its parameter list or braces. */
export function lambdaBody(code: string): string {
  let t = code.trim();
  let k = 0;
  if (t[k] === '(') {
    k++;
    const params = k;
    while (k < t.length && (/[\w]/.test(t[k]!) || /\s/.test(t[k]!) || t[k] === ',')) k++;
    if (k > params && t[k] === ')') k++;
    else if (t[k] === ')') k++;
    else k = 0;
    if (k > 0) {
      while (k < t.length && /\s/.test(t[k]!)) k++;
      if (t.startsWith('->', k)) {
        k += 2;
        while (k < t.length && /\s/.test(t[k]!)) k++;
        t = t.slice(k);
      }
    }
  } else {
    const name = k;
    while (k < t.length && /\w/.test(t[k]!)) k++;
    if (k > name) {
      while (k < t.length && /\s/.test(t[k]!)) k++;
      if (t.startsWith('->', k)) {
        k += 2;
        while (k < t.length && /\s/.test(t[k]!)) k++;
        t = t.slice(k);
      }
    }
  }
  if (t.startsWith('{') && t.endsWith('}')) t = t.slice(1, -1).trim();
  return t.replace(/;$/, '');
}

/** The expression before a trailing block is one call, with no nested regex backtracking. */
function isCallPrefix(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  let k = 0;
  while (k < t.length && /[\w$.]/.test(t[k]!)) k++;
  if (k === 0) return false;
  while (k < t.length && /\s/.test(t[k]!)) k++;
  if (k < t.length && t[k] === '(') {
    k++;
    while (k < t.length && t[k] !== ')') {
      if (t[k] === '(') return false;
      k++;
    }
    if (k >= t.length) return false;
    k++;
    while (k < t.length && /\s/.test(t[k]!)) k++;
  }
  return k === t.length;
}

/** Strip a declaration or assignment prefix without overlapping regex quantifiers. */
export function stripAssignment(e: Ex, allowLazy = false): Ex {
  let from = 0;
  while (from < e.mask.length && /\s/.test(e.mask[from]!)) from++;
  if (allowLazy && e.mask.startsWith('lazy', from) && !wordChar(e.mask[from + 4])) {
    from += 4;
    while (from < e.mask.length && /\s/.test(e.mask[from]!)) from++;
  }
  for (const keyword of ['val', 'var']) {
    if (e.mask.startsWith(keyword, from) && !wordChar(e.mask[from + keyword.length])) {
      const eq = topLevelAssignment(e.mask, from + keyword.length);
      if (eq >= 0) return sliceEx(e, eq + 1);
      return e;
    }
  }
  const eq = topLevelAssignment(e.mask, from);
  if (eq < 0) return e;
  const left = e.mask.slice(from, eq).trim();
  if (/^[\w$.[\]`]+(?:\s*[-+*/%])?$/.test(left)) return sliceEx(e, eq + 1);
  return e;
}

function topLevelAssignment(mask: string, from: number): number {
  let depth = 0;
  for (let k = from; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '=' && mask[k + 1] !== '=' && mask[k + 1] !== '>' && mask[k - 1] !== '<') return k;
  }
  return -1;
}

/**
 * The body of a function written as an expression (`fun x() = runTest { ... }`, `def x(): Unit =
 * assert(...)`) that starts at offset `from` of `s`. When the expression is one call ending in a
 * block, as `runTest { ... }` or `= { ... }` are, that block is the body; otherwise a block holding
 * the expression as its one statement stands in for it.
 */
export function exprBlock(s: Stmt, from: number, src: Source): Block {
  let k = from;
  while (k < s.mask.length && /\s/.test(s.mask[k]!)) k++;
  const start = s.start + k;
  const last = s.blocks.at(-1);
  const rest = s.mask.slice(k);
  if (last && last.open >= start && !s.mask.slice(last.close - s.start + 1).trim() && isCallPrefix(s.mask.slice(k, last.open - s.start))) return last;
  const inner: Stmt = { start, end: s.end, line: src.lineAt(start), endLine: s.endLine, code: s.code.slice(k), mask: rest, lead: '', blocks: s.blocks.filter((b) => b.open >= start) };
  return { open: start - 1, close: s.end, line: inner.line, head: '', headCode: '', body: rest.trim() ? [inner] : [] };
}

// ------------------------------------------------------------------ annotations

export interface Annotation {
  /** The simple name: `Test` for `@org.junit.jupiter.api.Test`. */
  name: string;
  /** The full name as written, when it was qualified. */
  qualified: string;
  args: Ex | null;
  at: number;
}

/**
 * The annotations at the start of `e` and the text after them. `open` is true when `e` ends inside
 * an annotation's arguments, as the text before the `{` of `@CsvSource({ ... })` does.
 */
export function annotations(e: Ex): { list: Annotation[]; rest: Ex; restAt: number; open: boolean } {
  const m = e.mask;
  const list: Annotation[] = [];
  let k = 0;
  let open = false;
  for (;;) {
    while (k < m.length && /\s/.test(m[k]!)) k++;
    if (m[k] !== '@') break;
    const a = /^@(?:(?:field|get|set|param|file|property|receiver|setparam|delegate)\s*:\s*)?([\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*)/u.exec(m.slice(k));
    if (!a || a[1] === 'interface') break;
    const at = k;
    k += a[0].length;
    let j = k;
    while (j < m.length && (m[j] === ' ' || m[j] === '\t')) j++;
    // Scala's `@throws[X]`
    if (m[j] === '[') {
      const c = matching(m, j);
      if (c < 0) break;
      k = c + 1;
      j = k;
      while (j < m.length && (m[j] === ' ' || m[j] === '\t')) j++;
    }
    let args: Ex | null = null;
    if (m[j] === '(') {
      const c = matching(m, j);
      if (c < 0) {
        open = true;
        break;
      }
      args = sliceEx(e, j + 1, c);
      k = c + 1;
    }
    const qualified = a[1]!.replace(/\s+/g, '');
    list.push({ name: qualified.split('.').pop()!, qualified, args, at });
  }
  return { list, rest: sliceEx(e, k), restAt: k, open };
}

/** The value of a named annotation argument (`expected = X.class`), or of the lone unnamed one when `name` is `value`. */
export function annotationArg(a: Annotation, name: string): Ex | null {
  if (!a.args) return null;
  const parts = argsOf(a.args);
  for (const p of parts) {
    const m = /^([\w$]+)\s*=(?!=)/.exec(p.mask);
    if (m && m[1] === name) return sliceEx(p, m[0].length);
  }
  if (name === 'value') {
    const unnamed = parts.filter((p) => !/^[\w$]+\s*=(?!=)/.test(p.mask));
    if (unnamed.length === 1) return unnamed[0]!;
    // Kotlin passes several values to an array parameter: @CsvSource("a, 1", "b, 2").
    if (unnamed.length > 1) return { code: `[${unnamed.map((u) => u.code).join(', ')}]`, mask: `[${unnamed.map((u) => u.mask).join(', ')}]` };
  }
  return null;
}

export interface AnnotationContext {
  aliases: Map<string, string>;
  typeAliases: Map<string, string>;
  metaSkip: Set<string>;
  metaSkipIf: Set<string>;
  metaTest: Set<string>;
}

const EMPTY_ANNOTATION_CONTEXT: AnnotationContext = {
  aliases: new Map(),
  typeAliases: new Map(),
  metaSkip: new Set(),
  metaSkipIf: new Set(),
  metaTest: new Set(),
};

const annotationSimple = (name: string) => name.replace(/^.*\./, '');

function contextTarget(name: string, context: AnnotationContext): string {
  let target = context.aliases.get(name) ?? context.typeAliases.get(name) ?? name;
  const seen = new Set<string>();
  while (!seen.has(target)) {
    seen.add(target);
    const next = context.aliases.get(target) ?? context.typeAliases.get(target);
    if (!next) break;
    target = next;
  }
  return target;
}

function hasAnnotationName(a: Annotation, context: AnnotationContext, names: RegExp, extra: Set<string>): boolean {
  const written = [a.name, a.qualified, contextTarget(a.name, context), contextTarget(a.qualified, context)];
  return written.some((name) => names.test(annotationSimple(name)) || names.test(name) || extra.has(annotationSimple(name)) || extra.has(name));
}

/** Match one annotation's resolved simple name, including an import alias or typealias. */
export function annotationHasName(a: Annotation, name: string, context: AnnotationContext = EMPTY_ANNOTATION_CONTEXT): boolean {
  return hasAnnotationName(a, context, new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), new Set());
}

/** Resolve Kotlin/Scala aliases, typealiases and local meta-annotations used by declarations. */
export function annotationContext(text: string): AnnotationContext {
  const context: AnnotationContext = {
    aliases: new Map(),
    typeAliases: new Map(),
    metaSkip: new Set(),
    metaSkipIf: new Set(),
    metaTest: new Set(),
  };
  const imports = /^\s*import\s+([\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*)(?:\s+as\s+([\p{L}_$][\p{L}\p{N}_$]*))?/gmu;
  for (const m of text.matchAll(imports)) {
    const target = m[1]!.replace(/\s+/g, '');
    const alias = m[2] ?? annotationSimple(target);
    context.aliases.set(alias, target);
  }
  const scalaImports = /^\s*import\s+[\w.$]+\.\{([^}\n]*)\}/gmu;
  for (const m of text.matchAll(scalaImports)) {
    for (const part of m[1]!.split(',')) {
      const bits = part.trim().split(/\s*=>\s*/);
      if (bits.length === 2 && bits[0] && bits[1]) context.aliases.set(bits[1]!, bits[0]!);
    }
  }
  const typeAliases = /\btypealias\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=\s*([\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*)/gu;
  for (const m of text.matchAll(typeAliases)) context.typeAliases.set(m[1]!, m[2]!.replace(/\s+/g, ''));

  // An annotation declaration is normally written on the preceding line. Keep only adjacent
  // annotation lines so comments and unrelated declarations cannot accidentally become metadata.
  let pending: string[] = [];
  for (const line of text.split('\n')) {
    const names = [...line.matchAll(/@\s*([\p{L}_$][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*)*)/gu)].map((m) => m[1]!.replace(/\s+/g, ''));
    const declaration = /\bannotation\s+(?:class|interface)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u.exec(line);
    if (declaration) {
      const all = [...pending, ...names];
      const declared = declaration[1]!;
      for (const source of all) {
        const resolved = contextTarget(source, context);
        const simple = annotationSimple(resolved);
        if (/^(Disabled|Ignore|Ignored)$/.test(simple) || context.metaSkip.has(simple) || context.metaSkip.has(resolved)) context.metaSkip.add(declared);
        if (/^(Disabled|Enabled)(If|On|For|In)\w*$/.test(simple) || context.metaSkipIf.has(simple) || context.metaSkipIf.has(resolved)) context.metaSkipIf.add(declared);
        if (/^(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate|Theory|RetryingTest|CartesianTest|ArchTest|FuzzTest)$/.test(simple) || context.metaTest.has(simple) || context.metaTest.has(resolved)) context.metaTest.add(declared);
      }
      pending = [];
    } else if (/^\s*@/.test(line) && !/^\s*\/\//.test(line)) {
      pending = names;
    } else {
      pending = [];
    }
  }
  return context;
}

/** True when an annotation is a known JVM test annotation, including aliases and local meta-annotations. */
export function isTestAnnotation(a: Annotation, context: AnnotationContext = EMPTY_ANNOTATION_CONTEXT): boolean {
  return hasAnnotationName(a, context, /^(Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate|Theory|RetryingTest|CartesianTest|ArchTest|FuzzTest)$/, context.metaTest);
}

/** Skip marks shared by JUnit, TestNG, kotest and Android: `@Disabled`, `@Ignore`, `@EnabledIf...`. */
export function annotationMods(list: Annotation[], context: AnnotationContext = EMPTY_ANNOTATION_CONTEXT): string[] {
  const mods: string[] = [];
  for (const a of list) {
    if (hasAnnotationName(a, context, /^(Disabled|Ignore|Ignored)$/, context.metaSkip)) mods.push('skip');
    else if (hasAnnotationName(a, context, /^(Disabled|Enabled)(If|On|For|In)\w*$/, context.metaSkipIf) || hasAnnotationName(a, context, /^(SdkSuppress|RequiresDevice|IgnoreIf|Requires)$/, new Set())) mods.push('skipIf');
    else if (isTestAnnotation(a, context) && a.args) {
      const enabled = annotationArg(a, 'enabled');
      if (enabled && norm(enabled.code) === 'false') mods.push('skip');
      else if (enabled && norm(enabled.code) !== 'true') mods.push('skipIf');
      const invocations = annotationArg(a, 'invocationCount');
      if (invocations) {
        const value = norm(invocations.code);
        if (value === '0') mods.push('skip');
        else if (!/^\d+$/.test(value)) mods.push('skipIf');
      }
    }
  }
  return mods;
}

// ------------------------------------------------------------------ rows of parameterized tests

export interface Row {
  first: string;
  text: string;
}

export const rowCheck = (r: Row): Check => check(`case ${r.first}`, 'case', r.text, 2);

/** The elements of an array value in an annotation: `{1, 2}`, `[1, 2]` or a single value. */
function arrayItems(v: Ex): Ex[] {
  const t = trimEx(v);
  if ((t.mask.startsWith('{') && t.mask.endsWith('}')) || (t.mask.startsWith('[') && t.mask.endsWith(']'))) return argsOf(sliceEx(t, 1, t.mask.length - 1));
  // Scala's Array(1, 2)
  const arr = /^Array\s*\(/.exec(t.mask);
  if (arr && t.mask.endsWith(')')) return argsOf(sliceEx(t, arr[0].length, t.mask.length - 1));
  return t.mask ? [t] : [];
}

/** The rows of a CSV source: one per string, or one per line of a text block. */
function csvRows(v: Ex, delimiter: string, skipHeader: boolean): Row[] {
  const rows: Row[] = [];
  for (const item of arrayItems(v)) {
    const s = stringValue(item.code);
    if (s === null) continue;
    const lines = /^"""/.test(item.code.trim()) ? s.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [s];
    for (const line of lines) {
      // A field in single quotes may hold the delimiter: 'a, b', 2
      const quotedField = /^'[^']*'/.exec(line)?.[0];
      rows.push({ first: quotedField ?? line.split(delimiter)[0]!.trim(), text: norm(line) });
    }
  }
  return skipHeader ? rows.slice(1) : rows;
}

/** A method or function body by name, for `@MethodSource` and TestNG data providers. */
export type Providers = Map<string, Ex>;

const ARG_ROW = /\bArguments\s*\.\s*(?:of|arguments|argumentSet)\s*\(|(?<![\w.$])(?:arguments|argumentSet)\s*\(/g;
const COLLECTION = /\b(?:Stream|IntStream|LongStream|DoubleStream|List|Set|Arrays|ImmutableList|Seq)\s*\.\s*(?:of|asList|apply)\s*\(|(?<![\w.$])(?:listOf|setOf|arrayOf|sequenceOf|intArrayOf|longArrayOf|mutableListOf|Seq|List|Array)\s*\(/;

/** Rows a provider body returns: each `Arguments.of(...)`, else each element of the collection it builds. */
export function providerRows(body: Ex): Row[] {
  const rows: Row[] = [];
  for (const m of body.mask.matchAll(ARG_ROW)) {
    const open = m.index + m[0].length - 1;
    const close = matching(body.mask, open);
    if (close < 0) continue;
    const args = argsOf(sliceEx(body, open + 1, close));
    rows.push({ first: args[0]?.code.trim() ?? '', text: norm(body.code.slice(open + 1, close)) });
  }
  if (rows.length) return rows;
  // TestNG: new Object[][] { {1, 2}, {3, 4} }
  const grid = /new\s+Object\s*\[\s*\]\s*\[\s*\]\s*\{/.exec(body.mask);
  if (grid) {
    const open = grid.index + grid[0].length - 1;
    const close = matching(body.mask, open);
    if (close > 0) {
      for (const item of argsOf(sliceEx(body, open + 1, close))) {
        const inner = item.mask.startsWith('{') ? argsOf(sliceEx(item, 1, item.mask.length - 1)) : [item];
        rows.push({ first: inner[0]?.code.trim() ?? '', text: norm(item.code) });
      }
      return rows;
    }
  }
  const coll = COLLECTION.exec(body.mask);
  if (coll) {
    const open = coll.index + coll[0].length - 1;
    const close = matching(body.mask, open);
    if (close > 0) {
      for (const item of argsOf(sliceEx(body, open + 1, close))) {
        const inner = /^(?:\w+\s*)?\(/.test(item.mask) && item.mask.endsWith(')') ? argsOf(sliceEx(item, item.mask.indexOf('(') + 1, item.mask.length - 1)) : [item];
        rows.push({ first: inner[0]?.code.trim() ?? '', text: norm(item.code) });
      }
    }
  }
  return rows;
}

/** One check per row of a JUnit 5 parameter source or TestNG data provider on a test. */
export function annotationRows(list: Annotation[], method: string, providers: Providers): Row[] {
  const rows: Row[] = [];
  for (const a of list) {
    if (a.name === 'ValueSource' && a.args) {
      for (const p of argsOf(a.args)) {
        const m = /^([\w$]+)\s*=(?!=)/.exec(p.mask);
        for (const item of arrayItems(m ? sliceEx(p, m[0].length) : p)) rows.push({ first: norm(item.code), text: norm(item.code) });
      }
    } else if (a.name === 'CsvSource' && a.args) {
      const delim = annotationArg(a, 'delimiter') ?? annotationArg(a, 'delimiterString');
      const d = delim ? (/^['"](.*)['"]$/.exec(delim.code.trim())?.[1] ?? ',') : ',';
      const header = norm(annotationArg(a, 'useHeadersInDisplayName')?.code ?? '') === 'true';
      const value = annotationArg(a, 'value') ?? annotationArg(a, 'textBlock');
      if (value) rows.push(...csvRows(value, d || ',', header));
    } else if (a.name === 'NullSource' || a.name === 'EmptySource') rows.push({ first: a.name, text: a.name });
    else if (a.name === 'NullAndEmptySource') rows.push({ first: 'NullSource', text: 'NullSource' }, { first: 'EmptySource', text: 'EmptySource' });
    else if (a.name === 'MethodSource') {
      const v = a.args ? (annotationArg(a, 'value') ?? (argsOf(a.args)[0] && !/=/.test(argsOf(a.args)[0]!.mask) ? argsOf(a.args)[0]! : null)) : null;
      const names = v ? arrayItems(v).map((x) => stringValue(x.code)).filter((x): x is string => x !== null) : [method];
      for (const name of names.length ? names : [method]) {
        const body = providers.get(name.replace(/^.*#/, ''));
        if (body) rows.push(...providerRows(body));
      }
    } else if (a.name === 'Test' && a.args) {
      const dp = annotationArg(a, 'dataProvider');
      const name = dp ? stringValue(dp.code) : null;
      const body = name !== null ? providers.get(`@${name}`) ?? providers.get(name) : undefined;
      if (body) rows.push(...providerRows(body));
    }
  }
  return rows;
}

/** A raises check from `@Test(expected = X.class)` (JUnit 4) or `@Test(expectedExceptions = ...)` (TestNG). */
export function annotationRaises(list: Annotation[]): Check | null {
  for (const a of list) {
    if (a.name !== 'Test' || !a.args) continue;
    const ex = annotationArg(a, 'expected') ?? annotationArg(a, 'expectedExceptions');
    if (!ex) continue;
    const types = arrayItems(ex).map((x) => className(x.code));
    const msg = annotationArg(a, 'expectedExceptionsMessageRegExp');
    const strength: Strength = msg ? 2 : types.every((t) => broadThrowable(t)) ? 0 : 1;
    return check('thrown', 'expected', types.join(',') + (msg ? `,${msg.code}` : ''), strength);
  }
  return null;
}

/** Turns pending checks into assertions on the declaration's line. */
export function asAssertions(checks: Check[], line: number, text: string): Assertion[] {
  return checks.map((c) => ({ line, subject: c.subject, matcher: c.matcher, negated: c.negated, args: c.args, strength: c.strength, tautology: c.tautology, text: text.replace(/\s+/g, ' ').slice(0, 200) }));
}

// ------------------------------------------------------------------ JUnit, TestNG, kotlin.test, munit

export type Style = 'junit4' | 'junit5' | 'testng' | 'kotlin' | 'munit';

export interface Ctx {
  /** Argument order of the plain assert functions in this file. */
  style: Style;
  lang: 'java' | 'kotlin' | 'scala';
}

/** The assertion style a file uses, from its imports. */
export function styleOf(text: string, lang: Ctx['lang']): Style {
  if (/\bimport\s+(?:static\s+)?org\.testng\.Assert\b/.test(text)) return 'testng';
  if (lang === 'scala' && /\bmunit\b/.test(text)) return 'munit';
  if (/\bimport\s+(?:static\s+)?(?:org\.junit\.Assert|junit\.framework)\b/.test(text) || /\bextends\s+(?:junit\.framework\.)?TestCase\b/.test(text)) return 'junit4';
  return lang === 'kotlin' ? 'kotlin' : 'junit5';
}

type Kind = 'eq' | 'cond' | 'unary' | 'throws' | 'type' | 'contains';

const JUNIT: Record<string, [Strength, Kind, boolean?]> = {
  assertEquals: [2, 'eq'], assertArrayEquals: [2, 'eq'], assertIterableEquals: [2, 'eq'], assertLinesMatch: [2, 'eq'], assertSame: [2, 'eq'],
  assertContentEquals: [2, 'eq'], assertEqualsNoOrder: [2, 'eq'], assertEqualsDeep: [2, 'eq'], assertNoDiff: [2, 'eq'], assertEqualsDouble: [2, 'eq'], assertEqualsFloat: [2, 'eq'],
  assertNotEquals: [1, 'eq', true], assertNotSame: [1, 'eq', true], assertNotEqualsDeep: [1, 'eq', true],
  assertTrue: [1, 'cond'], assertFalse: [1, 'cond', true], assert: [1, 'cond'],
  assertNull: [2, 'unary'], assertNotNull: [0, 'unary', true], assertDoesNotThrow: [0, 'unary'], assertTimeout: [1, 'unary'], assertTimeoutPreemptively: [1, 'unary'],
  assertThrows: [1, 'throws'], assertThrowsExactly: [1, 'throws'], expectThrows: [1, 'throws'], assertFailsWith: [1, 'throws'], assertFails: [0, 'unary'],
  assertInstanceOf: [1, 'type'], assertContains: [1, 'contains'], assertIs: [1, 'unary'], assertIsNot: [1, 'unary', true],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(JUNIT, null);

/** Calls in a condition that compare values: `a.equals(b)`, `Objects.equals(a, b)`, `s.contains(x)`. */
export function jvmPredicate(code: string, mask: string): Check | null {
  const t = trailingCall({ code, mask });
  if (!t) return null;
  const recv = norm(t.recv.code);
  const [a, b] = t.args;
  if (/^(java\.util\.)?(Objects|Arrays|Intrinsics)$/.test(recv) && /^(equals|deepEquals|areEqual)$/.test(t.name) && a && b) {
    const [s, e] = symmetric(a.code, b.code);
    return check(s, 'equals', e, 2, { tautology: alwaysEqual(a.code, b.code) });
  }
  if (/^(equals|contentEquals|equalsIgnoreCase|sameElements)$/.test(t.name) && a && !b) {
    const [s, e] = symmetric(t.recv.code, a.code);
    return check(s, t.name, e, 2, { tautology: alwaysEqual(t.recv.code, a.code) });
  }
  if (/^(contains|containsKey|containsValue|containsAll|startsWith|endsWith|matches|isInstance|exists|forall)$/.test(t.name) && a) return check(t.recv.code, t.name, a.code, 1);
  if (/^(isEmpty|isBlank)$/.test(t.name) && !a) return check(t.recv.code, t.name, '', 2);
  return null;
}

/** The last call of an expression, as in `a.b().equals(c)`: its receiver, name and arguments. */
export function trailingCall(e: Ex): { recv: Ex; name: string; args: Ex[] } | null {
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
  const nm = /\.\s*([\p{L}_$][\p{L}\p{N}_$]*)\s*$/u.exec(m.slice(0, open));
  if (!nm) return null;
  return { recv: sliceEx(e, 0, nm.index), name: nm[1]!, args: argsOf(sliceEx(e, open + 1, m.length - 1)) };
}

/** Splits named arguments (`expected = 3` in Kotlin) from positional ones; messages are dropped. */
function namedArgs(args: Ex[]): { pos: Ex[]; named: Map<string, Ex> } {
  const pos: Ex[] = [];
  const named = new Map<string, Ex>();
  for (const a of args) {
    const m = /^([\w$]+)\s*=(?![=>])/.exec(a.mask);
    if (m) named.set(m[1]!, sliceEx(a, m[0].length));
    else pos.push(a);
  }
  return { pos, named };
}

/** Drops an assertion message: first in JUnit 4, last in JUnit 5, TestNG, kotlin.test and munit. */
function withoutMessage(args: Ex[], need: number, style: Style): Ex[] {
  if (args.length <= need) return args;
  if (style === 'junit4' && isMessage(args[0]!)) return args.slice(1);
  if (isMessage(args.at(-1)!)) return args.slice(0, -1);
  if (isMessage(args[0]!)) return args.slice(1);
  return args;
}

function styleFor(name: string, ctx: Ctx): Style {
  if (/(^|\.)Assertions\.\w+$/.test(name)) return 'junit5';
  if (/(^|\.)AssertJUnit\.\w+$/.test(name) || /(^|\.)TestCase\.\w+$/.test(name)) return 'junit4';
  if (/(^|\.)Assert\.\w+$/.test(name)) return ctx.style === 'testng' ? 'testng' : 'junit4';
  return ctx.style;
}

/** A JUnit, TestNG, kotlin.test or munit assert call, or null if `name` isn't one. `block` is a trailing Kotlin lambda. */
export function junitCheck(fullName: string, args: Ex[], ctx: Ctx, block?: Ex, generic = ''): Check[] | null {
  const name = lastName(fullName);
  const spec = JUNIT[name];
  if (!spec) return null;
  if (name === 'assert' && ctx.lang === 'java') return null;
  const [strength, kind, negated] = spec;
  const style = styleFor(fullName, ctx);
  const { pos, named } = namedArgs(args);
  if (kind === 'eq') {
    const a = withoutMessage(pos, 2, style);
    let expected = named.get('expected') ?? named.get('illegal') ?? named.get('unexpected');
    let actual = named.get('actual');
    if (!expected || !actual) {
      if (a.length < 2) return null;
      [expected, actual] = style === 'testng' || style === 'munit' ? [a[1]!, a[0]!] : [a[0]!, a[1]!];
    }
    const extra = a.slice(2).map((x) => x.code);
    const [subject, exp] = symmetric(actual.code, expected.code);
    return [check(subject, name, [exp, ...extra].join(','), strength, { negated: !!negated, tautology: !negated && alwaysEqual(expected.code, actual.code) })];
  }
  if (kind === 'cond') {
    const a = withoutMessage(pos, 1, style);
    const cond = named.get('actual') ?? named.get('condition') ?? a[0] ?? block;
    if (!cond) return null;
    const body = cond === block ? lastExpression(cond) : cond;
    return conditionChecks(body.code, body.mask, !!negated, jvmPredicate);
  }
  if (kind === 'unary') {
    const a = withoutMessage(pos, name.startsWith('assertTimeout') ? 2 : 1, style);
    const subject = named.get('actual') ?? named.get('value') ?? (name.startsWith('assertTimeout') ? a[1] : a[0]) ?? block;
    if (!subject) return null;
    const args = name.startsWith('assertTimeout') ? (a[0]?.code ?? '') : generic;
    const text = subject === block ? subject.code : lambdaBody(subject.code);
    return [check(text, name, args, strength, { negated: !!negated, tautology: name === 'assertNull' && norm(subject.code) === 'null' })];
  }
  if (kind === 'type') {
    const a = withoutMessage(pos, 2, style);
    if (a.length < 2) return null;
    return [check(a[1]!.code, name, className(a[0]!.code), strength)];
  }
  if (kind === 'contains') {
    const a = withoutMessage(pos, 2, style);
    if (a.length < 2) return null;
    return [check(a[0]!.code, name, a[1]!.code, strength)];
  }
  // throws: assertThrows(X.class, () -> ...), Kotlin's assertThrows<X> { ... }
  const a = withoutMessage(pos, block ? 1 : 2, style);
  const type = generic || (a[0] ? className(a[0].code) : '');
  const exec = block ?? a[1];
  if (!type || !exec) return null;
  return [check(exec === block ? exec.code : lambdaBody(exec.code), name, type, broadThrowable(type) ? 0 : strength)];
}

/** The last statement of a lambda's body: the value `assertTrue { ... }` checks. */
function lastExpression(e: Ex): Ex {
  const parts = splitTop(e.mask, ';');
  const lines = parts.length > 1 ? parts : splitTop(e.mask, '\n');
  const [from, to] = lines.at(-1) ?? [0, e.mask.length];
  return sliceEx(e, from, to);
}

// ------------------------------------------------------------------ AssertJ, Truth, Strikt, AssertK

const FLUENT: Record<string, Strength | null> = {
  // exact
  isEqualTo: 2, isSameAs: 2, isEqualByComparingTo: 2, isEqualToComparingFieldByField: 2, isEqualToComparingFieldByFieldRecursively: 2, isEqualToIgnoringCase: 2,
  isEqualToIgnoringWhitespace: 2, isEqualToNormalizingWhitespace: 2, isEqualToNormalizingNewlines: 2, isEqualToIgnoringNewLines: 2, isEqualToNormalizingPunctuationAndWhitespace: 2,
  hasSize: 2, hasLength: 2, hasLineCount: 2, containsExactly: 2, containsExactlyInAnyOrder: 2, containsExactlyElementsOf: 2, containsExactlyInAnyOrderElementsOf: 2,
  containsOnly: 2, containsOnlyOnce: 2, containsOnlyElementsOf: 2, containsOnlyKeys: 2, containsExactlyEntriesOf: 2, hasSameElementsAs: 2, containsExactlyElementsIn: 2,
  isEmpty: 2, isNull: 2, isZero: 2, isOne: 2, isNaN: 2, isBlank: 2, isNotPresent: 2, isAbsent: 2, hasMessage: 2, withMessage: 2, hasToString: 2, isCloseTo: 2,
  matches: 2, hasContent: 2, hasSameContentAs: 2, hasBinaryContent: 2, hasValue: 2, of: 2, isPresentAndEqualTo: 2, containsExactlyInAnyOrderEntriesOf: 2, isEqualToJson: 2,
  // loose
  isTrue: 1, isFalse: 1, isInstanceOf: 1, isInstanceOfAny: 1, isExactlyInstanceOf: 1, isNotEqualTo: 1, isNotSameAs: 1, isGreaterThan: 1, isGreaterThanOrEqualTo: 1,
  isLessThan: 1, isLessThanOrEqualTo: 1, isBetween: 1, isStrictlyBetween: 1, isPositive: 1, isNegative: 1, isNotNegative: 1, isNotPositive: 1, isAtLeast: 1, isAtMost: 1,
  contains: 1, containsAll: 1, containsAnyOf: 1, containsSequence: 1, containsSubsequence: 1, containsKey: 1, containsKeys: 1, containsValue: 1, containsValues: 1,
  containsEntry: 1, containsIgnoringCase: 1, containsAtLeast: 1, containsAtLeastElementsIn: 1, containsAnyIn: 1, containsMatch: 1, containsPattern: 1, doesNotContain: 1,
  doesNotContainKey: 1, doesNotContainNull: 1, startsWith: 1, endsWith: 1, hasMessageContaining: 1, hasMessageStartingWith: 1, hasMessageEndingWith: 1, hasMessageMatching: 1,
  withMessageContaining: 1, withMessageStartingWith: 1, withMessageMatching: 1, withCauseInstanceOf: 1, withCauseExactlyInstanceOf: 1, withRootCauseInstanceOf: 1, withNoCause: 1,
  hasCauseInstanceOf: 1, hasCauseExactlyInstanceOf: 1, hasRootCauseInstanceOf: 1, hasRootCauseExactlyInstanceOf: 1, hasNoCause: 1, hasCause: 1, hasStackTraceContaining: 1,
  satisfies: 1, allSatisfy: 1, allMatch: 1, noneMatch: 1, noneSatisfy: 1, doesNotHaveDuplicates: 1, containsNoDuplicates: 1, isSorted: 1, isInOrder: 1, isInStrictOrder: 1,
  isIn: 1, isNotIn: 1, isAnyOf: 1, isNoneOf: 1, isOneOf: 1, hasSizeGreaterThan: 1, hasSizeLessThan: 1, hasSizeBetween: 1, hasSizeGreaterThanOrEqualTo: 1, hasSizeLessThanOrEqualTo: 1,
  hasFieldOrProperty: 1, hasFieldOrPropertyWithValue: 1, isSubsetOf: 1, isUpperCase: 1, isLowerCase: 1, isAfter: 1, isBefore: 1, isAfterOrEqualTo: 1, isBeforeOrEqualTo: 1,
  hasValueSatisfying: 1, isInstanceOfSatisfying: 1, hasSameSizeAs: 1, doesNotMatch: 1, isFinite: 1, isInfinite: 1, isNotEmptyOptional: 0, isFailure: 1, isSuccess: 1,
  isDirectory: 1, isFile: 1, isReadable: 1, isNotZero: 1, isNotEqualByComparingTo: 1, isNotInstanceOf: 1, isNotEqualToIgnoringCase: 1, isWithinPercentage: 1,
  // weak
  isNotNull: 0, isNotEmpty: 0, isNotBlank: 0, isPresent: 0, doesNotThrowAnyException: 0, isNotNaN: 0, anyMatch: 0, anySatisfy: 0, isNotNullOrEmpty: 0, exists: 0, isNotNullOrBlank: 0,
  // navigation: these pick what the next link checks
  extracting: null, flatExtracting: null, extractingResultOf: null, element: null, elements: null, first: null, last: null, singleElement: null, asList: null, asString: null,
  asInstanceOf: null, filteredOn: null, filteredOnNull: null, map: null, flatMap: null, hasMessageThat: null, hasCauseThat: null, rootCause: null, cause: null, getCause: null,
  isWithin: null, isThrownBy: null, havingCause: null, havingRootCause: null, value: null, key: null, get: null, message: null, succeedsWithin: null, failsWithin: null,
  comparingElementsUsing: null, displayingDiffsPairedBy: null, that: null, isA: 1, isTypeOf: 1,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(FLUENT, null);

/** Links that only describe or configure the assertion: ignored. */
const DESCRIBE = /^(as|describedAs|withFailMessage|overridingErrorMessage|withRepresentation|using\w*|withThreadDumpOnError|inHexadecimal|inBinary|inUnicode|ignoring\w*|withStrictTypeChecking|withEqualsFor\w*|withComparatorFor\w*|comparingOnlyFields\w*|inOrder|named|withClue|onFailure)$/;

const FLUENT_HEAD = /^(assertThat|then|assertThatObject|assertThatList|assertThatCollection|assertThatMap|assertThatIterable|assertThatStream|assertThatComparable|assertThatPredicate|assertThatJson|expectThat|assertWithMessage|assertAbout|assertThatThrownBy|thenThrownBy|assertThatCode|thenCode|assertThatExceptionOfType|thenExceptionOfType|assertThatNoException|thenNoException|assertThat\w*Exception|assertFailure|assertThatThrowable)$/;

/** An AssertJ, Truth, Strikt or AssertK chain: one check, as strong as its strongest link. */
export function fluentCheck(c: ReturnType<typeof chain>): Check[] | null {
  const head = c.links[0]!;
  const hn = lastName(head.name);
  let start = 1;
  let subject: Ex | null = head.args[0] ?? null;
  let base: Strength | undefined;
  const isThat = hn === 'that' && /(^|\.)(expect|assert_?|Truth|softly|expectThat)\.that$/.test(head.name);
  if (!FLUENT_HEAD.test(hn) && !isThat) return null;
  if ((hn === 'assertThat' || hn === 'then') && head.args.length !== 1) return null;
  if (hn === 'then' && /^should/.test(lastName(c.links[1]?.name ?? ''))) return null;
  if (/^(assertWithMessage|assertAbout)$/.test(hn)) {
    const that = c.links[1];
    if (!that || lastName(that.name) !== 'that') return null;
    subject = that.args[0] ?? null;
    start = 2;
  } else if (/^(assertThatThrownBy|thenThrownBy|assertThatThrowable|assertFailure)$/.test(hn)) base = 0;
  else if (/^(assertThatExceptionOfType|thenExceptionOfType)$/.test(hn)) base = subject && broadThrowable(subject.code) ? 0 : 1;
  else if (/^(assertThatNoException|thenNoException|assertThatException)$/.test(hn)) base = 0;
  else if (/^assertThat\w+Exception$/.test(hn) && hn !== 'assertThatException') base = 1;
  const kept = c.links.slice(start).filter((l) => !DESCRIBE.test(lastName(l.name)));
  if (c.links.slice(start).some((l) => lastName(l.name) === 'isThrownBy')) subject = c.links.find((l) => lastName(l.name) === 'isThrownBy')!.args[0] ?? subject;
  let strength: number = base ?? -1;
  let strongest = '';
  for (const l of kept) {
    const n = lastName(l.name);
    const s = n in FLUENT ? FLUENT[n]! : 1;
    if (s === null) continue;
    if (s > strength || !strongest) {
      strength = Math.max(strength, s);
      strongest = n;
    }
  }
  if (strength < 0) return [];
  const matcher = kept.map((l) => lastName(l.name)).join('.') || hn;
  const args = kept.map((l) => l.argText.code).filter((x) => x.trim()).join(',');
  let subj = subject?.code ?? '';
  if (/^(assertThatThrownBy|thenThrownBy|assertThatCode|thenCode|assertFailure)$/.test(hn) || subject !== (head.args[0] ?? null)) subj = lambdaBody(subj);
  let exp = args;
  const single = kept.length === 1 ? lastName(kept[0]!.name) : '';
  let tautology = false;
  if (/^(isEqualTo|isSameAs|isEqualByComparingTo|isNotEqualTo)$/.test(single) && kept[0]!.args.length === 1) {
    tautology = single !== 'isNotEqualTo' && alwaysEqual(subj, exp);
    [subj, exp] = symmetric(subj, exp);
  } else if (single === 'isTrue' || single === 'isFalse') tautology = norm(subj) === (single === 'isTrue' ? 'true' : 'false');
  else if (single === 'isNull') tautology = norm(subj) === 'null';
  else if (single === 'isNotNull') tautology = isLiteral(subj) && norm(subj) !== 'null';
  return [check(subj, matcher, exp, strength as Strength, { negated: /Not|doesNot|noneMatch/.test(strongest), tautology })];
}

// ------------------------------------------------------------------ Hamcrest

const HAMCREST: Record<string, Strength> = {
  equalTo: 2, is: 2, sameInstance: 2, theInstance: 2, equalToIgnoringCase: 2, equalToIgnoringWhiteSpace: 2, equalToCompressingWhiteSpace: 2, equalToObject: 2,
  nullValue: 2, hasSize: 2, arrayWithSize: 2, iterableWithSize: 2, aMapWithSize: 2, hasLength: 2, contains: 2, containsInAnyOrder: 2, arrayContaining: 2,
  arrayContainingInAnyOrder: 2, emptyIterable: 2, empty: 2, emptyArray: 2, emptyString: 2, anEmptyMap: 2, closeTo: 2, matchesPattern: 2, matchesRegex: 2, hasToString: 2,
  containsString: 1, containsStringIgnoringCase: 1, startsWith: 1, endsWith: 1, hasItem: 1, hasItems: 1, hasEntry: 1, hasKey: 1, hasValue: 1, hasProperty: 1, instanceOf: 1,
  isA: 1, any: 1, typeCompatibleWith: 1, greaterThan: 1, lessThan: 1, greaterThanOrEqualTo: 1, lessThanOrEqualTo: 1, everyItem: 1, in: 1, isIn: 1, oneOf: 1, isOneOf: 1,
  allOf: 1, both: 1, stringContainsInOrder: 1, emptyOrNullString: 1, hasXPath: 1, samePropertyValuesAs: 2, comparesEqualTo: 2,
  notNullValue: 0, anyOf: 0, either: 0, anything: 0, blankOrNullString: 1, blankString: 2, not: 1,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(HAMCREST, null);

/** Reads a Hamcrest matcher: `is(5)`, `not(nullValue())`, `hasItem("a")`. */
function hamcrestMatcher(m: Ex): { name: string; args: string; strength: Strength; negated: boolean } {
  const c = chain(m);
  const l = c.links[0];
  if (!l || c.end < m.mask.trim().length) return { name: 'equalTo', args: norm(m.code), strength: /^(true|false)$/.test(norm(m.code)) ? 1 : 2, negated: false };
  const n = lastName(l.name);
  const inner = l.args[0];
  const isMatcherCall = (e: Ex | undefined) => {
    if (!e) return false;
    const f = chain(e).links[0];
    return !!f && lastName(f.name) in HAMCREST && chain(e).end >= e.mask.trim().length;
  };
  if (n === 'is' && inner && isMatcherCall(inner)) return hamcrestMatcher(inner);
  if (n === 'not' && inner) {
    const r = isMatcherCall(inner) ? hamcrestMatcher(inner) : { name: 'equalTo', args: norm(inner.code), strength: 2 as Strength, negated: false };
    const weak = /^(nullValue|empty|emptyIterable|emptyArray|emptyString|anEmptyMap|emptyOrNullString|blankString|blankOrNullString)$/.test(r.name);
    return { name: `not.${r.name}`, args: r.args, strength: weak ? 0 : (Math.min(r.strength, 1) as Strength), negated: !r.negated };
  }
  if (!(n in HAMCREST)) return { name: n, args: norm(l.argText.code), strength: 1, negated: false };
  let strength = HAMCREST[n]!;
  if ((n === 'is' || n === 'equalTo') && /^(true|false)$/.test(norm(l.argText.code))) strength = 1;
  return { name: n, args: norm(l.argText.code), strength, negated: false };
}

function hamcrestCheck(args: Ex[]): Check[] | null {
  const a = args.length === 3 && isMessage(args[0]!) ? args.slice(1) : args;
  if (a.length !== 2) return null;
  const [actual, matcher] = a as [Ex, Ex];
  const r = hamcrestMatcher(matcher);
  let subject = actual.code;
  let exp = r.args;
  let tautology = r.name === 'anything';
  if (/^(is|equalTo|sameInstance)$/.test(r.name)) {
    tautology = alwaysEqual(subject, exp);
    [subject, exp] = symmetric(subject, exp);
  }
  return [check(subject, r.name, exp, r.strength, { negated: r.negated, tautology })];
}

// ------------------------------------------------------------------ Mockito and MockK

/** Argument matchers that accept more than one value. `eq(x)` and `same(x)` pin it, and a captor's value is checked on its own. */
const LOOSE_NAMES = ['argThat', 'isA', 'notNull', 'isNotNull', 'nullable', 'anyVararg', 'startsWith', 'endsWith', 'matches', 'contains', 'argWhere', 'check'];
const LOOSE_PREFIXES = ['ArgumentMatchers.', 'Mockito.', 'Matchers.'];

const wordChar = (c: string | undefined) => c !== undefined && /[\w$]/.test(c);

/** Finds a loose Mockito/MockK matcher in one bounded scan, including long generic arguments. */
function hasLooseArg(mask: string): boolean {
  for (let i = 0; i < mask.length; i++) {
    if (wordChar(mask[i - 1]) || mask[i] === '.') continue;
    let k = i;
    let matchedPrefix = false;
    for (const prefix of LOOSE_PREFIXES) {
      if (mask.startsWith(prefix, k)) {
        k += prefix.length;
        matchedPrefix = true;
        break;
      }
    }
    let end = k;
    if (mask.startsWith('any', k)) {
      end = k + 3;
      while (wordChar(mask[end])) end++;
    } else {
      const name = LOOSE_NAMES.find((n) => mask.startsWith(n, k) && !wordChar(mask[k + n.length]));
      if (!name) {
        if (matchedPrefix) i = k - 1;
        continue;
      }
      end = k + name.length;
    }
    k = end;
    while (k < mask.length && /\s/.test(mask[k]!)) k++;
    if (mask[k] === '<') {
      k++;
      while (k < mask.length && mask[k] !== '>') k++;
      if (k >= mask.length) return false;
      k++;
      while (k < mask.length && /\s/.test(mask[k]!)) k++;
    }
    if (mask[k] === '(' || mask[k] === '{') return true;
    // A qualified name that did not end in a matcher cannot hide one later in the same token.
    if (matchedPrefix) i = k - 1;
  }
  return false;
}

function verifyMode(mode: Ex | undefined): { text: string; strength: Strength } {
  if (!mode) return { text: '', strength: 2 };
  const t = norm(mode.code);
  return { text: t, strength: /\b(atLeastOnce|atLeast|atMost|atMostOnce)\s*\(/.test(mode.mask) ? 1 : 2 };
}

/** `verify(mock).save(user)`, `verify(mock, times(2)).save(any())`, `verifyNoInteractions(mock)`, BDD `then(mock).should().save(user)`. */
function mockitoCheck(c: ReturnType<typeof chain>): Check[] | null {
  const [head, call] = c.links;
  if (!head) return null;
  const hn = lastName(head.name);
  if (/^(verifyNoInteractions|verifyNoMoreInteractions|verifyZeroInteractions|confirmVerified)$/.test(hn)) return [check(head.argText.code, hn, '', 2)];
  let mock: Ex | undefined;
  let mode: Ex | undefined;
  let target = call;
  if (hn === 'verify' && head.args.length >= 1 && call) {
    [mock, mode] = head.args;
  } else if (hn === 'then' && head.args.length === 1 && call && /^should/.test(lastName(call.name))) {
    mock = head.args[0];
    const sn = lastName(call.name);
    if (sn !== 'should') return [check(mock!.code, sn, '', 2)];
    mode = call.args[0];
    target = c.links[2];
    if (!target) return null;
  } else return null;
  const m = verifyMode(mode);
  const strength = Math.max(0, m.strength - (hasLooseArg(target!.argText.mask) ? 1 : 0)) as Strength;
  return [check(`${norm(mock!.code)}.${lastName(target!.name)}`, m.text ? `verify ${m.text}` : 'verify', target!.argText.code, strength)];
}

/** MockK's `verify { mock.call() }`, `verify(exactly = 0) { ... }`, `coVerify`, `verifyOrder`. */
export function mockkCheck(head: string, body: Ex): Check | null {
  const t = head.trim();
  const prefix = /^(?:co)?[vV]erify(?:All|Order|Sequence)?/.exec(t);
  if (!prefix) return null;
  const suffix = prefix[0].replace(/^(?:co)?[vV]erify/, '');
  let k = prefix[0].length;
  while (k < t.length && /\s/.test(t[k]!)) k++;
  let params = '';
  if (k < t.length) {
    if (t[k] !== '(') return null;
    const close = matching(t, k);
    if (close < 0 || t.slice(close + 1).trim()) return null;
    params = t.slice(k + 1, close);
  }
  let strength: Strength = /\b(atLeast|atMost)\s*=/.test(params) ? 1 : 2;
  if (hasLooseArg(body.mask) || /(?<![\w.$])(any|match|more|less|range)\s*[({<]/.test(body.mask)) strength = Math.max(0, strength - 1) as Strength;
  return check(body.code, `verify${suffix}`, norm(params), strength);
}

// ------------------------------------------------------------------ infix matchers (kotest, ScalaTest, specs2, Kluent)

const KOTEST: Record<string, Strength> = {
  shouldBe: 2, shouldEqual: 2, shouldBeEqualTo: 2, shouldBeNull: 2, shouldBeEmpty: 2, shouldBeBlank: 2, shouldHaveSize: 2, shouldHaveLength: 2, shouldContainExactly: 2,
  shouldContainExactlyInAnyOrder: 2, shouldContainOnly: 2, shouldBeSameInstanceAs: 2, shouldEqualJson: 2, shouldMatchJson: 2, shouldEqualSpecifiedJson: 2,
  shouldBeEqualToComparingFields: 2, shouldBeEqualComparingTo: 2, shouldBeEqualToUsingFields: 2, shouldBeZero: 2, shouldMatch: 2, shouldHaveMessage: 2, shouldBeEqualIgnoringCase: 2,
  shouldContainExactlyEntriesOf: 2, shouldHaveSingleElement: 2, shouldBeSingleton: 1, shouldBeIn: 1, shouldBeOneOf: 1,
  shouldBeTrue: 1, shouldBeFalse: 1, shouldContain: 1, shouldContainAll: 1, shouldContainAnyOf: 1, shouldContainKey: 1, shouldContainKeys: 1, shouldContainValue: 1,
  shouldContainInOrder: 1, shouldStartWith: 1, shouldEndWith: 1, shouldBeInstanceOf: 1, shouldBeTypeOf: 1, shouldBeGreaterThan: 1, shouldBeGreaterThanOrEqual: 1,
  shouldBeLessThan: 1, shouldBeLessThanOrEqual: 1, shouldBeBetween: 1, shouldBeInRange: 1, shouldHaveKey: 1, shouldHaveValue: 1, shouldBePositive: 1, shouldBeNegative: 1,
  shouldBeSorted: 1, shouldBeUnique: 1, shouldExist: 1, shouldBeFailure: 1, shouldBeLeft: 1, shouldBeRight: 1, shouldContainIgnoringCase: 1, shouldBeLowerCase: 1,
  shouldBeUpperCase: 1, shouldHaveAtLeastSize: 1, shouldHaveAtMostSize: 1, shouldBeSuccess: 0, shouldBeSome: 0, shouldNotBeNull: 0, shouldNotBeEmpty: 0,
  shouldNotBeBlank: 0, shouldNotThrowAny: 0, shouldBeAfter: 1, shouldBeBefore: 1, shouldHaveCause: 1, shouldMatchEach: 1, shouldForAll: 1, shouldForAny: 0, shouldForNone: 1,
  shouldBeNaN: 2, shouldBeZeroInteractions: 2,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(KOTEST, null);

/** Words after ScalaTest's and specs2's `should`/`must`, and kotest's `should(matcher)`. */
const WORDS: Record<string, Strength> = {
  equal: 2, '===': 2, beEqualTo: 2, be_: 2, beTypedEqualTo: 2, equalTo: 2, haveSize: 2, haveLength: 2, haveSizeOf: 2, beNull: 2, beNone: 2, beEmpty: 2, beSome: 2,
  beRight: 2, beLeft: 2, fullyMatch: 2, beMatching: 2, beCloseTo: 2, beOneOf: 1, beTrue: 1, beFalse: 1, contain: 1, containAllOf: 1, containTheSameElementsAs: 2,
  startWith: 1, endWith: 1, include: 1, includeSubstring: 1, matchPattern: 1, beLike: 1, beAnInstanceOf: 1, beInstanceOf: 1, haveClass: 1, beGreaterThan: 1, beLessThan: 1,
  beGreaterThanOrEqualTo: 1, beLessThanOrEqualTo: 1, beBetween: 1, throwA: 1, throwAn: 1, beSuccessfulTry: 1, beFailedTry: 1, haveKey: 1, haveValue: 1, havePair: 1,
  beSorted: 1, beAsNullAs: 1, containMatch: 1, beBlank: 2, beUpperCase: 1, beLowerCase: 1, matchEach: 1,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(WORDS, null);

const NULLISH = /^(null|None|empty|Nil|beNull|beNone|beEmpty|beEmpty\(\)|beNull\(\)|beBlank\(\))$/;

/** How much `be <rest>` (ScalaTest) or `shouldBe <rest>` pins. */
function beStrength(rest: string): Strength {
  const r = norm(rest).replace(/^\((.*)\)$/, '$1');
  if (/^(defined|nonEmpty|notNull)$/.test(r)) return 0;
  if (/^(true|false|sorted)$/.test(r) || /^an?\[/.test(r) || /^an?\(/.test(r) || /^[<>]=?/.test(rest.trim()) || /^(readable|writable|executable|a\w*'\w+)/.test(r)) return 1;
  return 2;
}

/** The first top-level `should...` or `must...` word in masked text: where it starts and whether a dot comes before it. */
function verbAt(mask: string): { at: number; word: string; dotted: boolean } | null {
  let depth = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === 's' || ch === 'm' || ch === '=') && k > 0) {
      const prev = mask[k - 1]!;
      const dotted = prev === '.';
      if (!dotted && !/\s/.test(prev)) continue;
      const w = /^(?:(?:should|must)_(?:===|!==|==|!=)|should\w*|must\w*|====)(?![\w$])/.exec(mask.slice(k));
      if (!w) continue;
      return { at: k, word: w[0], dotted };
    }
  }
  return null;
}

/** `x shouldBe y`, `x.shouldBe(y)`, `x should equal (y)`, `x should not be empty`, `x must_== y`, `x should haveSize(3)`. */
export function infixCheck(e: Ex): Check[] | null {
  const v = verbAt(e.mask);
  if (!v) return null;
  const left = sliceEx(e, 0, v.dotted ? v.at - 1 : v.at);
  if (!left.mask) return null;
  // `x.shouldNotBeNull().shouldHaveSize(3)`: a chain of method-form matchers, the strongest counts.
  const results: Array<{ word: string; rest: Ex }> = [];
  let k = v.at + v.word.length;
  let word = v.word;
  if (v.dotted) {
    for (;;) {
      let j = k;
      while (j < e.mask.length && /\s/.test(e.mask[j]!)) j++;
      if (e.mask[j] === '<') {
        const c = matching(e.mask, j);
        if (c > 0) j = c + 1;
      }
      let rest: Ex = { code: '', mask: '' };
      if (e.mask[j] === '(') {
        const c = matching(e.mask, j);
        if (c < 0) return null;
        rest = sliceEx(e, j + 1, c);
        j = c + 1;
      } else if (e.mask[j] === '{') {
        const c = matching(e.mask, j);
        if (c > 0) j = c + 1;
      }
      results.push({ word, rest });
      const next = /^\s*\.\s*((?:should|must)\w*)/.exec(e.mask.slice(j));
      if (!next) break;
      word = next[1]!;
      k = j + next[0].length;
    }
  } else results.push({ word, rest: sliceEx(e, k) });
  let best: Check | null = null;
  for (const r of results) {
    const c = infixOne(left, r.word, r.rest);
    if (c && (!best || c.strength > best.strength)) best = c;
  }
  return best ? [best] : null;
}

function infixOne(left: Ex, verb: string, rest: Ex): Check | null {
  const subject = left.code;
  const value = rest.code.trim();
  const valueMask = rest.mask.trim();
  const eq = (s: Strength, matcher: string, negated = false): Check => {
    const nullish = NULLISH.test(norm(value));
    const strength: Strength = negated ? (nullish ? 0 : (Math.min(s, 1) as Strength)) : s;
    const [subj, exp] = /^(true|false)$/.test(norm(value)) || nullish ? [subject, value] : symmetric(subject, value);
    return check(subj, matcher, exp, strength, { negated, tautology: !negated && alwaysEqual(subject, value) });
  };
  if (/^(shouldBe|mustBe|shouldEqual|mustEqual|shouldBeEqualTo|====|(?:should|must)_===?)$/.test(verb)) {
    if (/^(true|false)$/.test(norm(value))) return eq(1, verb);
    return eq(beStrength(value), verb);
  }
  if (/^(shouldNotBe|mustNotBe|shouldNotEqual|mustNotEqual|shouldNotBeEqualTo|(?:should|must)_!==?)$/.test(verb)) return eq(1, verb, true);
  if (verb in KOTEST) {
    let s = KOTEST[verb]!;
    if ((verb === 'shouldBeSuccess' || verb === 'shouldBeSome' || verb === 'shouldBeRight' || verb === 'shouldBeLeft') && value) s = 2;
    return check(subject, verb, value, s, { tautology: verb === 'shouldBeNull' && norm(subject) === 'null' });
  }
  if (/^(should|must|shouldNot|mustNot)$/.test(verb)) {
    let negated = /Not$/.test(verb);
    let m = valueMask;
    let c = value;
    const not = /^not\b\s*/.exec(m);
    if (not) {
      negated = !negated;
      m = m.slice(not[0].length);
      c = c.slice(not[0].length);
    }
    // kotest's `x should haveLength(3)` and specs2's `must not(beEmpty)`
    const wrapped = /^not\s*\(/.exec(m);
    if (wrapped && m.endsWith(')')) {
      negated = !negated;
      m = m.slice(wrapped[0].length, -1).trim();
      c = c.slice(wrapped[0].length, -1).trim();
    }
    const w = /^(===|[\w$]+_?(?:==|<=|>=|<|>)?)/.exec(m)?.[0] ?? '';
    const after = c.slice(w.length).trim();
    let s: Strength;
    if (w === 'be') s = beStrength(after);
    else if (w === 'have') s = /^(size|length|message|sizeOf)\b/.test(after) ? 2 : 1;
    else if (w === 'contain') s = /^(theSameElementsAs|theSameElementsInOrderAs|only|inOrderOnly|exactly)\b/.test(after) ? 2 : 1;
    else if (/^be_(==|===)$/.test(w)) s = 2;
    else if (/^be_[<>]/.test(w)) s = 1;
    else if (w === 'beSome' || w === 'beRight' || w === 'beLeft') s = after ? 2 : 0;
    else if (w === 'throwA' || w === 'throwAn') s = /message\s*=/.test(after) ? 2 : 1;
    else s = WORDS[w] ?? 1;
    const nullish = NULLISH.test(norm(after)) || /^(beNull|beNone|beEmpty|beBlank)$/.test(w) || (w === 'be' && /^\(?(null|None|empty|Nil)\)?$/.test(norm(after)));
    if (negated) s = nullish ? 0 : (Math.min(s, 1) as Strength);
    const args = norm(after.replace(/^\((.*)\)$/s, '$1'));
    const exact = !negated && /^(equal|===|be|beEqualTo|be_==|beTypedEqualTo)$/.test(w) && s === 2;
    const [subj, exp] = exact && !nullish ? symmetric(subject, args) : [subject, args];
    return check(subj, `${verb === 'shouldNot' || verb === 'mustNot' ? `${verb} ` : negated ? 'not ' : ''}${w}`.trim(), exp, s, { negated, tautology: exact && alwaysEqual(subject, args) });
  }
  // Other kotest-style names: shouldNotContain, shouldNotHaveSize ...
  if (/^(should|must)Not\w+/.test(verb)) {
    const nullish = /(Null|Empty|Blank)$/.test(verb);
    return check(subject, verb, value, nullish ? 0 : 1, { negated: true });
  }
  if (/^(should|must)\w+/.test(verb)) return check(subject, verb, value, 1);
  return null;
}

// ------------------------------------------------------------------ one statement

/** Kotlin and Scala blocks that check: `shouldThrow<X> { }`, `assertFailsWith<X> { }`, `intercept[X] { }`, `verify { }`, `assertTrue { }`. */
export function blockCheck(e: Ex, body: Ex | null, ctx: Ctx): Check[] | null {
  const m = e.mask;
  const gen = /^([\w.]*?)(\w+)\s*(?:<\s*([^>]*)>|\[\s*([^\]]*)\])?\s*/.exec(m);
  if (!gen) return null;
  const name = gen[2]!;
  const type = (gen[3] ?? gen[4] ?? '').trim();
  const typeCode = type ? className(e.code.slice(gen.index + gen[0].indexOf(type), gen.index + gen[0].indexOf(type) + type.length)) : '';
  const afterHead = m.slice(gen[0].length);
  const subject = body?.code ?? '';
  if (/^shouldThrow(Exactly)?(Unit)?$|^shouldThrowExactlyUnit$|^assertFailsWith$|^assertThrows$|^intercept$|^expectThrows$|^assertThrowsExactly$/.test(name) && (type || name === 'assertFailsWith')) {
    if (!type) return null;
    return [check(subject, name, typeCode, broadThrowable(typeCode) ? 0 : 1)];
  }
  if (/^(shouldThrowAny|shouldThrowAnyUnit|shouldNotThrowAny|shouldNotThrowAnyUnit|shouldNotThrow|shouldNotThrowUnit|shouldNotThrowExactly|shouldNotThrowExactlyUnit|assertFails|shouldFail|noException)$/.test(name) && !afterHead.startsWith('(') ) return [check(subject, name, typeCode, 0)];
  if (/^(shouldThrowWithMessage|shouldThrowMessage|shouldFailWithMessage|interceptMessage|assertFailsWithMessage)$/.test(name)) {
    const open = gen[0].length;
    if (m[open] !== '(') return null;
    const close = matching(m, open);
    if (close < 0) return null;
    return [check(subject, name, [typeCode, e.code.slice(open + 1, close).trim()].filter(Boolean).join(','), 2)];
  }
  if ((name === 'assertTypeError' || name === 'assertDoesNotCompile') && m[gen[0].length] === '(') return [check(e.code.slice(gen[0].length), name, '', 1)];
  if (body && /^(?:verify|coVerify)(All|Order|Sequence)?$/.test(name) && ctx.lang === 'kotlin') {
    const mk = mockkCheck(m.slice(gen.index + gen[1]!.length).replace(/\{[^]*$/, '').trim(), body);
    return mk ? [mk] : null;
  }
  if (body && (name === 'assertTrue' || name === 'assertFalse') && !afterHead.startsWith('(')) return conditionChecks(lastExpression(body).code, lastExpression(body).mask, name === 'assertFalse', jvmPredicate);
  return null;
}

/** Checks inside lambdas that are expressions rather than blocks: `assertAll(() -> assertEquals(1, a), ...)`, `xs.forEach(x -> assertTrue(x > 0))`. */
export function lambdaChecks(e: Ex, read: (e: Ex) => Check[]): Check[] {
  const out: Check[] = [];
  const m = e.mask;
  let k = 0;
  while (k < m.length) {
    const arrow = m.indexOf('->', k);
    if (arrow < 0) break;
    let start = arrow + 2;
    while (start < m.length && /\s/.test(m[start]!)) start++;
    if (m[start] === '{') {
      k = start + 1;
      continue;
    }
    let depth = 0;
    let end = start;
    for (; end < m.length; end++) {
      const ch = m[end]!;
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (ch === ',' || ch === ';')) break;
    }
    const body = sliceEx(e, start, end);
    if (body.mask) out.push(...read(body));
    k = Math.max(end, arrow + 2);
  }
  return out;
}

/** The checks one statement's expression makes, for every JVM assertion library. */
export function jvmChecks(e: Ex, ctx: Ctx, read: (e: Ex) => Check[]): Check[] | null {
  if (!e.mask) return null;
  const c = chain(e);
  const head = c.links[0];
  if (head) {
    const hn = lastName(head.name);
    // Kotlin and Scala lambdas are blocks, read where they are visited.
    if (hn === 'assertAll') return ctx.lang === 'java' ? lambdaChecks(e, read) : [];
    if (/^(fail|failBecauseExceptionWasNotThrown|succeed)$/.test(hn)) return [];
    const ends = c.end >= e.mask.length;
    if (hn === 'assertThat' && head.args.length >= 2 && c.links.length === 1) return hamcrestCheck(head.args);
    const fluent = fluentCheck(c);
    if (fluent) return fluent;
    const mock = mockitoCheck(c);
    if (mock) return mock;
    if (c.links.length === 1 && head.args.length > 0 && /(^|\.)(expect|expectMessage|expectCause)$/.test(head.name) && /^(thrown|exception|expectedException|exceptionRule|expected|ee|rule)\./.test(head.name)) {
      const n = lastName(head.name);
      const arg = head.args[0]!;
      if (n === 'expect' && !/\.class$|instanceOf\s*\(/.test(norm(arg.code))) return null;
      return [check('thrown', n, n === 'expect' ? className(arg.code) : arg.code, n === 'expectMessage' && !/containsString|startsWith/.test(arg.mask) ? 2 : 1)];
    }
    if (c.links.length === 1 && (ends || ctx.lang !== 'java')) {
      const j = junitCheck(head.name, head.args, ctx, undefined, head.generic);
      if (j) return j;
    }
  }
  return null;
}

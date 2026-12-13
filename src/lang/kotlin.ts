import type { TestFileModel } from '../testModel.js';
import { alwaysEqual, buildModel, check, symmetric, type Check, type Found, type Reader } from './build.js';
import { addPending, ifFailChecks, jvmSkip, quietBody, returnsEarly, tryEndsWithFail } from './java.js';
import {
  annotationMods,
  annotationContext,
  annotationRaises,
  annotationRows,
  annotations,
  backtick,
  blockCheck,
  blockEx,
  importStars,
  infixCheck,
  junitCheck,
  jvmChecks,
  isTestAnnotation,
  rowCheck,
  exprBlock,
  stripAssignment,
  stmtEx,
  stringAt,
  stringValue,
  styleOf,
  templated,
  unquoteName,
  type Annotation,
  type Ctx,
  type Providers,
  type Row,
} from './jvm.js';
import { argsOf, chain, lastName, matching, norm, quoted, readSource, sliceEx, walk, type Block, type Ex, type Lit, type Source, type Stmt, type Syntax } from './source.js';

/**
 * Kotlin tests: JUnit and kotlin.test functions (backtick names with spaces included), kotest's
 * spec styles (FunSpec, StringSpec, DescribeSpec, BehaviorSpec, ShouldSpec, FreeSpec, WordSpec,
 * FeatureSpec, ExpectSpec) and Spek, with kotest matchers, MockK's verify blocks, and the JVM
 * assertion libraries Java tests use.
 */

function kotlinLiteral(src: string, i: number): Lit | null {
  const c = src[i];
  if (c === '"') {
    const triple = src.startsWith('"""', i);
    return templated(src, i, triple ? '"""' : '"', { escapes: !triple, templates: true, inner: kotlinLiteral });
  }
  if (c === "'") return quoted(src, i, "'");
  if (c === '`') return backtick(src, i);
  return null;
}

export const KOTLIN_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  nestedComments: true,
  newlineEnds: true,
  literal: kotlinLiteral,
};

const CLASS = /^(?:(?:public|internal|private|protected|open|abstract|sealed|data|inner|enum|annotation|value|final|expect|actual)\s+)*(?:class|object|interface)\s+([\w$]+|`[^`]*`)/;
const FUN = /^(?:(?:public|internal|private|protected|open|override|suspend|final|inline|tailrec|operator|infix|abstract|actual|expect)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w$.]+\.)?([\w$]+|`[^`]*`)\s*\(/;

interface KDecl {
  anns: Annotation[];
  kind: 'class' | 'fun';
  name: string;
  modifiers: string[];
  returnType: string;
  body: Block;
  /** The body is an expression after `=`, not a block. */
  expression: boolean;
  expressionMask: string;
}

/** The name a declaration regex matched as its first group, read from the code (backticks kept in the mask only). */
const nameAt = (s: Stmt, at: number, m: RegExpExecArray) => {
  const from = at + m.index + m[0].lastIndexOf(m[1]!);
  return unquoteName(s.code.slice(from, from + m[1]!.length));
};

/** The class or function a statement declares. */
export function kotlinDecl(s: Stmt, src: Source): KDecl | null {
  const { list, restAt, open } = annotations({ code: s.code, mask: s.mask });
  if (open) return null;
  let at = restAt;
  while (at < s.mask.length && /\s/.test(s.mask[at]!)) at++;
  const rest = s.mask.slice(at);
  const cls = CLASS.exec(rest);
  if (cls) {
    const body = s.blocks.find((b) => b.open > s.start + at);
    const prefix = rest.slice(0, rest.indexOf(cls[0]!));
    const modifiers = prefix.match(/[\w-]+/g) ?? [];
    return body ? { anns: list, kind: 'class', name: nameAt(s, at, cls), modifiers, returnType: '', body, expression: false, expressionMask: '' } : null;
  }
  const f = FUN.exec(rest);
  if (!f) return null;
  const name = nameAt(s, at, f);
  const funAt = rest.indexOf('fun');
  const modifiers = (funAt >= 0 ? rest.slice(0, funAt).match(/[\w-]+/g) : []) ?? [];
  const close = matching(s.mask, at + f[0].length - 1);
  if (close < 0) return null;
  // After the parameters: an optional return type, then `{` or `=`.
  let depth = 0;
  for (let k = close + 1; k < s.mask.length; k++) {
    const ch = s.mask[k]!;
    if ('(<['.includes(ch)) depth++;
    else if (')]'.includes(ch) || (ch === '>' && s.mask[k - 1] !== '-')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '{') {
      const body = s.blocks.find((b) => b.open === s.start + k);
      const before = s.mask.slice(close + 1, k).trim();
      const colon = before.lastIndexOf(':');
      const returnType = colon >= 0 ? before.slice(colon + 1).trim() : '';
      return body ? { anns: list, kind: 'fun', name, modifiers, returnType, body, expression: false, expressionMask: '' } : null;
    } else if (depth === 0 && ch === '=' && s.mask[k + 1] !== '=') {
      const before = s.mask.slice(close + 1, k).trim();
      const colon = before.lastIndexOf(':');
      const returnType = colon >= 0 ? before.slice(colon + 1).trim() : '';
      return { anns: list, kind: 'fun', name, modifiers, returnType, body: exprBlock(s, k + 1, src), expression: true, expressionMask: s.mask.slice(k + 1).trim() };
    }
  }
  return null;
}

/** Function bodies by name, for `@MethodSource`. */
function providers(src: Source): Providers {
  const out: Providers = new Map();
  for (const s of walk(src.body)) {
    if (!/\bfun\b/.test(s.mask)) continue;
    const d = kotlinDecl(s, src);
    if (d?.kind !== 'fun') continue;
    out.set(d.name, d.expression && d.body.body[0] ? stmtEx(d.body.body[0]) : blockEx(src, d.body));
  }
  return out;
}

function expressionReturnsUnit(mask: string): boolean {
  const t = mask.trim();
  if (!t || t.startsWith('{')) return false;
  const name = /^[\w$.]+/.exec(t)?.[0] ?? '';
  return /^(?:runTest|coRunTest|runBlocking|assert\w*|fail|error|println|print|Unit|TODO)$/.test(name.split('.').pop() ?? name);
}

// kotest and Spek: containers hold tests, leaves are tests.
const CONTAINER = new Set(['context', 'describe', 'given', 'when', 'and', 'feature', 'group']);
const LEAF = new Set(['test', 'it', 'should', 'then', 'scenario', 'expect']);

/** The statement's last block, when the statement ends with it: the body of `test("x") { ... }`. */
function trailingBlock(s: Stmt): Block | null {
  const b = s.blocks.at(-1);
  if (!b || s.mask.slice(b.close - s.start + 1).trim()) return null;
  return b;
}

const headOf = (s: Stmt, b: Block): Ex => sliceEx({ code: s.code, mask: s.mask }, 0, b.open - s.start);

interface DslDecl {
  verb: string;
  name: string;
  /** Arguments after the name, and the arguments of a `.config(...)` call. */
  options: string;
  form: 'call' | 'string' | 'free' | 'word';
}

/** Reads `test("name")`, `xit("name")`, `"name".config(...)`, `"name" - ` or `"name" should ` before a block. */
function dslHead(head: Ex): DslDecl | null {
  const m = head.mask;
  // The verb is read from the code: the mask blanks the inside of `when`.
  const call = /^(`when`|[A-Za-z]+)\s*\(\s*/.exec(head.code);
  const q = stringAt(m, call ? call[0].length : 0);
  if (!q) return null;
  const name = stringValue(head.code.slice(q[0], q[1]));
  if (name === null) return null;
  let k = q[1];
  let options = '';
  if (call) {
    const close = matching(m, call[0].indexOf('('));
    if (close < 0) return null;
    options = head.code.slice(k, close);
    k = close + 1;
  }
  const cfg = /^\s*\.\s*config\s*\(/.exec(m.slice(k));
  if (cfg) {
    const open = k + cfg[0].length - 1;
    const close = matching(m, open);
    if (close < 0) return null;
    options += `,${head.code.slice(open + 1, close)}`;
    k = close + 1;
  }
  const tail = m.slice(k).trim();
  let form: DslDecl['form'] = call ? 'call' : 'string';
  if (!call && tail === '-') form = 'free';
  else if (!call && /^(should|When|when|`when`|Should)$/.test(tail)) form = 'word';
  else if (tail) return null;
  return { verb: call ? call[1]!.replace(/`/g, '') : '', name, options, form };
}

/** A block whose statements declare kotest or Spek tests. */
const declaresInside = (b: Block) => b.body.some((x) => {
  const t = trailingBlock(x);
  return !!t && !!dslHead(headOf(x, t));
});

/** The rows of kotest's `withData(...)`, `forAll(row(...), ...)` and `table(headers(...), row(...))`. */
function dataRows(e: Ex): Row[] {
  const rows: Row[] = [];
  const wd = /^withData\s*\(/.exec(e.mask);
  if (wd) {
    const close = matching(e.mask, wd[0].length - 1);
    if (close < 0) return rows;
    let items = argsOf(sliceEx(e, wd[0].length, close)).filter((a) => !/^nameFn\s*=/.test(a.mask));
    const one = items.length === 1 ? /^(?:listOf|setOf|sequenceOf|arrayOf|mapOf|mutableListOf)\s*\(/.exec(items[0]!.mask) : null;
    if (one) items = argsOf(sliceEx(items[0]!, one[0].length, items[0]!.mask.length - 1));
    for (const it of items) rows.push({ first: (it.code.split(/\s+to\s+/)[0] ?? it.code).trim(), text: norm(it.code) });
    return rows;
  }
  const stack: Array<{ open: number; row: number }> = [];
  const found: Array<{ open: number; close: number }> = [];
  for (let k = 0; k < e.mask.length; k++) {
    if (e.mask[k] === '(') {
      let p = k - 1;
      while (p >= 0 && /\s/.test(e.mask[p]!)) p--;
      const row = p >= 2 && e.mask.slice(p - 2, p + 1) === 'row' && !/[\w.$]/.test(e.mask[p - 3] ?? '');
      const rowIndex = row ? found.push({ open: k, close: -1 }) - 1 : -1;
      stack.push({ open: k, row: rowIndex });
    } else if (e.mask[k] === ')') {
      const open = stack.pop();
      if (open && open.row >= 0) found[open.row]!.close = k;
    }
  }
  for (const { open, close } of found) {
    if (close < 0) continue;
    const args = argsOf(sliceEx(e, open + 1, close));
    rows.push({ first: args[0]?.code.trim() ?? '', text: norm(e.code.slice(open + 1, close)) });
  }
  return rows;
}

/** Strips what comes before the checked expression: `val x =`, `x =`, `return`, a lambda's or `when` branch's `... ->`. */
function expression(e: Ex): Ex {
  const returned = /^return(?:@[\w$]+)?\b\s*/.exec(e.mask);
  if (returned) return expression(sliceEx(e, returned[0].length));
  const assignment = stripAssignment(e);
  if (assignment !== e) return assignment;
  let depth = 0;
  for (let k = 0; k < e.mask.length - 1; k++) {
    const ch = e.mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '-' && e.mask[k + 1] === '>') {
      if (/^[\w$\s,():<>?."`!]*$/.test(e.mask.slice(0, k))) return expression(sliceEx(e, k + 2));
      break;
    }
  }
  return e;
}

type Pending = Map<string, { checks: Check[]; line: number; text: string }>;

function makeReader(text: string, src: Source): { reader: Reader; pending: Pending } {
  const ctx: Ctx = { style: styleOf(text, 'kotlin'), lang: 'kotlin' };
  const annCtx = annotationContext(text);
  const kotest = /\bio\.kotest\b/.test(text);
  const spek = /\borg\.spekframework\b/.test(text);
  const index = providers(src);
  const pending: Pending = new Map();
  const withData = new Map<string, number>();

  /** Checks in an expression with no trailing block of its own. */
  const readEx = (x: Ex): Check[] => jvmChecks(x, ctx, readEx) ?? infixCheck(x) ?? [];

  const read = (s: Stmt): Check[] => {
    const full = expression(stmtEx(s));
    const out: Check[] = [];
    // `val user = repo.find(id) ?: fail("missing")` checks that the value isn't null.
    const elvis = /\?:\s*(?:fail|error)\s*\(|\?:\s*throw\b/.exec(full.mask);
    if (elvis) out.push(check(full.code.slice(0, elvis.index), '?:', '', 0, { negated: true }));
    const b = trailingBlock(s);
    if (b) {
      const head = expression(headOf(s, b));
      const body = blockEx(src, b);
      const bc = blockCheck(head, body, ctx);
      if (bc) return [...out, ...bc];
      const c = chain(head);
      const link = c.links[0];
      if (c.links.length === 1 && link && c.end >= head.mask.length) {
        // kotlin.test's expect(expected) { actual }
        if (link.name === 'expect' && link.args.length === 1) {
          const [subj, exp] = symmetric(body.code, link.args[0]!.code);
          return [...out, check(subj, 'expect', exp, 2, { tautology: alwaysEqual(body.code, link.args[0]!.code) })];
        }
        // JUnit and kotlin.test calls with a trailing lambda: assertThrows(X::class.java) { ... }, assertFailsWith(X::class) { ... }
        if (/^(assertThrows|assertFailsWith|assertDoesNotThrow|assertTimeout|assertTimeoutPreemptively|assertFails|assertTrue|assertFalse)$/.test(lastName(link.name))) {
          const j = junitCheck(link.name, link.args, ctx, body, link.generic);
          if (j) return [...out, ...j];
        }
      }
    }
    return [...out, ...readEx(full)];
  };

  const reader: Reader = {
    declares(s, at) {
      const key = (name: string) => [...at.suitePath, ...(at.test ? [at.test.name] : []), name].join(' › ');
      if (!at.test && /^(?:@|(?:[\w]+\s+)*(?:fun|class|object|interface)\b)/.test(s.mask)) {
        const d = kotlinDecl(s, src);
        if (d?.kind === 'class') return [{ kind: 'suite', name: d.name, mods: annotationMods(d.anns, annCtx), body: d.body }];
        if (d?.kind === 'fun') {
          if (!d.anns.some((a) => isTestAnnotation(a, annCtx))) return [];
          const checks: Check[] = annotationRows(d.anns, d.name, index).map(rowCheck);
          const raises = annotationRaises(d.anns);
          if (raises) checks.push(raises);
          if (checks.length) pending.set(key(d.name), { checks, line: s.line, text: s.code.slice(0, Math.max(0, d.body.open - s.start)) });
          const mods = annotationMods(d.anns, annCtx);
          const explicitType = d.returnType.replace(/\s+/g, '');
          const invalidExpression = d.expression && (!!explicitType && explicitType !== 'Unit' || !explicitType && !expressionReturnsUnit(d.expressionMask));
          if (d.modifiers.includes('private') || d.modifiers.includes('abstract') || invalidExpression) mods.push('skip');
          return [{ kind: 'test', name: d.name, mods: [...new Set(mods)], body: d.body }];
        }
      }
      if (!kotest && !spek) return [];
      const b = trailingBlock(s);
      if (!b) return [];
      const head = headOf(s, b);
      if (kotest && /^withData\s*\(/.test(head.mask)) {
        // Inside a container each row becomes a test; the rows are its checks.
        if (at.test) return [];
        const path = at.suitePath.join(' › ');
        const n = (withData.get(path) ?? 0) + 1;
        withData.set(path, n);
        const name = n === 1 ? 'withData' : `withData ${n}`;
        const rows = dataRows(head).map(rowCheck);
        if (rows.length) pending.set(key(name), { checks: rows, line: s.line, text: head.code });
        return [{ kind: 'test', name, mods: [], body: b }];
      }
      const d = dslHead(head);
      if (!d) return [];
      let name = d.name;
      const mods: string[] = [];
      let verb = d.verb;
      const known = (v: string) => CONTAINER.has(v.toLowerCase()) || LEAF.has(v.toLowerCase());
      if (/^x[a-zA-Z]/.test(verb) && known(verb.slice(1))) {
        mods.push('skip');
        verb = verb.slice(1);
      } else if (/^f[a-z]/.test(verb) && known(verb.slice(1))) {
        mods.push('only');
        verb = verb.slice(1);
      }
      verb = verb.toLowerCase();
      if (name.startsWith('!')) {
        mods.push('skip');
        name = name.slice(1);
      } else if (name.startsWith('f:')) {
        mods.push('only');
        name = name.slice(2);
      }
      if (/\benabled\s*=\s*false\b/.test(d.options) || /\bskip\s*=\s*Skip\.Yes\b/.test(d.options)) mods.push('skip');
      else if (/\benabled\s*=(?!=)/.test(d.options) || /\b(enabledIf|enabledOrReasonIf)\s*=/.test(d.options)) mods.push('skipIf');
      let kind: Found['kind'];
      if (d.form === 'free' || d.form === 'word') kind = 'suite';
      else if (d.form === 'string') kind = 'test';
      else if (!known(verb)) return [];
      else if (spek) kind = declaresInside(b) ? 'suite' : 'test';
      else kind = CONTAINER.has(verb) ? 'suite' : 'test';
      if (kind === 'suite' && at.test) return [];
      return [{ kind, name: name.trim(), mods, body: b }];
    },

    checks(s) {
      const b = trailingBlock(s);
      return [...ifFailChecks(s), ...dataRows(b ? headOf(s, b) : stmtEx(s)).map(rowCheck), ...read(s)];
    },

    skip(s) {
      return jvmSkip(s.mask);
    },

    swallows(s, b, i) {
      if (/^catch\b/.test(b.head)) {
        const t = s.blocks[0];
        if (!t || !/^try\b/.test(t.head) || tryEndsWithFail(t)) return false;
        return quietBody(b.body);
      }
      // runCatching { ... } whose failure nobody reads
      if (i === 0 && /^(?:kotlin\.)?runCatching$/.test(b.head)) {
        const after = s.mask.slice(b.close - s.start + 1).trim();
        return after === '' || /^\.(onFailure|getOrNull|getOrDefault|getOrElse)\b/.test(after);
      }
      return false;
    },

    returns(s) {
      return returnsEarly(s) || /\?:\s*return\b/.test(s.mask);
    },

    isHelper(s) {
      return (
        /^(?:(?:private|internal|inline|suspend)\s+)*fun\b/.test(s.mask) ||
        /^(?:val|var)\s+[\w$]+(?:\s*:[^=]*)?=\s*(?:\{|fun\b)/.test(s.mask) ||
        /\bobject\s*:\s*[\w$.<>]+(?:\s*\([^()]*\))?\s*\{/.test(s.mask) ||
        /^(?:(?:private|data|inner|abstract|open)\s+)*(?:class|object|interface)\b/.test(s.mask)
      );
    },
  };
  return { reader, pending };
}

export function analyzeKotlinTestFile(_file: string, text: string): TestFileModel {
  const src = readSource(importStars(text), KOTLIN_SYNTAX);
  const { reader, pending } = makeReader(text, src);
  const model = buildModel(src, reader);
  addPending(model, pending);
  return model;
}

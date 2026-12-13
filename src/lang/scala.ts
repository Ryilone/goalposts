import type { TestFileModel } from '../testModel.js';
import { alwaysEqual, buildModel, check, symmetric, type Check, type Found, type Reader } from './build.js';
import { addPending, ifCondition, ifFailChecks, jvmSkip, returnsEarly, tryEndsWithFail } from './java.js';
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
  broadThrowable,
  className,
  exprBlock,
  infixCheck,
  isTestAnnotation,
  jvmChecks,
  rowCheck,
  stmtEx,
  stringAt,
  stringValue,
  stripAssignment,
  styleOf,
  templated,
  unquoteName,
  type Annotation,
  type Ctx,
  type Providers,
  type Row,
} from './jvm.js';
import { argsOf, matching, norm, quoted, readSource, sliceEx, walk, type Block, type Ex, type Lit, type Source, type Stmt, type Syntax } from './source.js';

/**
 * Scala tests in the brace style of Scala 2: ScalaTest's spec styles (FunSuite, FlatSpec,
 * WordSpec, FreeSpec, FunSpec, PropSpec, FeatureSpec), munit, specs2, utest and JUnit, with
 * ScalaTest's and specs2's matchers, assertions and table rows. Scala 3's indentation syntax,
 * which has no braces, is not read.
 */

function scalaLiteral(src: string, i: number): Lit | null {
  const c = src[i];
  if (c === '"') {
    // An identifier right before the quote makes an interpolator: s"...", f"...", raw"...", sql"...".
    const interpolated = i > 0 && /[\p{L}\p{N}_$]/u.test(src[i - 1]!);
    const triple = src.startsWith('"""', i);
    return templated(src, i, triple ? '"""' : '"', { escapes: !triple, templates: interpolated, dollarEscape: true, inner: scalaLiteral });
  }
  if (c === "'") {
    // 'a' and '\n' are characters; 'sym is a symbol literal and '{ ... } a Scala 3 quote.
    if (src[i + 1] === '\\') return quoted(src, i, "'");
    if (src[i + 2] === "'" && src[i + 1] !== '\n' && src[i + 1] !== undefined) return { end: i + 3, from: i + 1, to: i + 2 };
    return null;
  }
  if (c === '`') return backtick(src, i);
  return null;
}

export const SCALA_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  nestedComments: true,
  newlineEnds: true,
  literal: scalaLiteral,
};

const CLASS = /^(?:(?:abstract|final|sealed|case|private|protected|implicit|open|private\[[\w$]+\]|protected\[[\w$]+\])\s+)*(?:class|object|trait)\s+([\w$]+|`[^`]*`)/;
const DEF = /^(?:(?:override|private|protected|final|implicit|inline|private\[[\w$]+\]|protected\[[\w$]+\])\s+)*def\s+([\w$]+|`[^`]*`)/;

interface SDecl {
  anns: Annotation[];
  kind: 'class' | 'def';
  classForm?: 'class' | 'object' | 'trait';
  abstractClass?: boolean;
  name: string;
  body: Block;
}

const nameAt = (s: Stmt, at: number, m: RegExpExecArray) => {
  const from = at + m.index + m[0].lastIndexOf(m[1]!);
  return unquoteName(s.code.slice(from, from + m[1]!.length));
};

/** The class, object, trait or method a statement declares. */
function scalaDecl(s: Stmt, src: Source): SDecl | null {
  const { list, restAt, open } = annotations({ code: s.code, mask: s.mask });
  if (open) return null;
  let at = restAt;
  while (at < s.mask.length && /\s/.test(s.mask[at]!)) at++;
  const rest = s.mask.slice(at);
  const cls = CLASS.exec(rest);
  if (cls) {
    const body = s.blocks.find((b) => b.open > s.start + at);
    const classForm = /\b(object|trait|class)\b/.exec(rest)?.[1] as SDecl['classForm'];
    return body ? { anns: list, kind: 'class', classForm, abstractClass: /\babstract\s+class\b/.test(rest), name: nameAt(s, at, cls), body } : null;
  }
  const d = DEF.exec(rest);
  if (!d) return null;
  // After the name: type parameters, parameter lists and a result type, then `=` or `{`.
  let depth = 0;
  for (let k = at + d[0].length; k < s.mask.length; k++) {
    const ch = s.mask[k]!;
    if ('(['.includes(ch)) depth++;
    else if (')]'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '{') {
      const body = s.blocks.find((b) => b.open === s.start + k);
      return body ? { anns: list, kind: 'def', name: nameAt(s, at, d), body } : null;
    } else if (depth === 0 && ch === '=' && s.mask[k + 1] !== '>' && s.mask[k + 1] !== '=') {
      return { anns: list, kind: 'def', name: nameAt(s, at, d), body: exprBlock(s, k + 1, src) };
    }
  }
  return null;
}

function providers(src: Source): Providers {
  const out: Providers = new Map();
  for (const s of walk(src.body)) {
    if (!/\bdef\b/.test(s.mask)) continue;
    const d = scalaDecl(s, src);
    if (d?.kind !== 'def') continue;
    out.set(d.name, src.code[d.body.open] === '{' ? blockEx(src, d.body) : stmtEx(d.body.body[0] ?? s));
  }
  return out;
}

/** The statement's last block, when the statement ends with it. */
function trailingBlock(s: Stmt): Block | null {
  const b = s.blocks.at(-1);
  if (!b || s.mask.slice(b.close - s.start + 1).trim()) return null;
  return b;
}

const headOf = (s: Stmt, b: Block): Ex => sliceEx({ code: s.code, mask: s.mask }, 0, b.open - s.start);

interface Dsl {
  kind: Found['kind'] | 'peek';
  name: string;
  mods: string[];
  /** FlatSpec: the subject that later `it should ...` lines refer to. */
  subject?: string;
  /** FlatSpec: `it`, `they` or `ignore` stand for the last subject. */
  usesSubject?: boolean;
  verb?: string;
}

const str = (e: Ex, at: number): { value: string; end: number } | null => {
  const q = stringAt(e.mask, at);
  if (!q) return null;
  const value = stringValue(e.code.slice(q[0], q[1]));
  return value === null ? null : { value, end: q[1] };
};

/** Start of a trailing `in pending`/`is (pending)` suffix, or null. */
function pendingTailStart(mask: string): number | null {
  let end = mask.length;
  while (end > 0 && /\s/.test(mask[end - 1]!)) end--;
  if (mask[end - 1] === ')') {
    end--;
    while (end > 0 && /\s/.test(mask[end - 1]!)) end--;
  }
  if (!mask.slice(Math.max(0, end - 7), end).endsWith('pending')) return null;
  let k = end - 7;
  while (k > 0 && /\s/.test(mask[k - 1]!)) k--;
  if (mask[k - 1] === '(') {
    k--;
    while (k > 0 && /\s/.test(mask[k - 1]!)) k--;
  }
  const wordEnd = k;
  while (k > 0 && /[\w$]/.test(mask[k - 1]!)) k--;
  const word = mask.slice(k, wordEnd);
  if (word !== 'in' && word !== 'is') return null;
  return k > 0 && /\s/.test(mask[k - 1]!) ? k - 1 : null;
}

/** A ScalaTest, munit, specs2 or utest declaration before a body, or before `in pending`. */
function dslHead(head: Ex, bodiless: boolean): Dsl | null {
  const m = head.mask;
  // test("name"), ignore("name"), it("name"), describe("name"), property("name"), Scenario("name") ...
  const call = /^(test|ignore|it|they|describe|property|Feature|feature|Scenario|scenario)\s*\(\s*/.exec(m);
  if (call) {
    const s = str(head, call[0].length);
    if (!s) return null;
    const c = matching(m, call[0].indexOf('('));
    if (c < 0) return null;
    const inParens = m.slice(s.end, c);
    const tail = m.slice(c + 1).trim();
    const mods: string[] = [];
    // munit: test("name".ignore), .only, .fail, .pending, chained with .tag(...) or .flaky
    const options = inParens.split(',')[0] ?? '';
    if (/\.\s*(ignore|pending)\b/.test(options)) mods.push('skip');
    if (/\.\s*only\b/.test(options)) mods.push('only');
    if (/\.\s*fail\b/.test(options)) mods.push('fails');
    if (/\.\s*tag\s*\(\s*(?:munit\.)?Ignore\b/.test(tail) || /\.\s*tag\s*\(\s*(?:org\.scalatest\.)?Ignore\b/.test(inParens)) mods.push('skip');
    const verb = call[1]!;
    if (verb === 'ignore') mods.push('skip');
    // `it("x") (pending)` has no body
    const tagTail = /^\.\s*tag\s*\(\s*(?:munit\.)?Ignore\s*\)$/.test(tail);
    if (bodiless ? !/^\(\s*pending\s*\)$/.test(tail) : tail && !tagTail) return null;
    if (bodiless) mods.push('skip');
    const kind = /^(describe|Feature|feature)$/.test(verb) ? 'suite' : 'test';
    return { kind, name: s.value, mods: [...new Set(mods)], verb };
  }
  const pendingAt = pendingTailStart(m);
  if (bodiless && pendingAt === null) return null;
  const m2 = bodiless && pendingAt !== null ? `${m.slice(0, pendingAt)} in` : m;
  // FlatSpec: "Subject" should "do y" in, it should "do y" in, ignore should "y" in
  const flat = /^(?:("[^"]*")|(it|they|ignore))\s+(should|must|can)\s+("[^"]*")\s+(?:taggedAs\s*\(.*\)\s+)?(in|ignore|is)$/.exec(m2);
  if (flat) {
    const subj = flat[1] ? str(head, 0) : null;
    const nameStart = flat.index + flat[0].indexOf(flat[4]!, (flat[1] ?? flat[2]!).length + 1);
    const n = str(head, nameStart);
    if (!n) return null;
    const mods = flat[2] === 'ignore' || flat[5] === 'ignore' || bodiless || /taggedAs\s*\(\s*(?:org\.scalatest\.)?Ignore\b/.test(flat[0]!) ? ['skip'] : [];
    return { kind: 'test', name: `${flat[3]} ${n.value}`, mods, subject: subj?.value, usesSubject: !subj };
  }
  const s = str(head, 0);
  if (!s) return null;
  const tail = m.slice(s.end).trim();
  const tail2 = bodiless ? m2.slice(s.end).trim() : tail;
  if (/^(when|should|must|can|which|that)$/.test(tail2) && !bodiless) return { kind: 'suite', name: s.value, mods: [] };
  if (/^(-|>>)$/.test(tail2) && !bodiless) return { kind: 'peek', name: s.value, mods: [] };
  const leaf = /^(?:taggedAs\s*\(.*\)\s*)?(in|ignore)$/.exec(tail2);
  if (leaf) return { kind: 'test', name: s.value, mods: leaf[1] === 'ignore' || bodiless ? ['skip'] : [] };
  return null;
}

/** A block whose statements declare tests. */
const declaresInside = (b: Block) => b.body.some((x) => {
  const t = trailingBlock(x);
  return t ? !!dslHead(headOf(x, t), false) : !!dslHead(stmtEx(x), true);
});

/** Rows of ScalaTest's `Table(("a", "b"), (1, 2), (3, 4))`: every tuple after the headings. */
function tableRows(e: Ex): Row[] {
  const rows: Row[] = [];
  for (const m of e.mask.matchAll(/(?<![\w.$])Table\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matching(e.mask, open);
    if (close < 0) continue;
    for (const item of argsOf(sliceEx(e, open + 1, close)).slice(1)) {
      const inner = item.mask.startsWith('(') && item.mask.endsWith(')') ? argsOf(sliceEx(item, 1, item.mask.length - 1)) : [item];
      rows.push({ first: inner[0]?.code.trim() ?? '', text: norm(item.code) });
    }
  }
  return rows;
}

/** Strips what comes before the checked expression: `val x =`, `x =`, `return`, a lambda's or case's `... =>`. */
function expression(e: Ex): Ex {
  const returned = /^return\b\s*/.exec(e.mask);
  if (returned) return expression(sliceEx(e, returned[0].length));
  const assignment = stripAssignment(e, true);
  if (assignment !== e) return assignment;
  const c = /^case\b[^]*?=>/.exec(e.mask);
  if (c) return expression(sliceEx(e, c[0].length));
  let depth = 0;
  for (let k = 0; k < e.mask.length - 1; k++) {
    const ch = e.mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === '=' && e.mask[k + 1] === '>') {
      if (/^[\w$\s,():[\]_.`]*$/.test(e.mask.slice(0, k))) return expression(sliceEx(e, k + 2));
      break;
    }
  }
  return e;
}

/** ScalaTest's `an [X] should be thrownBy { ... }`, `the [X] thrownBy { ... } should have message "..."`, `noException should be thrownBy`. */
function thrownByCheck(e: Ex, block: string): Check[] | null {
  const m = e.mask;
  // Without a block the call follows the word: `the [X] thrownBy f(x)`.
  const after = (at: number) => block || e.code.slice(at).replace(/\s+(?:should|must)\b[^]*$/, '').trim();
  const a = /^(?:an?|the)\s*\[\s*([^\]]+)\]\s*(?:should|must)\s+be\s+thrownBy\b/.exec(m);
  if (a) {
    const type = className(e.code.slice(m.indexOf('[') + 1, m.indexOf(']')));
    return [check(after(a[0].length), 'thrownBy', type, broadThrowable(type) ? 0 : 1)];
  }
  const the = /^the\s*\[\s*([^\]]+)\]\s*thrownBy\b/.exec(m);
  if (the) {
    const type = className(e.code.slice(m.indexOf('[') + 1, m.indexOf(']')));
    const body = after(the[0].length);
    const message = /\b(?:should|must)\s+have\s+message\b/.exec(m);
    const strength = message ? 2 : broadThrowable(type) ? 0 : 1;
    return [check(body, 'thrownBy', message ? `${type},${norm(e.code.slice(message.index + message[0].length))}` : type, strength)];
  }
  const none = /^noException\s+(?:should|must)\s+be\s+thrownBy\b/.exec(m);
  if (none) return [check(after(none[0].length), 'noException', '', 0)];
  // Async: `recoverToSucceededIf[X] { future }`, `recoverToExceptionIf[X] { future }`
  const rec = /^recoverTo(?:SucceededIf|ExceptionIf)\s*\[\s*([^\]]+)\]/.exec(m);
  if (rec && block) {
    const type = className(e.code.slice(m.indexOf('[') + 1, m.indexOf(']')));
    return [check(block, 'recoverTo', type, broadThrowable(type) ? 0 : 1)];
  }
  return null;
}

/** `assertResult(expected)(actual)` and `assertResult(expected) { actual }`. */
function assertResult(e: Ex, body: Ex | null): Check[] | null {
  const m = /^assertResult\s*\(/.exec(e.mask);
  if (!m) return null;
  const close = matching(e.mask, m[0].length - 1);
  if (close < 0) return null;
  const expected = argsOf(sliceEx(e, m[0].length, close))[0];
  if (!expected) return null;
  let actual: string | null = body?.code ?? null;
  const rest = e.mask.slice(close + 1).trim();
  if (!actual && rest.startsWith('(')) {
    const open = e.mask.indexOf('(', close + 1);
    const c2 = matching(e.mask, open);
    if (c2 > 0) actual = e.code.slice(open + 1, c2);
  }
  if (actual === null) return null;
  const [subj, exp] = symmetric(actual, expected.code);
  return [check(subj, 'assertResult', exp, 2, { tautology: alwaysEqual(actual, expected.code) })];
}

const LOG_ONLY = /^(?:(?:[\w$]+\.)*(?:printStackTrace|println|print|printf|trace|debug|info|warn|warning|error|log)\s*\(|\(\s*\)$|\{\s*\}$|None$|null$|false$|true$|Unit$|return\b)/;

/** A Scala catch block whose cases only log or return nothing. */
function quietCases(b: Block): boolean {
  return [...walk(b.body)].every((x) => {
    const rest = x.mask.replace(/^case\b[^]*?=>/, '').trim();
    return !rest || LOG_ONLY.test(rest);
  });
}

type Pending = Map<string, { checks: Check[]; line: number; text: string }>;

/** Suite-level hooks that prevent or conditionally prevent Scala tests from running. */
function scalaSuiteMods(body: Block): string[] {
  const mods: string[] = [];
  let conditional = false;
  for (const s of walk(body.body)) {
    const m = s.mask;
    if (/\bmunitIgnore\s*=\s*true\b/.test(m)) mods.push('skip');
    if (/\boverride\s+(?:(?:lazy\s+)?val|def)\s+(?:munitIgnore|munitTests|withFixture|runTest|run)\b/.test(m)) mods.push('skip');
    if (/\b(?:before|after)(?:Each|All|Test|Suite|Context)?\b/.test(m) && /\b(?:skip|cancel|assume)\s*\(/.test(m)) conditional = true;
  }
  if (conditional) mods.push('skipIf');
  return [...new Set(mods)];
}

function makeReader(text: string, src: Source): { reader: Reader; pending: Pending } {
  const ctx: Ctx = { style: styleOf(text, 'scala'), lang: 'scala' };
  const annCtx = annotationContext(text);
  const index = providers(src);
  const pending: Pending = new Map();
  /** FlatSpec's current subject, by suite. */
  const subjects = new Map<string, string>();

  const readEx = (x: Ex): Check[] => jvmChecks(x, ctx, readEx) ?? infixCheck(x) ?? [];

  const read = (s: Stmt): Check[] => {
    const b = trailingBlock(s);
    const full = expression(stmtEx(s));
    const body = b ? blockEx(src, b) : null;
    const head = b ? expression(headOf(s, b)) : full;
    // `the [X] thrownBy { ... } should have message "..."` goes on after its block.
    const t = thrownByCheck(full, body?.code ?? (s.blocks[0] ? blockEx(src, s.blocks[0]).code : ''));
    if (t) return t;
    const r = assertResult(head, body);
    if (r) return r;
    const bc = blockCheck(head, body, ctx);
    if (bc) return bc;
    return readEx(full);
  };

  const reader: Reader = {
    declares(s, at) {
      const path = [...at.suitePath, ...(at.test ? [at.test.name] : [])];
      const key = (name: string) => [...path, name].join(' › ');
      if (!at.test && /^(?:@|(?:[\w[\]$]+\s+)*(?:def|class|object|trait)\b)/.test(s.mask)) {
        const d = scalaDecl(s, src);
        if (d?.kind === 'class') {
          const mods = annotationMods(d.anns, annCtx);
          if (d.abstractClass || d.classForm === 'trait' || d.classForm === 'object') mods.push('skip');
          mods.push(...scalaSuiteMods(d.body));
          return [{ kind: 'suite', name: d.name, mods: [...new Set(mods)], body: d.body }];
        }
        if (d?.kind === 'def') {
          if (!d.anns.some((a) => isTestAnnotation(a, annCtx))) return [];
          const checks: Check[] = annotationRows(d.anns, d.name, index).map(rowCheck);
          const raises = annotationRaises(d.anns);
          if (raises) checks.push(raises);
          if (checks.length) pending.set(key(d.name), { checks, line: s.line, text: s.code.slice(0, Math.max(0, d.body.open - s.start)) });
          return [{ kind: 'test', name: d.name, mods: annotationMods(d.anns, annCtx), body: d.body }];
        }
      }
      const behavior = /^behavior\s*(?:\.\s*)?of\s*\(?\s*"/.exec(s.mask);
      if (behavior) {
        const v = str(stmtEx(s), behavior[0].length - 1);
        if (v) subjects.set(path.join(' › '), v.value);
        return [];
      }
      const b = trailingBlock(s);
      const d = b ? dslHead(headOf(s, b), false) : dslHead(stmtEx(s), true);
      if (!d) return [];
      let name = d.name;
      if (d.subject !== undefined) {
        subjects.set(path.join(' › '), d.subject);
        name = `${d.subject} ${name}`;
      } else if (d.usesSubject) {
        const subj = subjects.get(path.join(' › '));
        name = subj ? `${subj} ${name}` : name;
      }
      const body: Block = b ?? { open: s.end, close: s.end, line: s.line, head: '', headCode: '', body: [] };
      let kind = d.kind;
      if (kind === 'peek') kind = b && declaresInside(b) ? 'suite' : 'test';
      if (kind === 'suite' && at.test) return [];
      return [{ kind, name, mods: d.mods, body }];
    },

    checks(s) {
      const b = trailingBlock(s);
      return [...ifFailChecks(s), ...tableRows(b ? headOf(s, b) : stmtEx(s)).map(rowCheck), ...read(s)];
    },

    skip(s) {
      const m = s.mask.trim();
      if (/^(?:pending|skipped)(?:\s*\([^)]*\))?$/.test(m) || /^cancel\s*\(/.test(m) || /^args\s*\([^)]*\bskipAll\s*=\s*true\b[^)]*\)/.test(m)) return 'skip';
      if (/^skipAllIf\s*\(/.test(m)) return 'skipIf';
      if (/^assume\s*\(/.test(m)) return 'skipIf';
      if (/^pendingUntilFixed\b/.test(m)) return 'fails';
      const c = ifCondition(stmtEx(s));
      if (c && /^\{?\s*(?:pending\b|cancel\s*\(|assume\s*\()/.test(m.slice(c.end).trim())) return 'skipIf';
      return jvmSkip(m);
    },

    swallows(s, b, i) {
      if (/^catch\b/.test(b.head)) {
        const t = s.blocks[0];
        if (!t || !/^try\b/.test(t.head) || tryEndsWithFail(t)) return false;
        return quietCases(b);
      }
      // Try { ... } whose failure nobody reads
      if (i === 0 && /^(?:scala\.util\.)?Try$/.test(b.head)) {
        const after = s.mask.slice(b.close - s.start + 1).trim();
        return after === '' || /^\.(getOrElse|toOption|recover|recoverWith|toEither)\b/.test(after);
      }
      return false;
    },

    returns: returnsEarly,

    isHelper(s) {
      return (
        /^(?:(?:private|override|final)\s+)*def\b/.test(s.mask) ||
        /^(?:lazy\s+)?(?:val|var)\s+[\w$]+(?:\s*:[^=]*)?=\s*(?:\{\s*(?:\([^)]*\)|[\w$]+)\s*=>|\([^)]*\)\s*=>|[\w$]+\s*=>)/.test(s.mask) ||
        /\bnew\s+[\w$.]+(?:\[[^\]]*\])?(?:\s*\([^()]*\))?\s*\{/.test(s.mask) ||
        /^(?:(?:case|abstract|final|sealed|private)\s+)*(?:class|object|trait)\b/.test(s.mask)
      );
    },
  };
  return { reader, pending };
}

export function analyzeScalaTestFile(_file: string, text: string): TestFileModel {
  const src = readSource(importStars(text), SCALA_SYNTAX);
  const { reader, pending } = makeReader(text, src);
  const model = buildModel(src, reader);
  addPending(model, pending);
  return model;
}

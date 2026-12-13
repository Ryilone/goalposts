import { createHash } from 'node:crypto';
import type { Assertion, Strength, TestCase, TestFileModel } from '../testModel.js';
import { norm, type Block, type Source, type Stmt } from './source.js';

/**
 * Turns a brace-language source into the test model the test rules read, given a reader that
 * knows the language's test declarations and assertions.
 */

/** Key of the suite that stands for the whole file (a build tag, a file-wide skip). Same text as the Python reader's. */
export const FILE_SUITE = '(this file)';

export interface Check {
  subject: string;
  matcher: string;
  negated: boolean;
  args: string;
  strength: Strength;
  tautology: boolean;
}

export interface Found {
  kind: 'test' | 'suite';
  name: string;
  /** skip, skipIf, fails, only, todo */
  mods: string[];
  /** The block holding the test's body or the suite's members. */
  body: Block;
}

export interface Where {
  /** Suites around the statement. */
  suitePath: string[];
  /** The test the statement is in, if any: subtests are declared inside tests. */
  test: TestCase | null;
  src: Source;
}

export interface Reader {
  /** Tests or suites a statement declares; empty when it declares none. */
  declares(s: Stmt, at: Where): Found[];
  /** The checks one statement makes in a test body. Its blocks are visited separately. */
  checks(s: Stmt, at: Where): Check[];
  /**
   * A statement that skips the test or marks it as expected to fail when it runs (`t.Skip()`,
   * `throw XCTSkip()`). `skipIf` is a skip that depends on a condition, even at the top of the
   * test, such as JUnit's `assumeTrue(cond)`, `try XCTSkipIf(cond)` or `Assume.That(...)`.
   */
  skip?(s: Stmt): 'skip' | 'skipIf' | 'fails' | null;
  /** True when block `index` of `s` catches errors and neither fails nor rethrows. */
  swallows?(s: Stmt, b: Block, index: number): boolean;
  /** True for a statement that returns from the test early (`return`, `if x { return }`). */
  returns?(s: Stmt): boolean;
  /** Blocks of `s` that a helper defines, so failures caught there are the helper's, not the test's. */
  isHelper?(s: Stmt): boolean;
  /** A setup/before hook whose skip applies to the enclosing suite. */
  isSetup?(s: Stmt): boolean;
  /** Modifiers on the whole file, such as a Go build tag that keeps it out of `go test`. */
  fileMods?(src: Source): string[];
}

const hash = (text: string) => createHash('sha1').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);

class BuildBudgetExceeded extends Error {}

class BuildBudget {
  private used = 0;
  readonly limit: number;
  constructor(inputLength: number) {
    this.limit = Math.max(50_000, Math.min(1_500_000, inputLength * 12));
  }
  step(n = 1): void {
    this.used += n;
    if (this.used > this.limit) throw new BuildBudgetExceeded('brace-language model work budget exceeded');
  }
}

/** A condition that is known not to execute in the default test run. */
function staticallyFalseHead(head: string): boolean {
  const t = norm(head);
  const m = /^(?:else)?if\(([^()]*)\)/.exec(t) ?? /^(?:else)?if([^\s{]+)/.exec(t);
  if (!m) return false;
  return /^(?:false|0|nil|null|None|!true|nottrue)$/.test(m[1]!);
}

/** A closure block is live only when its containing statement invokes it immediately. */
function uncalledClosure(s: Stmt, b: Block): boolean {
  const h = b.head.trim();
  if (/^(?:if|else|for|while|switch|catch|try|finally|do|when|unless|case|on)\b/.test(h)) return false;
  // `Enum.each(xs, fn x -> ... end)` and `foo(function () { ... })` execute the closure as part
  // of the eager call. It is not an uncalled helper merely because the parser gives it a block.
  if (/(?:^|[,([])\s*(?:fn|function|lambda|proc)\b/.test(h)) return false;
  // Language runners invoke conventional entry points. Dart `void main()` and Quick's
  // `override class func spec()` may contain test declarations, so they remain reachable even
  // though they have function syntax.
  if (/(?:^|\s)(?:main|spec)\s*\(/.test(h)) return false;
  // A returned/called closure is an expression, not a declaration. In particular Dart's
  // `return fakeAsync((async) { ... })` must be traversed so its assertions remain visible.
  if (/^(?:return|throw|await|yield|new)\b/.test(h)) return false;
  const closure = /(?:=>\s*$|\b(?:function|fn|lambda|proc)\b|^(?:[\w<>?\[\],.*&:]+\s+)+\w+\s*\([^)]*\)\s*$|^\([^)]*\)\s*(?:async\s*)?(?:\{|$)|\b(?:var|let|const|final|auto)\s+\w+\s*=\s*(?:\[[^\]]*\]\s*)?(?:\([^)]*\)|\w+)\s*$)/.test(h);
  if (!closure) return false;
  const after = s.mask.slice(Math.max(0, b.close - s.start + 1)).trim();
  return !/^(?:\(|\.|\?|\[)/.test(after);
}

const SETUP_NAME = /\b(?:setUp|setup|setUpBeforeClass|setUpAfterClass|before|beforeEach|beforeAll|around|after|afterEach|afterAll|invokeTest)\b/;

export function buildModel(src: Source, reader: Reader): TestFileModel {
  const tests: TestCase[] = [];
  const suites: TestCase[] = [];
  const byKey = new Map<string, TestCase>();
  const fileMods = reader.fileMods?.(src) ?? [];
  const budget = new BuildBudget(src.src.length);
  if (fileMods.length) suites.push(newCase(FILE_SUITE, [], 'suite', 1, src.lineAt(src.src.length), fileMods, ''));

  const add = (tc: TestCase) => {
    // The last definition of a name wins, as most runners keep one entry per name.
    const prev = byKey.get(tc.key);
    const list = tc.kind === 'suite' ? suites : tests;
    if (prev && prev.kind === tc.kind) list.splice(list.indexOf(prev), 1);
    byKey.set(tc.key, tc);
    list.push(tc);
  };

  const bodyText = (b: Block) => src.code.slice(b.open + 1, b.close);

  const setupSkip = (s: Stmt): 'skip' | 'skipIf' | 'fails' | null => {
    const visit = (stmts: Stmt[], nested: boolean): 'skip' | 'skipIf' | 'fails' | null => {
      for (const child of stmts) {
        budget.step();
        const found = reader.skip?.(child);
        if (found) return nested || /^\s*(?:if|unless|when)\b/.test(child.mask) ? (found === 'fails' ? 'fails' : 'skipIf') : found;
        for (const b of child.blocks) {
          const hit = visit(b.body, true);
          if (hit) return hit;
        }
      }
      return null;
    };
    return visit(s.blocks.flatMap((b) => b.body), false);
  };

  const collect = (stmts: Stmt[], tc: TestCase, top: boolean, inHelper: boolean) => {
    const where: Where = { suitePath: tc.suitePath, test: tc, src };
    for (const s of stmts) {
      budget.step();
      const subs = reader.declares(s, where);
      if (subs.length) {
        for (const f of subs) {
          const path = [...tc.suitePath, tc.name];
          if (f.kind === 'suite') {
            const suite = newCase(f.name, path, 'suite', s.line, s.endLine, [...tc.modifiers, ...f.mods], hash(bodyText(f.body)));
            add(suite);
            visit(f.body.body, [...path, f.name], suite.modifiers);
          } else {
            const sub = newCase(f.name, path, 'test', s.line, s.endLine, [...new Set([...tc.modifiers.filter((m) => m !== 'only'), ...f.mods])], hash(bodyText(f.body)));
            collect(f.body.body, sub, true, false);
            add(sub);
          }
        }
        continue;
      }
      for (const c of reader.checks(s, where)) tc.assertions.push(toAssertion(s, c));
      const skip = reader.skip?.(s);
      if (skip === 'skip') tc.modifiers.push(top && !inHelper ? 'skip' : 'skipIf');
      else if (skip === 'skipIf') tc.modifiers.push('skipIf');
      else if (skip === 'fails') tc.modifiers.push('fails');
      const helper = inHelper || !!reader.isHelper?.(s);
      s.blocks.forEach((b, i) => {
        budget.step();
        if (staticallyFalseHead(b.head) || uncalledClosure(s, b)) return;
        if (!helper && reader.swallows?.(s, b, i)) tc.swallowingTry.push(s.line);
        collect(b.body, tc, false, helper);
      });
    }
    if (top && reader.returns) {
      const lastAssert = tc.assertions.reduce((m, a) => Math.max(m, a.line), 0);
      for (const s of stmts) if (s.line < lastAssert && reader.returns(s)) tc.earlyReturns.push(s.line);
    }
  };

  const visit = (stmts: Stmt[], suitePath: string[], inherited: string[], topLevel = false) => {
    const where: Where = { suitePath, test: null, src };
    for (const s of stmts) {
      budget.step();
      // A bare top-level return ends a PHP/Ruby file before later test declarations are loaded.
      // Nested function and method bodies are visited with topLevel=false.
      if (topLevel && suitePath.length === 0 && /^\s*return\b/.test(s.mask)) break;
      const found = reader.declares(s, where);
      if (!found.length) {
        const setup = reader.isSetup?.(s) ?? SETUP_NAME.test(s.mask);
        if (setup) {
          const skip = setupSkip(s);
          if (skip) {
            const mod = skip === 'fails' ? 'fails' : skip === 'skip' ? 'skip' : 'skipIf';
            const owner = suitePath.length ? byKey.get(suitePath.join(' › ')) : byKey.get(FILE_SUITE);
            if (owner) owner.modifiers.push(mod);
            else if (!suitePath.length) {
              const file = suites.find((x) => x.key === FILE_SUITE);
              if (file) file.modifiers.push(mod);
              else suites.push(newCase(FILE_SUITE, [], 'suite', s.line, src.lineAt(src.src.length), [mod], ''));
            }
          }
        }
        // Namespaces, impl blocks, modules that aren't suites: their members still count.
        for (const b of s.blocks) {
          if (staticallyFalseHead(b.head) || uncalledClosure(s, b)) continue;
          visit(b.body, suitePath, inherited, false);
        }
        continue;
      }
      for (const f of found) {
        const mods = [...new Set([...inherited, ...f.mods])];
        if (f.kind === 'suite') {
          add(newCase(f.name, suitePath, 'suite', s.line, s.endLine, mods, hash(bodyText(f.body))));
          visit(f.body.body, [...suitePath, f.name], mods, false);
        } else {
          const tc = newCase(f.name, suitePath, 'test', s.line, s.endLine, mods, hash(bodyText(f.body)));
          collect(f.body.body, tc, true, false);
          add(tc);
        }
      }
    }
  };
  try {
    visit(src.body, [], fileMods, true);
  } catch (e) {
    if (e instanceof BuildBudgetExceeded) return { ok: false, tests: [], suites: [], mocks: [] };
    throw e;
  }
  for (const t of tests) t.modifiers = [...new Set(t.modifiers)];
  for (const s of suites) s.modifiers = [...new Set(s.modifiers)];
  return { ok: src.ok, tests, suites, mocks: [] };
}

function newCase(name: string, suitePath: string[], kind: 'test' | 'suite', line: number, endLine: number, modifiers: string[], bodyHash: string): TestCase {
  return { key: [...suitePath, name].join(' › '), name, suitePath, kind, line, endLine, modifiers: [...modifiers], assertions: [], bodyHash, swallowingTry: [], earlyReturns: [] };
}

function toAssertion(s: Stmt, c: Check): Assertion {
  return { line: s.line, subject: c.subject, matcher: c.matcher, negated: c.negated, args: c.args, strength: c.strength, tautology: c.tautology, text: s.code.replace(/\s+/g, ' ').slice(0, 200) };
}

// ------------------------------------------------------------------ shared judgments

/** Literals that read the same in most brace languages. */
const LITERAL = /^(?:true|false|nil|null|None|undefined|-?\d[\d_]*(?:\.\d*)?(?:[eE][+-]?\d+)?[fFdDlLuUmM]*|0[xXbBoO][\da-fA-F_]+[lLuU]*|"[^"]*"|'[^']*'|`[^`]*`|@"[^"]*")$/;

export const isLiteral = (text: string) => LITERAL.test(norm(text));

/** Literal text that is true in a boolean check. */
export const isTrueLiteral = (text: string) => /^(true|!false|!!true)$/.test(norm(text));

/** An equality between two literals, or between an expression and itself, can't fail. */
export function alwaysEqual(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return false;
  return x === y && (isLiteral(x) || !/\(/.test(x));
}

export function check(subject: string, matcher: string, args: string, strength: Strength, extra: Partial<Check> = {}): Check {
  return { subject: norm(subject), matcher, negated: false, args: norm(args), strength, tautology: false, ...extra };
}

/** Text after a comparison operator, flipped so the non-literal side is the subject. */
export function comparison(left: string, op: string, right: string): Check {
  const FLIP: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };
  let subject = left;
  let args = right;
  let o = op;
  if (isLiteral(left) && !isLiteral(right)) {
    subject = right;
    args = left;
    o = FLIP[op] ?? op;
  } else if (/^[!=]==?$/.test(op) && !isLiteral(left) && !isLiteral(right)) {
    [subject, args] = symmetric(left, right);
  }
  const exact = o === '==' || o === '===';
  const nilCheck = /^(nil|null|None)$/.test(norm(args));
  // `x != nil` says almost nothing; `x == nil` pins it; other `!=` and ordering constrain.
  const strength: Strength = exact ? (/^(true|false)$/.test(norm(args)) ? 1 : 2) : o === '!=' || o === '!==' ? (nilCheck ? 0 : 1) : 1;
  const tautology = (exact || o === '<=' || o === '>=') ? alwaysEqual(subject, args) : isLiteral(subject) && isLiteral(args) && (o === '!=' ? norm(subject) !== norm(args) : false);
  return { subject: norm(subject), matcher: o, negated: o === '!=' || o === '!==', args: norm(args), strength, tautology };
}

/**
 * The two sides of an equality in a fixed order, so `a == b` and `b == a`, or `Equal(t, a, b)`
 * and `Equal(t, b, a)`, read as the same check. A side that is a literal is the expected value.
 */
export function symmetric(a: string, b: string): [subject: string, expected: string] {
  if (isLiteral(a) && !isLiteral(b)) return [b, a];
  if (isLiteral(b) && !isLiteral(a)) return [a, b];
  return norm(a) <= norm(b) ? [a, b] : [b, a];
}

const OPS = ['===', '!==', '==', '!=', '<=', '>=', '<', '>'];

/** Splits a condition at its one top-level comparison operator, or returns null. */
export function splitComparison(mask: string, code: string): { left: string; op: string; right: string } | null {
  let depth = 0;
  const hits: Array<[number, string]> = [];
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const op = OPS.find((o) => mask.startsWith(o, k));
      if (!op) continue;
      // Not `<<`, `>>`, `->`, `=>`, `<-`, generics like `List<String>` are rare in conditions.
      if ((op === '<' || op === '>') && (mask[k + 1] === op || mask[k - 1] === op || mask[k - 1] === '-' || mask[k - 1] === '=' || mask[k + 1] === '-')) continue;
      hits.push([k, op]);
      k += op.length - 1;
    }
  }
  if (hits.length !== 1) return null;
  const [at, op] = hits[0]!;
  return { left: code.slice(0, at).trim(), op, right: code.slice(at + op.length).trim() };
}

/** Splits a condition at top-level `&&` or `||`. */
export function splitLogical(mask: string, op: '&&' | '||'): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < mask.length; k++) {
    const ch = mask[k]!;
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && mask.startsWith(op, k)) {
      out.push([from, k]);
      from = k + 2;
      k++;
    }
  }
  out.push([from, mask.length]);
  return out;
}

/** Strips brackets around a whole expression. */
export function unwrap(code: string, mask: string): { code: string; mask: string } {
  let c = code.trim();
  let m = mask.trim();
  // Compute every parenthesis match once. Repeatedly scanning and slicing one layer at a time was
  // quadratic for `((((...x...))))`, which is a cheap way to hold a hook open.
  const match = new Int32Array(m.length);
  match.fill(-1);
  const stack: number[] = [];
  for (let k = 0; k < m.length; k++) {
    if (m[k] === '(') stack.push(k);
    else if (m[k] === ')' && stack.length) match[stack.pop()!] = k;
  }
  let left = 0;
  let right = m.length;
  while (left < right && m[left] === '(' && match[left] === right - 1) {
    left++;
    right--;
    while (left < right && /\s/.test(m[left]!)) left++;
    while (right > left && /\s/.test(m[right - 1]!)) right--;
  }
  return { code: c.slice(left, right).trim(), mask: m.slice(left, right).trim() };
}

/** Reads a call in a condition that compares values, such as `reflect.DeepEqual(a, b)`. */
export type Predicate = (code: string, mask: string) => Check | null;

/**
 * A boolean condition that must hold, as in `assert!(cond)`, `XCTAssertTrue(cond)` or
 * `#expect(cond)`, read into one check per `&&`-ed part. `||` makes the whole condition one weak
 * check: it passes when either side does. With `negated` the condition must NOT hold, as in Go's
 * `if got != want { t.Error(...) }`, so `!(a || b)` gives a check per part instead.
 */
export function conditionChecks(code: string, mask: string, negated = false, predicate?: Predicate): Check[] {
  const u = unwrap(code, mask);
  if (!u.mask) return [];
  const ors = splitLogical(u.mask, '||');
  const ands = splitLogical(u.mask, '&&');
  const part = ([a, b]: [number, number]) => conditionChecks(u.code.slice(a, b), u.mask.slice(a, b), negated, predicate);
  const weak = (parts: Array<[number, number]>): Check[] => [
    { subject: norm(u.code), matcher: 'or', negated, args: '', strength: 0, tautology: !negated && parts.some(([a, b]) => isTrueLiteral(u.code.slice(a, b))) },
  ];
  if (ors.length > 1) return negated ? ors.flatMap(part) : weak(ors);
  if (ands.length > 1) return negated ? weak(ands) : ands.flatMap(part);
  if (u.mask.startsWith('!') && !u.mask.startsWith('!=')) return conditionChecks(u.code.slice(1), u.mask.slice(1), !negated, predicate);
  const cmp = splitComparison(u.mask, u.code);
  if (cmp) {
    const NEG: Record<string, string> = { '==': '!=', '!=': '==', '===': '!==', '!==': '===', '<': '>=', '>=': '<', '>': '<=', '<=': '>' };
    return [comparison(cmp.left, negated ? NEG[cmp.op]! : cmp.op, cmp.right)];
  }
  const p = predicate?.(u.code, u.mask);
  if (p) return [negated ? { ...p, negated: !p.negated, strength: Math.min(p.strength, 1) as Strength, tautology: false } : p];
  const truth = negated ? /^false$/.test(norm(u.code)) : isTrueLiteral(u.code);
  return [{ subject: norm(u.code), matcher: 'truthy', negated, args: '', strength: 0, tautology: truth }];
}

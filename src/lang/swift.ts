import type { Assertion, Strength, TestFileModel } from '../testModel.js';
import { alwaysEqual, buildModel, check, comparison, isTrueLiteral, symmetric, type Check, type Found, type Reader } from './build.js';
import { blankDirectives } from './directives.js';
import { chain, lastName, matching, norm, raw, readSource, splitTop, walk, type Block, type Ex, type Lit, type Source, type Stmt, type Syntax } from './source.js';
import { pairSides, truth, xctestCheck } from './xctest.js';

/**
 * Swift tests: XCTest's `func test...()` methods, Swift Testing's `@Test` functions and `@Suite`
 * types, and Quick specs. Assertions are XCTAssert*, `#expect` and `#require`, and Nimble's
 * `expect(...)`. Each argument in `@Test(arguments: [...])` counts as one check.
 */

// ------------------------------------------------------------------ syntax

/** The rest of a `\(...)` interpolation from `k` (just past the `(`); returns the index after its `)`. */
function skipInterpolation(src: string, k: number): number {
  let depth = 1;
  while (k < src.length) {
    const lit = src[k] === '"' || src[k] === '#' ? swiftLiteral(src, k) : null;
    if (lit) {
      k = Math.max(lit.end, k + 1);
      continue;
    }
    const ch = src[k]!;
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return k + 1;
    }
    k++;
  }
  return src.length;
}

/** A string whose first quote is at `q`, raw with `hashes` #s around it: "...", """...""", #"..."#. */
function swiftString(src: string, q: number, hashes: number): Lit {
  const multiline = src.startsWith('"""', q);
  const open = multiline ? 3 : 1;
  const pad = '#'.repeat(hashes);
  const closer = `${multiline ? '"""' : '"'}${pad}`;
  const escape = `\\${pad}`;
  let k = q + open;
  while (k < src.length) {
    if (src.startsWith(closer, k)) return { end: k + closer.length, from: q + open, to: k };
    if (src.startsWith(escape, k)) {
      const after = k + escape.length;
      if (src[after] === '(') k = skipInterpolation(src, after + 1);
      else k = after + 1;
      continue;
    }
    if (!multiline && src[k] === '\n') return { end: k, from: q + open, to: k };
    k++;
  }
  return { end: src.length, from: q + open, to: src.length };
}

/** Swift literals: strings with `\(...)` interpolation, multiline and raw strings, `#/regex/#`, and `` `names` ``. */
function swiftLiteral(src: string, i: number): Lit | null {
  const c = src[i];
  if (c === '"') return swiftString(src, i, 0);
  if (c === '#') {
    let k = i;
    while (src[k] === '#') k++;
    const hashes = k - i;
    if (src[k] === '"') return swiftString(src, k, hashes);
    // `#/.../#` regex literals. A bare `/.../` regex is left alone: `/` is far more often division.
    if (src[k] === '/') return raw(src, k + 1, `/${'#'.repeat(hashes)}`);
    // Returning a zero-width literal lets the source scanner jump over a run of hashes. A
    // malformed raw-string opener is still code, but revisiting every hash would make a long
    // run quadratic. Leave the final hash for the normal scanner when the run reaches EOF so
    // readSource does not mistake it for an unclosed literal.
    if (k === src.length && i === src.length - 1) return null;
    const end = k < src.length ? k : src.length - 1;
    return { end, from: end, to: end };
  }
  if (c === '`') {
    // An escaped or raw identifier: `default`, `adds two numbers`.
    const end = src.indexOf('`', i + 1);
    const nl = src.indexOf('\n', i + 1);
    if (end > 0 && (nl < 0 || end < nl)) return { end: end + 1, from: i + 1, to: end };
  }
  return null;
}

export const SWIFT_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  nestedComments: true,
  newlineEnds: true,
  literal: swiftLiteral,
};

/** Reads Swift source, reading only the first branch of an `#if` and leaving out `#if false`. */
export function readSwift(text: string): Source {
  const first = readSource(text, SWIFT_SYNTAX);
  return readSource(blankDirectives(text, first.mask, false, /^(if|elseif|else|endif)$/), SWIFT_SYNTAX);
}

// ------------------------------------------------------------------ helpers

const part = (e: Ex, from: number, to = e.mask.length): Ex => ({ code: e.code.slice(from, to), mask: e.mask.slice(from, to) });

function trimmed(e: Ex): Ex {
  const lead = e.mask.length - e.mask.trimStart().length;
  const len = e.mask.trim().length;
  return { code: e.code.slice(lead, lead + len), mask: e.mask.slice(lead, lead + len) };
}

const label = (e: Ex) => /^([A-Za-z_]\w*)\s*:(?!:)/.exec(e.mask)?.[1] ?? null;
const unlabeled = (e: Ex) => {
  const m = /^[A-Za-z_]\w*\s*:(?!:)\s*/.exec(e.mask);
  return m ? trimmed(part(e, m[0].length)) : e;
};

/** The text of a string literal, or null. */
function stringValue(code: string): string | null {
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(code.trim());
  return m ? m[1]! : null;
}

/** Strips `try`, `await`, `let x =`, `_ =` and `return` off the front of a statement. */
function peel(e: Ex): Ex {
  let cur = trimmed(e);
  for (let guard = 0; guard < 20; guard++) {
    const w = /^(?:try[?!]?|await|return)\s+/.exec(cur.mask) ?? /^(?:(?:let|var)\s+(?:\([^()]*\)|[\p{L}_][\p{L}\p{N}_]*)(?:\s*:\s*[^=]+?)?|_|[\p{L}_][\p{L}\p{N}_.]*)\s*=(?!=)\s*/u.exec(cur.mask);
    if (!w) break;
    cur = trimmed(part(cur, w[0].length));
  }
  return cur;
}

const FAIL = /^(?:XCTFail|Issue\.record|fail|fatalError|preconditionFailure|assertionFailure)\s*\(|^throw\b/;
const failsIn = (b: Block) => b.body.some((s) => FAIL.test(peel(s).mask));

/** Value-checking calls in a condition: `a.contains(b)`, `a.elementsEqual(b)`. */
function swiftPredicate(code: string, mask: string): Check | null {
  const c = chain({ code, mask });
  if (c.end < mask.trim().length || !c.links.length) return null;
  const last = c.links[c.links.length - 1]!;
  const name = lastName(last.name);
  const receiver = c.links.length === 1 ? last.name.split('.').slice(0, -1).join('.') : code.slice(0, last.at).replace(/\.\s*$/, '');
  const arg = last.args[0] ? unlabeled(last.args[0]).code : '';
  if (!receiver || !arg) return null;
  if (/^(elementsEqual|isEqual)$/.test(name)) {
    const [s, e] = symmetric(receiver, arg);
    return check(s, name, e, 2, { tautology: alwaysEqual(receiver, arg) });
  }
  if (/^(contains|hasPrefix|hasSuffix|starts|isSubset|isSuperset|allSatisfy|range)$/.test(name)) return check(receiver, name, arg, 1);
  return null;
}

/** Swift conditions separate clauses with commas; `let x = y` clauses unwrap an optional. */
function swiftCondition(e: Ex, negated: boolean): Check[] {
  const clauses = splitTop(e.mask).map(([a, b]) => trimmed(part(e, a, b)));
  const one = (c: Ex): Check[] => {
    if (/^(let|var|case)\b/.test(c.mask)) {
      // `if let x` with no value unwraps the variable of the same name.
      const eq = c.mask.indexOf('=');
      const value = eq >= 0 ? trimmed(part(c, eq + 1)).code : c.code.replace(/^(let|var)\s+/, '');
      // `if let x = y { fail }` wants y to be nil; `guard let x = y else { fail }` wants a value.
      return [negated ? check(value, 'nil', '', 2) : check(value, 'unwrap', '', 0)];
    }
    if (/^#?available\b|^#unavailable\b/.test(c.mask)) return [];
    return truth(c, negated, swiftPredicate);
  };
  if (negated && clauses.length > 1) return [{ subject: norm(e.code), matcher: 'or', negated: true, args: '', strength: 0, tautology: false }];
  return clauses.flatMap(one);
}

// ------------------------------------------------------------------ Nimble

const NIMBLE: Record<string, Strength> = {
  equal: 2, beNil: 2, beEmpty: 2, haveCount: 2, beIdenticalTo: 2, be: 2, beVoid: 2, equalDiff: 2,
  beTrue: 1, beFalse: 1, contain: 1, containElementSatisfying: 1, beGreaterThan: 1, beGreaterThanOrEqualTo: 1, beLessThan: 1, beLessThanOrEqualTo: 1,
  beCloseTo: 1, beAKindOf: 1, beAnInstanceOf: 1, throwError: 1, throwAssertion: 1, raiseException: 1, match: 1, beginWith: 1, endWith: 1, beginWithPrefix: 1, endWithSuffix: 1,
  satisfyAllOf: 1, allPass: 1, succeed: 1, beSuccess: 1, beFailure: 1, beWithin: 1, postNotifications: 1, haveValue: 1, beOneOf: 1, map: 1, elementsEqual: 2,
  beTruthy: 0, beFalsy: 0, satisfyAnyOf: 0,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(NIMBLE, null);

const OPERATOR = /^(===|!==|==|!=|>=|<=|>|<|≈)/;

function nimbleChecks(e: Ex): Check[] | null {
  const head = /^(?:Nimble\.)?(expect|expects|require|requirea|unwrap|pollUnwrap)\b\s*/.exec(e.mask);
  if (!head) return null;
  let k = head[0].length;
  let subject: string;
  if (e.mask[k] === '(') {
    const close = matching(e.mask, k);
    if (close < 0) return null;
    subject = e.code.slice(k + 1, close).trim();
    k = close + 1;
    // `expect { ... }` passes a closure.
    if (/^\s*\{/.test(e.mask.slice(k))) {
      const open = e.mask.indexOf('{', k);
      const c = matching(e.mask, open);
      if (c < 0) return null;
      subject = e.code.slice(open + 1, c).trim();
      k = c + 1;
    }
  } else if (e.mask[k] === '{') {
    const close = matching(e.mask, k);
    if (close < 0) return null;
    subject = e.code.slice(k + 1, close).trim();
    k = close + 1;
  } else return null;
  const rest = trimmed(part(e, k));
  const op = OPERATOR.exec(rest.mask);
  if (op) {
    const c = comparison(subject, op[1] === '≈' ? '==' : op[1]!, rest.code.slice(op[0].length).trim());
    if (op[1] === '≈') c.strength = 1;
    return [c];
  }
  if (!rest.mask.startsWith('.')) return null;
  const links = chain(part(rest, 1)).links;
  const verb = links[0];
  if (!verb || !/^(to|toNot|notTo|toEventually|toEventuallyNot|toNever|toAlways|toNotEventually)$/.test(lastName(verb.name))) return [];
  let negated = /Not|Never/.test(verb.name);
  let m = verb.args[0];
  if (!m) return [];
  let inner = chain(m).links;
  while (inner[0] && inner[0].name === 'not' && inner[0].args[0]) {
    negated = !negated;
    m = inner[0].args[0];
    inner = chain(m).links;
  }
  const first = inner[0];
  if (!first) return [];
  const matcher = first.name;
  let strength: Strength = NIMBLE[matcher] ?? 1;
  if (matcher === 'throwError' && first.args.length && !first.args.some((a) => label(a) === 'errorType')) strength = 2;
  if (inner.some((l) => l.name === 'within')) strength = Math.min(strength, 1) as Strength;
  if (negated) strength = /^(beNil|beEmpty|throwError|raiseException|beVoid)$/.test(matcher) ? 0 : (Math.min(strength, 1) as Strength);
  let args = first.argText.code;
  let subj = subject;
  let tautology = false;
  if (!negated && /^(equal|beIdenticalTo|be)$/.test(matcher) && args) {
    tautology = alwaysEqual(subj, args);
    [subj, args] = pairSides(subj, args);
  }
  if (!negated && matcher === 'beTrue' && isTrueLiteral(subj)) tautology = true;
  return [check(subj, matcher, args, strength, { negated, tautology })];
}

// ------------------------------------------------------------------ Swift Testing

function expectMacro(e: Ex, s: Stmt | null, src: Source | null): Check[] | null {
  const c = chain(e);
  const head = c.links[0];
  if (!head || !/^#(expect|require)$/.test(head.name)) return null;
  const thrown = head.args.find((a) => label(a) === 'throws');
  if (thrown) {
    const value = unlabeled(thrown).code;
    const performing = head.args.find((a) => label(a) === 'performing');
    const block = s?.blocks.find((b) => b.open - s.start > head.at);
    const subject = performing ? unlabeled(performing).code : block && src ? src.code.slice(block.open + 1, block.close) : '';
    const strength: Strength = /^Never\.self$/.test(norm(value)) ? 0 : /\.self$/.test(norm(value)) ? 1 : 2;
    return [check(subject, `${head.name}(throws:)`, value, strength, { negated: strength === 0 })];
  }
  if (head.args.some((a) => label(a) === 'processExitsWith' || label(a) === 'exitsWith')) return [check(norm(e.code), `${head.name}(exits)`, '', 1)];
  const cond = head.args.find((a) => label(a) === null);
  if (!cond) return head.args.length ? [] : [check('', `${head.name}(throws:)`, '', 1)];
  return truth(cond, false, swiftPredicate);
}

interface Trait {
  mods: string[];
}

const SAFE_TRAITS = new Set(['tags', 'bug', 'serialized', 'timeLimit', 'parallelization', 'arguments', 'attachment', 'customization', 'name']);

/** Modifiers from Swift Testing traits: `.disabled("why")`, `.enabled(if: x)`, `.disabled(if: x)`. */
function traits(args: Ex[]): Trait {
  const mods: string[] = [];
  for (const a of args) {
    if (label(a) !== null) continue;
    const text = a.mask.trim();
    // A suite/test name is a positional string, not a trait. Unknown expressions are kept as
    // conditional traits: project-defined ConditionTrait values can disable a test too.
    if (/^(?:[\w.]+\s*)?"(?:[^"\\]|\\.)*"$/.test(text) || /^(?:[\w.]+\s*)?'(?:[^'\\]|\\.)*'$/.test(text)) continue;
    const m = /^\.?(?:[\w.]+\.)?(disabled|enabled)\b/.exec(text);
    if (!m) {
      const member = /^\.?([\w.]+)(?:\s*\(|\s*\{|\s*$)/.exec(text)?.[1] ?? '';
      if (!member || !SAFE_TRAITS.has(lastName(member))) mods.push('skipIf');
      continue;
    }
    const link = chain(trimmed({ code: a.code.replace(/^\s*\./, ' '), mask: a.mask.replace(/^\s*\./, ' ') })).links[0];
    const cond = link?.args.find((x) => label(x) === 'if');
    // Closure conditions are executable code, even when the closure happens to return a literal.
    if (/\{/.test(text.slice(m[0].length)) || !cond) {
      if (!cond && m[1] === 'disabled' && !/\{/.test(text.slice(m[0].length))) mods.push('skip');
      else if (/\{/.test(text.slice(m[0].length))) mods.push('skipIf');
      continue;
    }
    const v = norm(unlabeled(cond).code);
    if (v === 'true' || v === 'false') {
      if ((m[1] === 'disabled' && v === 'true') || (m[1] === 'enabled' && v === 'false')) mods.push('skip');
    } else mods.push('skipIf');
  }
  return { mods };
}

/** One row per item of each array literal after `arguments:`. */
function argumentRows(args: Ex[]): Array<{ text: string; at: number }> {
  const at = args.findIndex((a) => label(a) === 'arguments');
  if (at < 0) return [];
  const rows: Array<{ text: string; at: number }> = [];
  const items = (e: Ex): Ex[] => {
    if (!e.mask.startsWith('[') || matching(e.mask, 0) !== e.mask.length - 1) return [];
    return splitTop(e.mask.slice(1, -1)).map(([a, b]) => trimmed(part(e, a + 1, b + 1)));
  };
  for (const raw of args.slice(at)) {
    if (raw !== args[at] && label(raw) !== null) break;
    const e = unlabeled(raw);
    const z = /^zip\s*\(/.exec(e.mask);
    if (z) {
      const close = matching(e.mask, z[0].length - 1);
      const inner = part(e, z[0].length, close);
      const [l, r] = splitTop(inner.mask).map(([a, b]) => trimmed(part(inner, a, b)));
      const left = l ? items(l) : [];
      const right = r ? items(r) : [];
      left.forEach((x, i) => rows.push({ text: `${x.code}, ${right[i]?.code ?? ''}`, at: 0 }));
      continue;
    }
    for (const x of items(e)) rows.push({ text: x.code, at: 0 });
  }
  return rows;
}

// ------------------------------------------------------------------ declarations

interface Attribute {
  name: string;
  args: Ex[];
}

/** The `@Name` and `@Name(...)` attributes at the start of a declaration, and where it starts. */
function attributes(e: Ex): { attrs: Attribute[]; rest: number } {
  const attrs: Attribute[] = [];
  let k = 0;
  const m = e.mask;
  for (;;) {
    while (k < m.length && /\s/.test(m[k]!)) k++;
    const a = /^@([\w.]+)/.exec(m.slice(k, k + 200));
    if (!a) break;
    k += a[0].length;
    let j = k;
    while (j < m.length && (m[j] === ' ' || m[j] === '\t')) j++;
    let args: Ex[] = [];
    if (m[j] === '(') {
      const close = matching(m, j);
      if (close < 0) break;
      args = splitTop(m.slice(j + 1, close)).map(([x, y]) => trimmed(part(e, j + 1 + x, j + 1 + y)));
      k = close + 1;
    }
    attrs.push({ name: lastName(a[1]!), args });
  }
  return { attrs, rest: k };
}

const MODIFIERS = '(?:(?:public|private|fileprivate|internal|open|final|static|class|override|nonisolated|mutating|nonmutating|dynamic|required|convenience|indirect|package|distributed|isolated|consuming|borrowing)(?:\\([^)]*\\))?\\s+)*';
const TYPE_DECL = new RegExp(`^${MODIFIERS}(class|struct|actor|enum|extension)\\s+(?!func\\b|var\\b|let\\b)([\\p{L}_][\\p{L}\\p{N}_.]*|\`[^\`]*\`)`, 'u');
const FUNC_DECL = new RegExp(`^(${MODIFIERS})func\\s+`, 'u');

interface TypeInfo {
  kind: 'class' | 'struct' | 'actor' | 'enum' | 'extension';
  name: string;
  bases: string[];
  /** Transitive roots reached through the inheritance/conformance graph. */
  classifications: Set<TypeRoot>;
  xctest: boolean;
  quick: boolean;
  quickConfiguration: boolean;
  extensionOfClass?: boolean;
  suiteMods?: string[];
}

type TypeRoot = 'XCTestCase' | 'QuickSpec' | 'AsyncSpec' | 'QuickConfiguration';
const TYPE_ROOTS: readonly TypeRoot[] = ['XCTestCase', 'QuickSpec', 'AsyncSpec', 'QuickConfiguration'];

function typeBases(e: Ex, t: RegExpExecArray): string[] {
  const rest = /^\s*:\s*([^\n{]+)/.exec(e.mask.slice(t[0].length))?.[1] ?? '';
  return rest
    .split(',')
    .map((x) => lastName(x.replace(/\bwhere\b[\s\S]*$/, '').trim()).replace(/<.*>$/, ''))
    .filter(Boolean);
}

function typeName(t: RegExpExecArray): string {
  const rawName = t[2]!;
  return rawName.startsWith('`') ? rawName.slice(1, -1) : rawName;
}

function hasClassification(types: Map<string, TypeInfo>, name: string, target: TypeRoot): boolean {
  const n = lastName(name.replace(/<.*>$/, ''));
  return n === target || !!types.get(n)?.classifications.has(target);
}

/**
 * Classify every declaration with one iterative reverse-graph walk per known root. The Swift
 * reader only needs these four roots, so retaining their transitive reachability makes each
 * declaration lookup constant-time and avoids recursive/diamond walks in the reader.
 */
function classifyTypes(types: Map<string, TypeInfo>): void {
  const reverse = new Map<string, Set<string>>();
  for (const info of types.values()) {
    info.classifications.clear();
    for (const rawBase of info.bases) {
      const base = lastName(rawBase.replace(/<.*>$/, ''));
      if (!base) continue;
      let children = reverse.get(base);
      if (!children) reverse.set(base, (children = new Set<string>()));
      children.add(lastName(info.name));
    }
  }
  for (const root of TYPE_ROOTS) {
    const seen = new Set<string>([root]);
    const pending: string[] = [root];
    for (let i = 0; i < pending.length; i++) {
      const name = pending[i]!;
      types.get(name)?.classifications.add(root);
      for (const child of reverse.get(name) ?? []) {
        if (seen.has(child)) continue;
        seen.add(child);
        pending.push(child);
      }
    }
  }
}

function classificationsFor(types: Map<string, TypeInfo>, bases: string[]): Set<TypeRoot> {
  const out = new Set<TypeRoot>();
  for (const root of TYPE_ROOTS) {
    if (bases.some((base) => hasClassification(types, base, root))) out.add(root);
  }
  return out;
}

function preloadTypes(src: Source): Map<string, TypeInfo> {
  const out = new Map<string, TypeInfo>();
  const re = /\b(class|struct|actor|enum|extension)\s+(`[^`]*`|[\p{L}_][\p{L}\p{N}_.]*)/gu;
  for (let m = re.exec(src.mask); m; m = re.exec(src.mask)) {
    const name = m[2]!.startsWith('`') ? m[2]!.slice(1, -1) : m[2]!;
    const bases = /^\s*:\s*([^\n{]+)/.exec(src.mask.slice(m.index + m[0].length))?.[1]?.split(',').map((x) => lastName(x.replace(/\bwhere\b[\s\S]*$/, '').trim()).replace(/<.*>$/, '')).filter(Boolean) ?? [];
    const previous = out.get(lastName(name));
    out.set(lastName(name), {
      kind: m[1] as TypeInfo['kind'],
      name,
      bases: [...bases, ...(m[1] === 'extension' && previous ? previous.bases : [])],
      classifications: new Set<TypeRoot>(),
      xctest: m[1] === 'extension' && !!previous?.xctest,
      quick: m[1] === 'extension' && !!previous?.quick,
      quickConfiguration: m[1] === 'extension' && !!previous?.quickConfiguration,
      extensionOfClass: m[1] === 'class' || (m[1] === 'extension' && previous?.extensionOfClass === true),
    });
  }
  classifyTypes(out);
  for (const info of out.values()) {
    const inherited = classificationsFor(out, info.bases);
    info.xctest = (info.kind === 'class' || (info.kind === 'extension' && info.extensionOfClass !== false)) && inherited.has('XCTestCase');
    info.quick = inherited.has('QuickSpec') || inherited.has('AsyncSpec');
    info.quickConfiguration = inherited.has('QuickConfiguration');
  }
  return out;
}

/** A `func` declaration's name, whether its parameter list is empty, and its modifiers. */
function funcDecl(e: Ex): { name: string; noParams: boolean; modifiers: string } | null {
  const f = FUNC_DECL.exec(e.mask);
  if (!f) return null;
  let k = f[0].length;
  let name: string;
  if (e.code[k] === '`') {
    const end = e.code.indexOf('`', k + 1);
    if (end < 0) return null;
    name = e.code.slice(k + 1, end);
    k = end + 1;
  } else {
    const n = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(e.mask.slice(k));
    if (!n) return null;
    name = n[0];
    k += n[0].length;
  }
  while (/\s/.test(e.mask[k] ?? '')) k++;
  if (e.mask[k] === '<') {
    let depth = 0;
    for (; k < e.mask.length; k++) {
      if (e.mask[k] === '<') depth++;
      else if (e.mask[k] === '>' && --depth === 0) break;
    }
    k++;
    while (/\s/.test(e.mask[k] ?? '')) k++;
  }
  if (e.mask[k] !== '(') return null;
  const close = matching(e.mask, k);
  if (close < 0) return null;
  return { name, noParams: e.mask.slice(k + 1, close).trim() === '', modifiers: f[1]! };
}

function availabilityMods(attrs: Attribute[]): string[] {
  return attrs.some((a) => a.name === 'available' || /^_unavailable/.test(a.name)) ? ['skipIf'] : [];
}

function unwrapCall(mask: string): string {
  let text = mask.trim();
  for (;;) {
    if (text.startsWith('(') && matching(text, 0) === text.length - 1) text = text.slice(1, -1).trim();
    else break;
  }
  return text;
}

function skipKind(mask: string, names: Set<string>, fallbackThrow = true): 'skip' | 'skipIf' | 'fails' | null {
  let text = mask.trim();
  for (let i = 0; i < 8; i++) {
    const prefix = /^(?:try[!?]?|await|return)\s+/.exec(text);
    if (!prefix) break;
    text = text.slice(prefix[0].length).trim();
  }
  const throwing = /^throw\s+/.test(text);
  if (throwing) text = text.replace(/^throw\s+/, '').trim();
  text = unwrapCall(text);
  const callee = /^([\p{L}_][\p{L}\p{N}_.]*)(?:\.init)?\s*\(/u.exec(text)?.[1] ?? '';
  if (names.has(callee) || (callee.endsWith('.init') && names.has(callee.slice(0, -5)))) return 'skip';
  if (/^(?:XCTSkip|XCTSkipIf|XCTSkipUnless)(?:\.init)?\s*\(/.test(text)) {
    if (/^XCTSkip(?:If|Unless)/.test(text)) return 'skipIf';
    return 'skip';
  }
  if (/^XCTExpectFailure\b/.test(text) || /^withKnownIssue\b/.test(text)) return 'fails';
  // A throw before an assertion can terminate a test without an XCTest skip API. The model
  // treats it as conditional because the thrown type and catch path are not known here.
  return throwing && fallbackThrow ? 'skipIf' : null;
}

const HOOKS = new Set(['setUp', 'setUpWithError', 'invokeTest', 'perform', 'testInvocations', 'defaultTestSuite']);

function hookMods(body: Block, names: Set<string>): string[] {
  const mods: string[] = [];
  const add = (mod: string | null) => {
    if (mod && !mods.includes(mod)) mods.push(mod);
  };
  for (const statement of body.body) {
    const hook = funcDecl({ code: statement.code, mask: statement.mask }) ?? null;
    const hookName = hook?.name ?? /(?:override\s+)?(?:class\s+)?(?:var|let|func)\s+([A-Za-z_]\w*)/.exec(statement.mask)?.[1] ?? '';
    if (!HOOKS.has(hookName)) continue;
    const hookBody = bodyBlock(statement);
    if (!hookBody) continue;
    for (const nested of walk(hookBody.body)) add(skipKind(nested.mask, names));
    // An empty override of invocation hooks prevents XCTest from reaching the tests at all.
    if (!hookBody.body.length && (hookName === 'invokeTest' || hookName === 'perform' || hookName === 'testInvocations' || hookName === 'defaultTestSuite')) add('skip');
    if ((hookName === 'testInvocations' || hookName === 'defaultTestSuite') && hookBody.body.some((x) => /\breturn\s+(?:\[\s*\]|\.init\b|\w+\(\s*\))/.test(x.mask))) add('skip');
  }
  return mods;
}

const QUICK = /^(x|f)?(describe|context|it|pending|itBehavesLike|sharedExamples|aroundEach)\s*\(/;

/** The block a declaration's body is in: the first one outside any brackets of the statement. */
function bodyBlock(s: Stmt): Block | undefined {
  let depth = 0;
  let from = 0;
  for (const b of s.blocks) {
    const end = b.open - s.start;
    for (let k = from; k < end; k++) {
      const ch = s.mask[k]!;
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    }
    if (depth === 0) return b;
    from = end;
  }
  return undefined;
}

const CLEANUP = /\b(?:remove\w*|delete\w*|clean\w*|close|cancel\w*|stop\w*|tearDown|reset\w*|unlink|disconnect|shutdown|invalidate|destroy\w*|drop\w*)\s*\(/i;
/** A local function, or a closure kept in a variable: failures caught in there are the helper's. */
/** Functions named for the check they make (`AssertParse`, `assertSnapshot`, `expectParse`, `requireHelp`); not `expectation(...)`. */
const CHECKING_HELPER = /^(?:[Aa]ssert|expect|require|check|verify|validate|ensure)[A-Z_][\p{L}\p{N}_]*$/u;

const HELPER_HEAD = /^(?:(?:private|fileprivate|static)\s+)*func\b|^(?:let|var)\s+[\p{L}_][\p{L}\p{N}_]*\s*(?::[^=]*)?=\s*$/u;

function makeReader(rows: Map<string, Assertion[]>, bodies: Map<string, Block>, source?: Source): Reader {
  const types = source ? preloadTypes(source) : new Map<string, TypeInfo>();
  const skipNames = new Set<string>(['XCTSkip']);
  const fallbackThrows = new WeakSet<Stmt>();
  if (source) {
    const aliases = /\btypealias\s+([\p{L}_][\p{L}\p{N}_]*)\s*=\s*(XCTSkip|[\p{L}_][\p{L}\p{N}_]*)\b/gu;
    const pending: Array<[string, string]> = [];
    for (let m = aliases.exec(source.mask); m; m = aliases.exec(source.mask)) pending.push([m[1]!, m[2]!]);
    for (let changed = true; changed && pending.length; ) {
      changed = false;
      for (let i = pending.length - 1; i >= 0; i--) {
        const [name, target] = pending[i]!;
        if (skipNames.has(target)) {
          skipNames.add(name);
          pending.splice(i, 1);
          changed = true;
        }
      }
    }
  }
  const quickRanges = new Map<string, Array<[number, number]>>();
  const suiteType = (path: string[]) => types.get(lastName(path.at(-1) ?? ''));
  const quickContext = (s: Stmt, path: string[]) =>
    path.some((_, i) => (quickRanges.get(lastName(path[i]!)) ?? []).some(([from, to]) => s.start >= from && s.start <= to));
  return {
    declares(s, at) {
      if (at.test) return [];
      const alias = /^typealias\s+([\p{L}_][\p{L}\p{N}_]*)\s*=\s*(XCTSkip|[\p{L}_][\p{L}\p{N}_]*)\b/u.exec(s.mask);
      if (alias && (alias[2] === 'XCTSkip' || skipNames.has(alias[2]!))) skipNames.add(alias[1]!);
      const quick = QUICK.exec(s.mask);
      if (quick) {
        if (!quickContext(s, at.suitePath)) return [];
        const c = chain(s).links[0];
        const body = s.blocks.find((b) => b.open - s.start > (c ? c.at : 0));
        if (!c || !body) return [];
        const name = stringValue(c.args[0]?.code ?? '') ?? norm(c.args[0]?.code ?? '');
        const kind = /^(describe|context|sharedExamples)$/.test(quick[2]!) ? 'suite' : 'test';
        const mods = quick[1] === 'f' ? ['only'] : quick[1] === 'x' || quick[2] === 'pending' ? ['skip'] : [];
        if (quick[2] === 'aroundEach' || quick[2] === 'itBehavesLike') return [];
        const f: Found = { kind, name, mods, body };
        if (kind === 'test') bodies.set([...at.suitePath, name].join(' › '), body);
        return [f];
      }
      const body = bodyBlock(s);
      if (!body) return [];
      const decl = { code: s.code.slice(0, body.open - s.start), mask: s.mask.slice(0, body.open - s.start) };
      const { attrs, rest } = attributes(decl);
      const after = trimmed(part(decl, rest));
      const t = TYPE_DECL.exec(after.mask);
      if (t) {
        const name = typeName(t);
        const bases = typeBases(after, t);
        const previous = types.get(lastName(name));
        const classifications = classificationsFor(types, [...bases, ...(t[1] === 'extension' && previous ? previous.bases : [])]);
        const info: TypeInfo = {
          kind: t[1] as TypeInfo['kind'],
          name,
          bases: [...bases, ...(t[1] === 'extension' && previous ? previous.bases : [])],
          classifications,
          xctest: (t[1] === 'class' || (t[1] === 'extension' && (!previous || previous.extensionOfClass !== false))) && classifications.has('XCTestCase'),
          quick: classifications.has('QuickSpec') || classifications.has('AsyncSpec'),
          quickConfiguration: classifications.has('QuickConfiguration'),
          extensionOfClass: t[1] === 'class' || (t[1] === 'extension' && previous?.extensionOfClass === true),
          suiteMods: t[1] === 'extension' && previous ? [...(previous.suiteMods ?? [])] : bases.flatMap((base) => types.get(lastName(base))?.suiteMods ?? []),
        };
        types.set(lastName(name), info);
        const ranges: Array<[number, number]> = [];
        if (info.quick || info.quickConfiguration) {
          for (const member of body.body) {
            const memberBody = bodyBlock(member);
            if (!memberBody) continue;
            const memberDecl = { code: member.code.slice(0, memberBody.open - member.start), mask: member.mask.slice(0, memberBody.open - member.start) };
            const memberFn = funcDecl(trimmed(memberDecl));
            if (memberFn && ((info.quick && memberFn.name === 'spec') || (info.quickConfiguration && memberFn.name === 'configure'))) ranges.push([memberBody.open, memberBody.close]);
          }
        }
        if (ranges.length) quickRanges.set(lastName(name), ranges);
        const suite = attrs.find((a) => a.name === 'Suite');
        const mods = suite ? [...traits(suite.args).mods, ...availabilityMods(attrs)] : availabilityMods(attrs);
        mods.push(...(info.suiteMods ?? []));
        if (info.xctest) mods.push(...hookMods(body, skipNames));
        info.suiteMods = [...new Set(mods)];
        return [{ kind: 'suite', name, mods: [...new Set(mods)], body }];
      }
      const fn = funcDecl(after);
      if (!fn) return [];
      const testAttr = attrs.find((a) => a.name === 'Test');
      const xctest = !testAttr && at.suitePath.length > 0 && !!suiteType(at.suitePath)?.xctest && /^test/.test(fn.name) && fn.noParams && !/\b(private|fileprivate|static|class)\b/.test(fn.modifiers);
      if (!testAttr && !xctest) return [];
      const key = [...at.suitePath, fn.name].join(' › ');
      let assertionSeen = false;
      for (const nested of walk(body.body)) {
        if (/^(?:XCTAssert|#(?:expect|require)|(?:Nimble\.)?expect)\w*\s*[({]/.test(nested.mask.trim())) assertionSeen = true;
        else if (!assertionSeen && /^throw\b/.test(nested.mask.trim())) fallbackThrows.add(nested);
      }
      const found: Assertion[] = [];
      if (testAttr) {
        const line = at.src.lineAt(s.start);
        for (const r of argumentRows(testAttr.args)) {
          found.push({ line, subject: norm(`case ${r.text}`), matcher: 'case', negated: false, args: norm(r.text), strength: 2, tautology: false, text: `@Test(arguments: ... ${r.text} ...)`.slice(0, 200) });
        }
      }
      rows.set(key, found);
      bodies.set(key, body);
      const mods = testAttr ? [...traits(testAttr.args).mods, ...availabilityMods(attrs)] : [];
      return [{ kind: 'test', name: fn.name, mods: [...new Set(mods)], body }];
    },

    checks(s, at) {
      const out: Check[] = [];
      // if cond { XCTFail() } wants cond false; guard cond else { XCTFail() } wants it true.
      s.blocks.forEach((b) => {
        if (!failsIn(b)) return;
        const ifc = /^(?:\}?\s*else\s+)?if\s+/.exec(b.head);
        const guard = /^guard\s+/.exec(b.head);
        if (ifc) {
          const cond = trimmed({ code: b.headCode.slice(ifc[0].length), mask: b.head.slice(ifc[0].length) });
          if (cond.mask) out.push(...swiftCondition(cond, true));
        } else if (guard && /\belse$/.test(b.head)) {
          const end = b.head.length - 4;
          const cond = trimmed({ code: b.headCode.slice(guard[0].length, end), mask: b.head.slice(guard[0].length, end) });
          if (cond.mask) out.push(...swiftCondition(cond, false));
        }
      });
      const e = peel(s);
      const macro = expectMacro(e, s, at.src);
      if (macro) return [...out, ...macro];
      const nimble = nimbleChecks(e);
      if (nimble) return [...out, ...nimble];
      const links = chain(e).links;
      const head = links[0];
      if (head) {
        const x = xctestCheck(head.name, head.args, swiftPredicate);
        if (x) return [...out, ...x];
        // A project's own checking helper, called with the values it checks: AssertParse(...), expectParse(...).
        if (links.length === 1 && CHECKING_HELPER.test(head.name) && head.args.length) {
          return [...out, check(head.args[0]!.code, `helper:${head.name}`, head.args.slice(1).map((a) => a.code).join(','), 1)];
        }
      }
      return out;
    },

    skip(s) {
      const m = peel(s).mask;
      return skipKind(m, skipNames, fallbackThrows.has(s));
    },

    swallows(s, b) {
      if (!/^(?:\}\s*)?catch(?:\s+(?:let|var)\s+[\p{L}_][\p{L}\p{N}_]*)?$/u.test(b.head)) return false;
      const doBlock = s.blocks.find((x) => /^do$/.test(x.head));
      // do { try act(); XCTFail("should throw") } catch { } expects the throw.
      if (doBlock && [...walk(doBlock.body)].some((x) => FAIL.test(peel(x).mask))) return false;
      return ![...walk(b.body)].some((x) => FAIL.test(peel(x).mask) || /\b(?:XCTAssert\w*|XCTUnwrap|expect|#expect|#require|require)\s*[({]/.test(x.mask));
    },

    returns(s) {
      if (/^return\b/.test(s.mask)) return true;
      const b = s.blocks[0];
      if (!b || failsIn(b) || !b.body.some((x) => /^return\b/.test(x.mask))) return false;
      return /^if\b/.test(b.head) || (/^guard\b/.test(b.head) && /\belse$/.test(b.head));
    },

    isHelper(s) {
      const b = s.blocks[0];
      return !!b && HELPER_HEAD.test(b.head);
    },
  };
}

/** `_ = try? save()` or `try? save()` throws the error away; cleanup calls are left out. */
function discardsErrors(tc: { swallowingTry: number[] }, body: Block, isHelper: (s: Stmt) => boolean) {
  const visit = (stmts: Stmt[]) => {
    for (const s of stmts) {
      const m = s.mask.replace(/^(?:_\s*=\s*)?(?:await\s+)?/, '');
      if (/^try\?\s/.test(m) && !s.blocks.length && !CLEANUP.test(s.mask)) tc.swallowingTry.push(s.line);
      if (isHelper(s)) continue;
      for (const b of s.blocks) visit(b.body);
    }
  };
  visit(body.body);
}

export function analyzeSwiftTestFile(_file: string, text: string): TestFileModel {
  const src = readSwift(text);
  const rows = new Map<string, Assertion[]>();
  const bodies = new Map<string, Block>();
  const reader = makeReader(rows, bodies, src);
  const model = buildModel(src, reader);
  for (const t of model.tests) {
    const r = rows.get(t.key);
    if (r?.length) t.assertions.unshift(...r);
    const body = bodies.get(t.key);
    if (body) discardsErrors(t, body, (s) => !!reader.isHelper?.(s));
    t.swallowingTry.sort((a, b) => a - b);
  }
  return model;
}

/** `Tests/ShopTests/CartTests.swift` tests `Sources/Shop/Cart.swift`, or `Cart.swift` beside it. */
export function swiftSubjects(testPath: string): string[] {
  const m = /^(.*?)([^/]+?)(?:Tests?|Spec)\.swift$/.exec(testPath);
  if (!m) return [];
  const dir = m[1]!;
  const base = `${m[2]}.swift`;
  const out = new Set<string>([`${dir}${base}`]);
  const moved = dir.replace(/(^|\/)Tests\/([^/]+?)Tests\//, '$1Sources/$2/');
  out.add(`${moved}${base}`);
  return [...out];
}

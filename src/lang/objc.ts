import type { Strength, TestFileModel } from '../testModel.js';
import { buildModel, check, type Check, type Reader } from './build.js';
import { blankDirectives, unknownConditionalLines } from './directives.js';
import { afterWord, chain, matching, quoted, raw, readSource, walk, type Block, type Ex, type Lit, type Source, type Stmt, type Syntax } from './source.js';
import { truth, xctestCheck } from './xctest.js';

/**
 * Objective-C XCTest files (`.m`, and Objective-C++ `.mm`): `- (void)testX` methods between
 * `@implementation XTests` and `@end`, with the XCTAssert macros as checks.
 */

function objcLiteral(src: string, i: number): Lit | null {
  const c = src[i];
  if (c === '"') return quoted(src, i, '"');
  if (c === "'") {
    // A quote right after a name or number is a C++14 digit separator (1'000), unless it is a char prefix (u8'a', L'a').
    if (afterWord(src, i) && !/(?:^|[^\w])(?:u8|u|U|L)$/.test(src.slice(Math.max(0, i - 3), i))) return null;
    return quoted(src, i, "'");
  }
  // Objective-C++ raw strings: R"delim( ... )delim".
  const r = /^(?:u8|u|U|L)?R"([^()\\\s]{0,16})\(/.exec(src.slice(i, i + 24));
  if (r && !afterWord(src, i)) return raw(src, i + r[0].length, `)${r[1]}"`);
  return null;
}

export const OBJC_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  newlineEnds: false,
  literal: objcLiteral,
};

/**
 * Reads Objective-C: preprocessor lines are blanked, `@interface` and `@protocol` blocks are left
 * out, and each `@implementation Name ... @end` is read as a block `@i Name { ... }`, so the
 * methods in it are members of a suite. Offsets and lines stay the same.
 */
export function readObjC(text: string): Source {
  const first = readSource(text, OBJC_SYNTAX);
  const blanked = blankDirectives(text, first.mask, true).split('');
  const mask = first.mask;
  const tokens: Array<{ at: number; word: string }> = [];
  const re = /@(implementation|interface|protocol|end)\b/g;
  for (let m = re.exec(mask); m; m = re.exec(mask)) {
    if (/[\w$]/.test(mask[m.index - 1] ?? '') || blanked[m.index] !== '@') continue;
    tokens.push({ at: m.index, word: m[1]! });
  }
  const fill = (from: number, to: number, text = '') => {
    for (let k = from; k < to; k++) if (blanked[k] !== '\n') blanked[k] = k - from < text.length ? text[k - from]! : ' ';
  };
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t]!;
    if (tok.word === 'end') continue;
    const endTok = tokens.slice(t + 1).find((x) => x.word === 'end');
    if (tok.word === 'protocol') {
      // `@protocol Foo;` declares a name ahead; it has no @end.
      const line = mask.slice(tok.at, mask.indexOf('\n', tok.at) < 0 ? mask.length : mask.indexOf('\n', tok.at));
      if (isProtocolForwardDeclaration(line)) continue;
    }
    if (!endTok) break;
    if (tok.word === 'implementation') {
      const h = /^@implementation\s+(\w+)(?:\s*\(\s*\w*\s*\))?/.exec(mask.slice(tok.at, tok.at + 300));
      if (!h || h[0].includes('\n')) continue;
      fill(tok.at, tok.at + h[0].length, `@i ${h[1]} {`);
      fill(endTok.at, endTok.at + 4, '}');
    } else fill(tok.at, endTok.at + 4);
    t = tokens.indexOf(endTok);
  }
  return readSource(blanked.join(''), OBJC_SYNTAX);
}

function isProtocolForwardDeclaration(line: string): boolean {
  if (!line.startsWith('@protocol')) return false;
  let k = '@protocol'.length;
  while (k < line.length && /\s/.test(line[k]!)) k++;
  if (line[k] === '(') return true;
  let names = 0;
  while (k < line.length) {
    while (k < line.length && /\s/.test(line[k]!)) k++;
    const start = k;
    while (k < line.length && /[\w$]/.test(line[k]!)) k++;
    if (k > start) {
      names++;
      continue;
    }
    if (line[k] === ',') {
      k++;
      continue;
    }
    while (k < line.length && /\s/.test(line[k]!)) k++;
    return names > 0 && line[k] === ';' && !line.slice(k + 1).trim();
  }
  return false;
}

// ------------------------------------------------------------------ the reader

const part = (e: Ex, from: number, to = e.mask.length): Ex => ({ code: e.code.slice(from, to), mask: e.mask.slice(from, to) });

function trimmed(e: Ex): Ex {
  const lead = e.mask.length - e.mask.trimStart().length;
  const len = e.mask.trim().length;
  return { code: e.code.slice(lead, lead + len), mask: e.mask.slice(lead, lead + len) };
}

/** Strips `if (...)`, `for (...)`, `else` and an assignment off the front of a statement. */
function peel(e: Ex): { e: Ex; conditional: boolean } {
  let cur = trimmed(e);
  let conditional = false;
  for (let guard = 0; guard < 20; guard++) {
    const c = /^(?:else\s+)?(?:if|for|while|@autoreleasepool|@synchronized)\s*\(/.exec(cur.mask);
    if (c) {
      const close = matching(cur.mask, c[0].length - 1);
      if (close < 0) break;
      const rest = trimmed(part(cur, close + 1));
      if (!rest.mask || rest.mask.startsWith('{')) break;
      conditional = true;
      cur = rest;
      continue;
    }
    const w = /^else\s+(?!\{)/.exec(cur.mask) ?? /^(?:[A-Za-z_]\w*(?:\s*<[^<>;=]*>)?(?:\s*\*+\s*|\s+\**))?[A-Za-z_][\w.]*\s*=(?!=)\s*/.exec(cur.mask);
    if (w && w[0].length) {
      if (/^else/.test(w[0])) conditional = true;
      cur = trimmed(part(cur, w[0].length));
      continue;
    }
    break;
  }
  return { e: cur, conditional };
}

const FAIL = /^(?:XCTFail|NSAssert|NSCAssert|abort)\s*\(|^@throw\b|^\[\s*NSException\s+raise/;
const failsIn = (b: Block) => b.body.some((s) => FAIL.test(peel(s).e.mask));

/** `[a isEqual:b]` and `[a isEqualToString:b]` compare values; `[a containsObject:b]` constrains one. */
function objcPredicate(code: string, mask: string): Check | null {
  if (mask.length > 1_000_000 || !mask.startsWith('[') || matching(mask, 0) !== mask.length - 1) return null;
  // The receiver is a token here (`self`, `value`, ...); keeping it as a
  // non-whitespace run avoids the two overlapping `[^]+`/`\s+` searches.
  const m = /^\[\s*(\S+)\s+(isEqual\w*|containsObject|containsString|hasPrefix|hasSuffix)\s*:\s*([^]+)\]$/.exec(code);
  if (!m) return null;
  return check(m[1]!, m[2]!, m[3]!, /^isEqual/.test(m[2]!) ? 2 : 1);
}

function ifCondition(head: string, headCode: string): Ex | null {
  const m = /^(?:else\s+)?if\s*\(/.exec(head);
  if (!m) return null;
  const close = matching(head, m[0].length - 1);
  if (close < 0 || head.slice(close + 1).trim()) return null;
  return trimmed({ code: headCode.slice(m[0].length, close), mask: head.slice(m[0].length, close) });
}

const TEST_METHOD = /^-\s*\(\s*void\s*\)\s*(test\w*)\s*$/;
function isCatchAll(head: string): boolean {
  if (head.length > 1_000_000) return false;
  const compact = head.replace(/\s+/g, ' ').trim();
  return /^@catch \((?:NSException \* ?\w*|id ?\w*|\.\.\.)\)$/.test(compact) || /^catch \((?:\.\.\.|(?:const )?std::exception ?&? ?\w*)\)$/.test(compact);
}

function isBlockHelper(head: string): boolean {
  const compact = head.replace(/\s+/g, ' ').trim();
  const equals = compact.indexOf('=');
  if (equals < 0 || compact.slice(equals + 1).trimStart()[0] !== '^') return false;
  let rest = compact.slice(equals + 1).trimStart().slice(1).trimStart();
  if (/^\w+\b/.test(rest)) rest = rest.replace(/^\w+\b/, '').trimStart();
  if (rest.startsWith('(')) {
    const close = rest.indexOf(')');
    if (close < 0) return false;
    rest = rest.slice(close + 1).trimStart();
  }
  return rest === '';
}

/** Expecta matchers (`expect(x).to.equal(y)`), by strength when not negated. */
const EXPECTA: Record<string, Strength> = {
  equal: 2, beIdenticalTo: 2, beNil: 2, beEmpty: 2, haveCountOf: 2, haveCount: 2, match: 2, raise: 2, raiseWithReason: 2, beFalsy: 1,
  beTruthy: 0, raiseAny: 1, beKindOf: 1, beAKindOf: 1, beInstanceOf: 1, beAnInstanceOf: 1, beMemberOf: 1, beSubclassOf: 1, conformTo: 1, respondTo: 1,
  contain: 1, beSupersetOf: 1, beginWith: 1, startWith: 1, endWith: 1, beGreaterThan: 1, beGreaterThanOrEqualTo: 1, beLessThan: 1, beLessThanOrEqualTo: 1,
  beInTheRangeOf: 1, beCloseTo: 1, beCloseToWithin: 1, postNotification: 1, notify: 1,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(EXPECTA, null);

/** `expect(x).to.equal(y)`, `expect(x).notTo.beNil()`, `expect(x).will.equal(y)`, `expect(x).after(2).toNot.beNil()`. */
function expectaCheck(links: ReturnType<typeof chain>['links']): Check | null {
  const [head, ...rest] = links;
  const last = rest.at(-1);
  if (!head || head.name !== 'expect' || !head.args[0] || !last) return null;
  const words = rest.flatMap((l) => l.name.split('.'));
  const matcher = words.at(-1)!;
  const strength = EXPECTA[matcher];
  if (strength === undefined) return null;
  const negated = words.some((w) => /^(?:notTo|toNot|willNot)$/.test(w));
  const args = last.args.map((a) => a.code).join(',');
  // Negated, a check that something is nil, empty or falsy says little; one that it differs says a little more.
  const s: Strength = !negated ? strength : /^(?:beNil|beEmpty|beFalsy|beTruthy)$/.test(matcher) ? 0 : (Math.min(strength, 1) as Strength);
  return check(head.args[0].code, matcher, args, s, { negated });
}

function statementChecks(s: Ex): Check[] {
  const { e } = peel(s);
  const links = chain(e).links;
  const head = links[0];
  if (!head) return [];
  const x = xctestCheck(head.name, head.args, objcPredicate);
  if (x) return x;
  const ex = expectaCheck(links);
  if (ex) return [ex];
  // OCMock: OCMVerify([mock call]) pins the call and its arguments.
  if (/^OCMVerify$/.test(head.name) && head.args[0]) return [check(head.args[0].code, 'OCMVerify', '', /\[OCMArg\s+any\]|OCMOCK_ANY/.test(head.args[0].code) ? 1 : 2)];
  if (/^OCMVerifyAll(WithDelay)?$/.test(head.name)) return [check(head.args[0]?.code ?? '', head.name, '', 1)];
  return [];
}

function makeReader(prev: Map<Stmt, Stmt>, testClasses: Set<string>, declaredClasses: Set<string>): Reader {
  return {
    declares(s, at) {
      if (at.test) return [];
      const b = s.blocks[0];
      if (!b) return [];
      const suite = /^@i\s+(\w+)$/.exec(b.head);
      if (suite) {
        const discoveryOverride = [...walk(b.body)].some((x) => /\b(?:testInvocations|defaultTestSuite)\b/.test(x.mask));
        const declaredNonTest = declaredClasses.has(suite[1]!) && !testClasses.has(suite[1]!);
        return [{ kind: 'suite', name: suite[1]!, mods: declaredNonTest || discoveryOverride ? ['skip'] : [], body: b }];
      }
      const t = TEST_METHOD.exec(b.head);
      return t && at.suitePath.length ? [{ kind: 'test', name: t[1]!, mods: [], body: b }] : [];
    },

    checks(s) {
      const out: Check[] = [];
      s.blocks.forEach((b) => {
        const cond = ifCondition(b.head, b.headCode);
        if (cond && cond.mask && failsIn(b)) out.push(...truth(cond, true, objcPredicate));
      });
      const m = /^(?:else\s+)?if\s*\(/.exec(s.mask);
      if (m && !s.blocks.length) {
        const close = matching(s.mask, m[0].length - 1);
        if (close > 0 && FAIL.test(s.mask.slice(close + 1).trim())) return [...out, ...truth(trimmed(part(s, m[0].length, close)), true, objcPredicate)];
      }
      return [...out, ...statementChecks(s)];
    },

    skip(s) {
      const { e, conditional } = peel(s);
      if (/^XCTSkip\s*\(/.test(e.mask)) return conditional ? 'skipIf' : 'skip';
      if (/^XCTSkip(If|Unless)\s*\(/.test(e.mask)) return 'skipIf';
      if (/^XCTExpectFailure\w*\s*\(/.test(e.mask)) return 'fails';
      return null;
    },

    swallows(s, b, i) {
      if (!isCatchAll(b.head)) return false;
      // `@try { ... }` and `@catch` on separate lines are separate statements.
      const before = s.blocks.slice(0, i).find((x) => /^@?try$/.test(x.head)) ?? prev.get(s)?.blocks.find((x) => /^@?try$/.test(x.head));
      if (before && [...walk(before.body)].some((x) => FAIL.test(peel(x).e.mask))) return false;
      return ![...walk(b.body)].some((x) => FAIL.test(peel(x).e.mask) || /\bXCT\w+\s*\(|@throw\b|\bthrow\b/.test(x.mask));
    },

    returns(s) {
      if (/^return\s*;/.test(s.mask)) return true;
      const m = /^(?:else\s+)?if\s*\(/.exec(s.mask);
      if (!m) return false;
      if (!s.blocks.length) {
        const close = matching(s.mask, m[0].length - 1);
        return close > 0 && /^return\s*;/.test(s.mask.slice(close + 1).trim());
      }
      const b = s.blocks[0]!;
      return !failsIn(b) && b.body.some((x) => /^return\s*;/.test(x.mask));
    },

    isHelper(s) {
      // A block kept in a variable: `void (^check)(id) = ^(id x) { ... };`.
      const b = s.blocks[0];
      return !!b && isBlockHelper(b.head);
    },
  };
}

export function analyzeObjCTestFile(_file: string, text: string): TestFileModel {
  const first = readSource(text, OBJC_SYNTAX);
  const unknownLines = unknownConditionalLines(text, first.mask, true);
  const interfaces = new Map<string, string>();
  for (const m of first.mask.matchAll(/@interface\s+(\w+)(?:\s*:\s*(\w+))?/g)) interfaces.set(m[1]!, m[2] ?? '');
  const testClasses = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, base] of interfaces) if (base === 'XCTestCase' || testClasses.has(base)) {
      if (!testClasses.has(name)) {
        testClasses.add(name);
        changed = true;
      }
    }
  }
  const src = readObjC(text);
  const prev = new Map<Stmt, Stmt>();
  const link = (stmts: Stmt[]) => {
    stmts.forEach((s, i) => {
      if (i > 0) prev.set(s, stmts[i - 1]!);
      for (const b of s.blocks) link(b.body);
    });
  };
  link(src.body);
  const model = buildModel(src, makeReader(prev, testClasses, new Set(interfaces.keys())));
  for (const t of model.tests) if (unknownLines.has(t.line - 1)) t.modifiers.push('skipIf');
  for (const t of model.tests) t.modifiers = [...new Set(t.modifiers)];
  return model;
}

/** `FooTests.m` tests `Foo.m` beside it. */
export function objcSubjects(testPath: string): string[] {
  const m = /^(.*?)([^/]+?)Tests?\.(mm?)$/.exec(testPath);
  return m ? [`${m[1]}${m[2]}.m`, `${m[1]}${m[2]}.mm`] : [];
}

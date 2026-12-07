import type { TestFileModel } from '../testModel.js';
import { buildModel, check, conditionChecks, FILE_SUITE, symmetric, type Check, type Reader } from './build.js';
import { chain, lastName, matching, norm, quoted, raw, readSource, splitTop, walk, type Block, type Ex, type Source, type Stmt, type Syntax } from './source.js';

/**
 * Go tests: `func TestX(t *testing.T)`, fuzz tests, examples with an `// Output:` comment,
 * `t.Run` subtests with literal names, testify suite methods and Ginkgo specs. Assertions are the
 * conditions of `if ... { t.Error(...) }` blocks, testify's assert and require, and Gomega's
 * Expect. The rows of a table of test cases count as one check each, so a dropped case shows.
 */

export const GO_SYNTAX: Syntax = {
  lineComments: ['//'],
  blockComments: true,
  newlineEnds: true,
  headerSemicolons: true,
  literal(src, i) {
    const c = src[i];
    if (c === '"' || c === "'") return quoted(src, i, c);
    if (c === '`') return raw(src, i + 1, '`');
    return null;
  },
};

/** The text of a Go string literal, or null if `code` isn't one. */
function stringValue(code: string): string | null {
  const t = code.trim();
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(t) ?? /^`([^`]*)`$/.exec(t);
  return m ? m[1]! : null;
}

const ex = (code: string, mask: string): Ex => ({ code, mask });

// Calls that fail the test. A block holding one turns its `if` condition into a check.
const FAILS = /^(?:(?:[\w.]+(?:\(\))?)\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)|(?:require|assert)\.(?:Fail|FailNow)|panic|log\.(?:Fatal|Fatalf|Fatalln|Panic|Panicf)|Fail|ginkgo\.Fail)\s*\(/;
const SKIP = /^(?:[\w.]+(?:\(\))?\.(?:Skip|Skipf|SkipNow)|Skip|ginkgo\.Skip)\s*\(/;

const failsIn = (b: Block) => b.body.some((s) => FAILS.test(s.mask));

/** Names of helpers that check something, as opposed to ones that set something up. */
const CHECKING_HELPER = /assert|check|expect|verify|require|ensure|validat|compare|equal|match|^test|^must/i;

// ------------------------------------------------------------------ testify

/** Strength, then which argument is the subject and which the expected value (after the leading `t`). */
const TESTIFY: Record<string, [0 | 1 | 2, number, number, boolean?]> = {
  Equal: [2, 1, 0], EqualValues: [2, 1, 0], Exactly: [2, 1, 0], Same: [2, 1, 0], ElementsMatch: [2, 0, 1], JSONEq: [2, 1, 0], YAMLEq: [2, 1, 0],
  EqualError: [2, 0, 1], EqualExportedValues: [2, 1, 0], ErrorIs: [2, 0, 1], NotErrorIs: [1, 0, 1, true], ErrorAs: [1, 0, 1], ErrorContains: [1, 0, 1],
  NotEqual: [1, 1, 0, true], NotEqualValues: [1, 1, 0, true], NotSame: [1, 1, 0, true],
  Nil: [2, 0, -1], NoError: [2, 0, -1], Empty: [2, 0, -1], Zero: [2, 0, -1], Len: [2, 0, 1],
  NotNil: [0, 0, -1, true], NotEmpty: [0, 0, -1, true], NotZero: [0, 0, -1, true], Error: [1, 0, -1],
  Contains: [1, 0, 1], NotContains: [1, 0, 1, true], Subset: [1, 0, 1], NotSubset: [1, 0, 1, true], Regexp: [2, 1, 0], NotRegexp: [1, 1, 0, true],
  InDelta: [1, 1, 0], InEpsilon: [1, 1, 0], InDeltaSlice: [1, 1, 0], InDeltaMapValues: [1, 1, 0], WithinDuration: [1, 1, 0], WithinRange: [1, 0, 1],
  Greater: [1, 0, 1], GreaterOrEqual: [1, 0, 1], Less: [1, 0, 1], LessOrEqual: [1, 0, 1], Positive: [1, 0, -1], Negative: [1, 0, -1],
  IsType: [1, 1, 0], Implements: [1, 1, 0], IsIncreasing: [1, 0, -1], IsDecreasing: [1, 0, -1], IsNonIncreasing: [1, 0, -1], IsNonDecreasing: [1, 0, -1],
  Panics: [1, 0, -1], PanicsWithValue: [2, 1, 0], PanicsWithError: [2, 1, 0], NotPanics: [0, 0, -1, true],
  Eventually: [1, 0, -1], EventuallyWithT: [1, 0, -1], Never: [1, 0, -1], Condition: [0, 0, -1],
  FileExists: [1, 0, -1], NoFileExists: [1, 0, -1, true], DirExists: [1, 0, -1], NoDirExists: [1, 0, -1, true],
  HTTPStatusCode: [2, 1, 4], HTTPBodyContains: [1, 1, 4], HTTPBodyNotContains: [1, 1, 4, true], HTTPSuccess: [1, 1, -1], HTTPError: [1, 1, -1], HTTPRedirect: [1, 1, -1],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(TESTIFY, null);

const isTestingArg = (code: string) => /^(t|tb|b|f|s\.T\(\)|suite\.T\(\)|ts\.T\(\)|c|ct)$/.test(norm(code));

function testifyCheck(name: string, args: Ex[], receiver: string): Check[] | null {
  let method = name;
  if (!(method in TESTIFY) && method !== 'True' && method !== 'False' && method.endsWith('f') && method.slice(0, -1) in TESTIFY) method = method.slice(0, -1);
  if (method === 'Truef' || method === 'Falsef') method = method.slice(0, -1);
  // `assert.Equal(t, a, b)` passes the test first; `s.Equal(a, b)` and `assert.New(t).Equal(a, b)` don't.
  const rest = args.length && isTestingArg(args[0]!.code) && !/^(s|suite)$/.test(receiver) ? args.slice(1) : args;
  if (method === 'True' || method === 'False') {
    const cond = rest[0];
    if (!cond) return null;
    return conditionChecks(cond.code, cond.mask, method === 'False', goPredicate);
  }
  const spec = TESTIFY[method];
  if (!spec) {
    // An assertion the table doesn't know: keep it, as a loose check on its first argument.
    return /^[A-Z]/.test(method) ? [check(rest[0]?.code ?? '', method, rest.slice(1).map((a) => a.code).join(','), 1)] : null;
  }
  const [strength, si, ei, negated] = spec;
  let subject = rest[si]?.code ?? '';
  let expected = ei >= 0 ? (rest[ei]?.code ?? '') : '';
  // Equality doesn't care which side is which; agents and people swap them both ways.
  if (/^(Equal|EqualValues|Exactly|Same|NotEqual|NotEqualValues|NotSame|ElementsMatch|JSONEq|YAMLEq)$/.test(method) && expected) [subject, expected] = symmetric(subject, expected);
  const c = check(subject, method, expected, strength, { negated: !!negated });
  if (ei >= 0 && strength === 2 && /^(Equal|EqualValues|Exactly|Same|ElementsMatch|JSONEq|YAMLEq)$/.test(method) && norm(subject) === norm(expected) && norm(subject)) c.tautology = true;
  return [c];
}

// ------------------------------------------------------------------ gomega

const GOMEGA_STRENGTH: Record<string, 0 | 1 | 2> = {
  Equal: 2, BeEquivalentTo: 2, BeIdenticalTo: 2, HaveLen: 2, BeNil: 2, BeZero: 2, BeEmpty: 2, MatchError: 2, ConsistOf: 2, HaveExactElements: 2,
  HaveKeyWithValue: 2, MatchJSON: 2, MatchYAML: 2, MatchXML: 2, HaveValue: 2, MatchRegexp: 2, HaveHTTPStatus: 2, HaveCap: 2,
  ContainElement: 1, ContainElements: 1, ContainSubstring: 1, HavePrefix: 1, HaveSuffix: 1, BeNumerically: 1, BeAssignableToTypeOf: 1, HaveKey: 1,
  BeTrue: 1, BeFalse: 1, HaveOccurred: 1, BeElementOf: 1, BeKeyOf: 1, BeTemporally: 1, BeADirectory: 1, BeARegularFile: 1, BeAnExistingFile: 1,
  Succeed: 2, Panic: 1, PanicWith: 2, Receive: 1, BeClosed: 1, HaveField: 1, SatisfyAll: 1, SatisfyAny: 0, And: 1, Or: 0, WithTransform: 1,
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(GOMEGA_STRENGTH, null);

function gomegaCheck(c: ReturnType<typeof chain>): Check[] | null {
  const [head, verb] = c.links;
  if (!head || !verb || !/^(?:gomega\.|g\.|gm\.)?(Expect|Ω|Eventually|Consistently|ExpectWithOffset)$/.test(head.name)) return null;
  if (!/^(To|ToNot|NotTo|Should|ShouldNot)$/.test(lastName(verb.name))) return null;
  const subject = head.args[head.name.endsWith('WithOffset') ? 1 : 0]?.code ?? '';
  let negated = /Not/.test(verb.name);
  let m = verb.args[0];
  if (!m) return null;
  // Not(BeNil()) is NotTo(BeNil()).
  let inner = chain(m).links[0];
  while (inner && lastName(inner.name) === 'Not' && inner.args[0]) {
    negated = !negated;
    m = inner.args[0];
    inner = chain(m).links[0];
  }
  if (!inner) return null;
  const matcher = lastName(inner.name);
  let strength = GOMEGA_STRENGTH[matcher] ?? 1;
  // NotTo(HaveOccurred()) and Succeed() pin the error to nil; the negation of an exact check only rules one value out.
  if (negated) strength = matcher === 'HaveOccurred' ? 2 : matcher === 'BeNil' || matcher === 'BeEmpty' || matcher === 'BeZero' ? 0 : Math.min(strength, 1) as 0 | 1;
  const args = inner.argText.code;
  const tautology = !negated && /^(Equal|BeEquivalentTo|BeIdenticalTo)$/.test(matcher) && norm(subject) === norm(args) && !!norm(subject);
  return [check(subject, matcher, args, strength, { negated, tautology })];
}

// ------------------------------------------------------------------ conditions

/** Calls in a condition that compare values: `reflect.DeepEqual(a, b)`, `strings.Contains(s, x)`. */
function goPredicate(code: string, mask: string): Check | null {
  const c = chain({ code, mask });
  if (c.links.length !== 1 || c.end < mask.trim().length) return null;
  const { name, args } = c.links[0]!;
  const [a, b] = args;
  if (/^(reflect\.DeepEqual|cmp\.Equal|bytes\.Equal|slices\.Equal|maps\.Equal|proto\.Equal|errors\.Is|assert\.ObjectsAreEqual)$/.test(name) && a && b) return check(b.code, 'equal', a.code, 2, { tautology: norm(a.code) === norm(b.code) });
  if (/^(strings|bytes)\.(Contains|ContainsAny|ContainsRune|HasPrefix|HasSuffix|EqualFold)$/.test(name) && a && b) return check(a.code, lastName(name), b.code, 1);
  if (/^(slices\.Contains|errors\.As)$/.test(name) && a && b) return check(a.code, lastName(name), b.code, 1);
  return null;
}

/** The condition of an `if` head, without `if`, `else if` or an init statement (`if err := f(); err != nil`). */
function condition(head: string, headCode: string): Ex | null {
  const m = /^(?:\}?\s*else\s+)?if\b/.exec(head);
  if (!m) return null;
  let code = headCode.slice(m[0].length);
  let mask = head.slice(m[0].length);
  const parts = splitTop(mask, ';');
  if (parts.length > 1) {
    const [from, to] = parts.at(-1)!;
    code = code.slice(from, to);
    mask = mask.slice(from, to);
  }
  return { code: code.trim(), mask: mask.trim() };
}

// ------------------------------------------------------------------ tables of cases

const TABLE_TYPE = /(?:\[\]\*?[\w.]+|\[\](?:\*?\s*)?struct|map\[[^\]]+\]\*?[\w.]+|map\[[^\]]+\]struct)\s*$/;

/** Each braced row of a table literal (`[]struct{...}{ {...}, {...} }`, `map[string]tc{"a": {...}}`), as a check. */
function tableRows(s: Stmt, src: Source): Check[] {
  const out: Check[] = [];
  s.blocks.forEach((b, i) => {
    const typeHead = TABLE_TYPE.test(b.head) && !/struct\s*$/.test(b.head);
    const afterStruct = i > 0 && b.head === '' && /struct\s*$/.test(s.blocks[i - 1]!.head) && TABLE_TYPE.test(s.blocks[i - 1]!.head);
    if (!typeHead && !afterStruct) return;
    const isMap = /map\[/.test(typeHead ? b.head : s.blocks[i - 1]!.head);
    const inner: Ex = { code: src.code.slice(b.open + 1, b.close), mask: src.mask.slice(b.open + 1, b.close) };
    for (const [from, to] of splitTop(inner.mask)) {
      const row = inner.code.slice(from, to).trim();
      const rowMask = inner.mask.slice(from, to).trim();
      if (!rowMask) continue;
      let name = '';
      let value = rowMask;
      let valueCode = row;
      if (isMap) {
        const colon = splitTop(rowMask, ':')[0];
        if (!colon || colon[1] >= rowMask.length) continue;
        name = row.slice(0, colon[1]).trim();
        value = rowMask.slice(colon[1] + 1).trim();
        valueCode = row.slice(colon[1] + 1).trim();
      }
      // Only rows that are themselves braced literals: `[]int{1, 2}` is data, not cases.
      if (!/^(&?[\w.]*)\{/.test(value) || matching(value, value.indexOf('{')) !== value.length - 1) continue;
      if (!name) {
        const open = value.indexOf('{');
        const first = splitTop(value.slice(open + 1, -1))[0];
        name = first ? valueCode.slice(open + 1 + first[0], open + 1 + first[1]).trim().replace(/^\w+\s*:\s*/, '') : '';
      }
      out.push(check(`case ${name}`, 'case', valueCode, 2));
    }
  });
  return out;
}

// ------------------------------------------------------------------ the reader

const TEST_FUNC = /^func\s+((?:Test|Fuzz)(?![a-z])\w*)\s*\(\s*\w+\s+\*testing\.[TF]\s*\)$/;
const EXAMPLE_FUNC = /^func\s+(Example\w*)\s*\(\s*\)$/;
const SUITE_METHOD = /^func\s+\(\s*\w+\s+\*?(\w+)\s*\)\s+(Test\w*)\s*\(\s*\)$/;
const GINKGO = /^(?:ginkgo\.)?([PFX]?)(Describe|Context|When|It|Specify|DescribeTable)\s*\(/;

/** An example runs only when its body ends with an `// Output:` comment, which is what it checks. */
function exampleOutput(src: Source, b: Block): string | null {
  const body = src.src.slice(b.open + 1, b.close);
  const m = /\/\/\s*(Unordered output|Output):([^]*)$/i.exec(body);
  if (!m) return null;
  return m[2]!.split('\n').map((l) => l.replace(/^\s*\/\/ ?/, '').trimEnd()).join('\n').trim();
}

const reader: Reader = {
  declares(s, at) {
    const b = s.blocks[0];
    if (!b) return [];
    if (!at.test) {
      const t = TEST_FUNC.exec(b.head);
      if (t) return [{ kind: 'test', name: t[1]!, mods: [], body: b }];
      const sm = SUITE_METHOD.exec(b.head);
      if (sm) return [{ kind: 'test', name: `${sm[1]}.${sm[2]}`, mods: [], body: b }];
      const e = EXAMPLE_FUNC.exec(b.head);
      if (e && exampleOutput(at.src, b) !== null) return [{ kind: 'test', name: e[1]!, mods: [], body: b }];
    }
    // `t.Run("name", func(t *testing.T) { ... })` and testify's `s.Run("name", func() { ... })`.
    // Ginkgo containers usually sit in `var _ = Describe(...)`.
    const lead = /^var\s+_\s*=\s*/.exec(s.mask)?.[0].length ?? 0;
    const callMask = s.mask.slice(lead);
    const c = chain({ code: s.code.slice(lead), mask: callMask }).links[0];
    if (at.test && c && /^\w+(\.T\(\))?\.Run$/.test(c.name) && c.args.length === 2 && /^func\b/.test(c.args[1]!.mask)) {
      const name = stringValue(c.args[0]!.code);
      const body = s.blocks.find((x) => /func\s*\([^)]*\)\s*$/.test(x.head) || /^func\b/.test(x.head));
      return name !== null && body ? [{ kind: 'test', name, mods: [], body }] : [];
    }
    const g = GINKGO.exec(callMask);
    if (g && c && c.args.length >= 2) {
      const name = stringValue(c.args[0]!.code) ?? norm(c.args[0]!.code);
      const body = s.blocks.find((x) => /func\s*\([^)]*\)\s*$/.test(x.head));
      if (!body) return [];
      // Decorators such as Pending and Focus can sit between the name and the body.
      const decorators = c.args.slice(1).map((a) => norm(a.code));
      const mods = g[1] === 'F' || decorators.includes('Focus') ? ['only'] : g[1] || decorators.includes('Pending') ? ['skip'] : [];
      const isSuite = /^(Describe|Context|When)$/.test(g[2]!);
      return [{ kind: isSuite ? 'suite' : 'test', name, mods, body }];
    }
    return [];
  },

  checks(s, at) {
    const out: Check[] = [];
    // if cond { t.Error(...) } asserts that cond is false.
    s.blocks.forEach((b) => {
      const cond = condition(b.head, b.headCode);
      if (cond && cond.mask && failsIn(b)) out.push(...conditionChecks(cond.code, cond.mask, true, goPredicate));
    });
    out.push(...tableRows(s, at.src));
    // Assignments such as `ok := assert.Equal(...)` still assert.
    let code = s.code;
    let mask = s.mask;
    const assign = /^[\w\s,.]+:?=(?!=)/.exec(mask);
    if (assign && !/^(if|for|switch|return)\b/.test(mask)) {
      code = code.slice(assign[0].length);
      mask = mask.slice(assign[0].length);
    }
    const c = chain(ex(code.trimStart(), mask.trimStart()));
    const head = c.links[0];
    if (!head) return out;
    const g = gomegaCheck(c);
    if (g) return [...out, ...g];
    // s.Require().X(...) and s.Assert().X(...) in testify suites.
    if (c.links.length >= 2 && /(^|\.)(Require|Assert)$/.test(head.name)) {
      const next = c.links[1]!;
      const t = testifyCheck(lastName(next.name), next.args, 's');
      return t ? [...out, ...t] : out;
    }
    const parts = head.name.split('.');
    // assert.X / require.X, s.X in suites, and `a := assert.New(t); a.X(...)`.
    if (parts.length >= 2 && /^[A-Z]/.test(parts.at(-1)!)) {
      const receiver = parts.slice(0, -1).join('.');
      if (/^(assert|require|s|suite|r|a|is|req|must|ts)$/.test(receiver)) {
        const t = testifyCheck(parts.at(-1)!, head.args, receiver);
        if (t) return [...out, ...t];
      }
    }
    // A checking helper handed the test's t (`expectSuccess(out, err, t)`, `checkOmit(t, out, x)`) does the test's checking.
    if (c.links.length === 1 && parts.length <= 2 && CHECKING_HELPER.test(lastName(head.name))) {
      const args = head.args;
      const ti = args.findIndex((a) => isTestingArg(a.code));
      if (ti === 0 || (ti >= 0 && ti === args.length - 1)) {
        const rest = args.filter((_, i) => i !== ti);
        out.push(check(rest[0]?.code ?? '', `helper:${lastName(head.name)}`, rest.slice(1).map((a) => a.code).join(','), 1));
      }
    }
    return out;
  },

  skip(s) {
    return SKIP.test(s.mask) ? 'skip' : null;
  },

  swallows(s, b) {
    // defer func() { recover() }() turns a panic into a pass.
    if (!/^defer\b/.test(s.mask)) return false;
    const text = [...walk(b.body)].map((x) => x.mask).join('\n');
    return /\brecover\s*\(\s*\)/.test(text) && !b.body.some((x) => [...walk([x])].some((y) => FAILS.test(y.mask)));
  },

  returns(s) {
    if (/^return\b/.test(s.mask)) return true;
    const b = s.blocks[0];
    return !!b && /^if\b/.test(b.head) && !failsIn(b) && b.body.some((x) => /^return\b/.test(x.mask));
  },

  isHelper(s) {
    return /^\w+\s*:?=\s*func\b/.test(s.mask) || /^\w+\.Cleanup\s*\(/.test(s.mask);
  },

  fileMods(src) {
    // A build constraint keeps the file out of a plain `go test`.
    const header = src.src.slice(0, Math.max(0, src.src.search(/^\s*package\s/m)));
    const m = /^\/\/go:build\s+(.+)$/m.exec(header) ?? /^\/\/\s*\+build\s+(.+)$/m.exec(header);
    if (!m) return [];
    return [/^\s*ignore\s*$/.test(m[1]!) ? 'skip' : 'skipIf'];
  },
};

export function analyzeGoTestFile(_file: string, text: string): TestFileModel {
  const src = readSource(text, GO_SYNTAX);
  const model = buildModel(src, reader);
  // Examples: the output comment is the assertion.
  for (const t of model.tests) {
    if (!/^Example/.test(t.name) || t.suitePath.length) continue;
    const stmt = src.body.find((s) => s.line === t.line);
    const b = stmt?.blocks[0];
    const out = b ? exampleOutput(src, b) : null;
    if (out !== null) t.assertions.push({ line: src.lineAt(b!.close), subject: 'output', matcher: 'Output', negated: false, args: norm(out), strength: 2, tautology: false, text: `// Output: ${out.replace(/\s+/g, ' ').slice(0, 180)}` });
  }
  if (!model.suites.some((s) => s.key === FILE_SUITE)) model.suites.unshift({ key: FILE_SUITE, name: FILE_SUITE, suitePath: [], kind: 'suite', line: 1, endLine: src.lineAt(text.length), modifiers: [], assertions: [], bodyHash: '', swallowingTry: [], earlyReturns: [] });
  return model;
}

/** A test file `foo_test.go` tests `foo.go` in the same folder. */
export function goSubjects(testPath: string): string[] {
  return /_test\.go$/.test(testPath) ? [testPath.replace(/_test\.go$/, '.go')] : [];
}

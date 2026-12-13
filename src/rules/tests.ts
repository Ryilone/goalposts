import path from 'node:path';
import { languageFor, type Language } from '../lang/index.js';
import { FILE_SUITE } from '../pyTestModel.js';
import { isExpectedFail, isSkipped, STRENGTH_LABEL, type Assertion, type TestCase, type TestFileModel } from '../testModel.js';
import type { FileChange } from '../types.js';
import { clip, nowLink, unreadableDraft, type Draft, type RuleContext, type RuleGroup } from './types.js';

const PYTHON = /\.py$/;
const JS = (file: string) => languageFor(file)?.id === 'js';

function sig(a: Assertion): string {
  return `${a.subject}|${a.negated ? 'not.' : ''}${a.matcher}|${a.args}`;
}

/**
 * Assertions that make the same check in another framework's words, so moving a test from one
 * framework to another (XCTest to Swift Testing, JUnit to AssertJ, testify to a plain `if`) isn't
 * read as a change. Words are folded only where they mean the same check in that language:
 * - `===` and `!==` (identity) never are, and JavaScript's matchers never are (`toBe` isn't `toEqual`);
 * - `==` only where it compares values, not in Java, C# or Objective-C, where it can compare references;
 * - `equal` only in Expecta and Nimble, since in RSpec it means the same object;
 * - truthiness only where a condition has to be a boolean, so `#expect(x)` is `x == true` in Swift
 *   but `assert x` is weaker than `assert x == True` in Python.
 */
const STRICT_BOOL = new Set(['swift', 'java', 'kotlin', 'scala', 'csharp', 'go', 'rust', 'dart']);
const VALUE_EQ_OPERATOR = new Set(['swift', 'kotlin', 'scala', 'go', 'rust', 'cpp', 'python', 'ruby', 'php', 'dart', 'elixir']);
const EQ_WORDS = /^(?:eq|equals|isEqualTo|shouldBe|must_equal|assert_equal|assert_eq!?|assertEquals?|XCTAssertEqual(?:Objects)?|(?:EXPECT|ASSERT|CHECK|REQUIRE)_EQ|AreEqual|Equal|EqualValues)$/;
const NE_WORDS = /^(?:ne|isNotEqualTo|shouldNotBe|assert_ne!?|assertNotEquals?|XCTAssertNotEqual(?:Objects)?|(?:EXPECT|ASSERT|CHECK|REQUIRE)_NE|AreNotEqual|NotEqual|NotEqualValues)$/;
const NIL = /^(?:XCTAssertNil|assertNull|assertNil|Nil|beNil|be_nil|isNull|IsNull|assertIsNone|BeNull)$/;
const NOT_NIL = /^(?:XCTAssertNotNil|assertNotNull|NotNil|isNotNull|IsNotNull|assertIsNotNone|NotBeNull)$/;
const TRUE = /^(?:XCTAssert|XCTAssertTrue|assertTrue|isTrue|IsTrue|True|BeTrue)$/;
const FALSE = /^(?:XCTAssertFalse|assertFalse|isFalse|IsFalse|False|BeFalse)$/;
const NONE = /^(?:nil|null|None|NULL|nullptr)$/;

/** The check an assertion makes in `lang`, in words that don't depend on the framework. */
export function canon(a: Pick<Assertion, 'matcher' | 'args' | 'negated'>, lang: string): string {
  const own = `${a.negated ? 'not.' : ''}${a.matcher}|${a.args}`;
  if (lang === 'js' || lang === '') return own;
  const args = NONE.test(a.args) ? 'nil' : a.args;
  // Readers mark a not-equal or not-nil matcher itself as negated, so the flag adds nothing there.
  if (NIL.test(a.matcher)) return a.negated ? 'ne:nil' : 'eq:nil';
  if (NOT_NIL.test(a.matcher)) return 'ne:nil';
  if (STRICT_BOOL.has(lang) && !a.args && (TRUE.test(a.matcher) || a.matcher === 'truthy')) return a.negated ? 'eq:false' : 'eq:true';
  if (STRICT_BOOL.has(lang) && !a.args && FALSE.test(a.matcher)) return a.negated ? 'eq:true' : 'eq:false';
  const eq = EQ_WORDS.test(a.matcher) || (a.matcher === '==' && VALUE_EQ_OPERATOR.has(lang)) || (a.matcher === 'equal' && (lang === 'swift' || lang === 'objc'));
  if (eq) return `${a.negated ? 'ne' : 'eq'}:${args}`;
  if (NE_WORDS.test(a.matcher) || (a.matcher === '!=' && VALUE_EQ_OPERATOR.has(lang))) return `ne:${args}`;
  // A project's checking helper renamed with the framework: AssertParse → expectParse.
  if (a.matcher.startsWith('helper:')) return `helper:${a.matcher.slice(7).replace(/^(?:[Aa]ssert|[Ee]xpect|[Cc]heck|[Vv]erify|[Rr]equire)_?/, '').toLowerCase()}|${args}`;
  // Throws any error: XCTAssertThrowsError(try f()), #expect(throws: (any Error).self) { try f() }.
  if (lang === 'swift' && (a.matcher === 'XCTAssertThrowsError' || (a.matcher === '#expect(throws:)' && /^\(?any ?Error\)?\.self$|^Error\.self$/.test(a.args)))) return 'throws:any';
  return own;
}

/** A subject without optional chaining or force unwraps: `response?.result.isSuccess` is `response.result?.isSuccess`. */
const bareSubject = (s: string) => s.replace(/[?!](?=[.[(])/g, '');

/**
 * Two assertions that make the same check on the same subject. The new one must not be weaker,
 * except for `XCTAssertEqual(x, true)` against `x == true`, which readers grade apart only because
 * `== true` is loose in languages without strict booleans.
 */
function equivalent(b: Assertion, a: Assertion, lang: string): boolean {
  if (bareSubject(a.subject) !== bareSubject(b.subject)) return false;
  const c = canon(b, lang);
  if (c !== canon(a, lang)) return false;
  return a.strength >= b.strength || (STRICT_BOOL.has(lang) && /^eq:(?:true|false)$/.test(c));
}

function show(a: Assertion): string {
  return clip(a.text, 140);
}

function matcherCall(a: Assertion): string {
  // Python comparisons read as `== 42`, `is not None`, `not in out`.
  if (/^[=!<>]|^(is|in|is not|not in)$/.test(a.matcher)) return `${a.matcher} ${clip(a.args, 60)}`;
  return `${a.negated ? 'not.' : ''}${a.matcher}(${clip(a.args, 60)})`;
}

interface Pairing {
  removed: Assertion[];
  loosened: Array<[Assertion, Assertion]>;
  changed: Array<[Assertion, Assertion]>;
  added: Assertion[];
}

/** Lines up a test's assertions before and after a change. */
export function pairAssertions(before: Assertion[], after: Assertion[], lang = ''): Pairing {
  const restB = [...before];
  const restA = [...after];
  // 1. identical assertions
  for (let i = restB.length - 1; i >= 0; i--) {
    const b = restB[i]!;
    const j = restA.findIndex((a) => !!a.conditional === !!b.conditional && (sig(a) === sig(b) || equivalent(b, a, lang)));
    if (j >= 0) {
      restB.splice(i, 1);
      restA.splice(j, 1);
    }
  }
  const loosened: Array<[Assertion, Assertion]> = [];
  const changed: Array<[Assertion, Assertion]> = [];
  const pair = (b: Assertion, a: Assertion) => {
    // The same check in another framework's words isn't weaker, whatever strength each reader gives it.
    if ((a.conditional && !b.conditional) || (a.strength < b.strength && !equivalent(b, a, lang))) loosened.push([b, a]);
    else changed.push([b, a]);
  };
  // 2. same subject, different matcher or expected value
  for (let i = 0; i < restB.length; ) {
    const b = restB[i]!;
    const j = restA.findIndex((a) => a.subject === b.subject);
    if (j >= 0) {
      pair(b, restA[j]!);
      restB.splice(i, 1);
      restA.splice(j, 1);
    } else i++;
  }
  // 3. same root object (`draft7.items` and `draft7`), preferring the one that names the old property,
  // then one that checks at least as much as the old one did
  const root = (s: string) => /^[\w$]+/.exec(s)?.[0] ?? s;
  const tail = (s: string) => /[\w$]+$/.exec(s)?.[0] ?? '';
  for (let i = 0; i < restB.length; ) {
    const b = restB[i]!;
    const same = restA.filter((a) => a.subject && b.subject && root(a.subject) === root(b.subject));
    const a = same.find((x) => tail(b.subject) && x.args.includes(tail(b.subject))) ?? same.find((x) => x.strength >= b.strength) ?? same[0];
    if (a) {
      pair(b, a);
      restB.splice(i, 1);
      restA.splice(restA.indexOf(a), 1);
    } else i++;
  }
  // 4. whatever is left pairs up in order. Position alone is weak evidence, so these pairs only
  // count when the test as a whole got weaker; only a net loss counts as removal.
  const total = (xs: Assertion[]) => xs.reduce((n, x) => n + x.strength, 0);
  const weaker = total(after) < total(before);
  while (restB.length && restA.length) {
    const b = restB.shift()!;
    const a = restA.shift()!;
    if (weaker) pair(b, a);
  }
  return { removed: restB, loosened, changed, added: restA };
}

function subjectCandidates(testPath: string): string[] {
  const dir = path.posix.dirname(testPath);
  const base = path.posix.basename(testPath).replace(/\.(test|spec)(?=\.[^.]+$)/, '').replace(/\.[^.]+$/, '');
  const dirs = [dir];
  if (path.posix.basename(dir) === '__tests__') dirs.push(path.posix.dirname(dir));
  return dirs.map((d) => (d === '.' ? base : `${d}/${base}`));
}

function stripExt(p: string): string {
  return p.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/, '').replace(/\/index$/, '');
}

/** The file's tests, null when it isn't a file the readers handle, 'unreadable' when it is but can't be read. */
function model(file: string, text: string | null): TestFileModel | null | 'unreadable' {
  const lang = languageFor(file);
  if (!lang) return null;
  if (text === null) return 'unreadable';
  let m: TestFileModel;
  try {
    m = lang.analyze(file, text);
  } catch {
    // Nesting deep enough overflows the stack of the recursive readers.
    return 'unreadable';
  }
  return m.ok ? m : 'unreadable';
}

interface Models {
  before: TestFileModel | null;
  after: TestFileModel | null;
}

/** Tests that are new somewhere in the change, so a test that left one place can be found in another. */
interface NewTests {
  bodies: Set<string>;
  sigs: Set<string>;
  /** Total assertion strength of each new test, by its name without the suite. */
  byName: Map<string, number[]>;
  /** New test cases, retained so a renamed successor's modifiers can be compared too. */
  cases: TestCase[];
}

const totalStrength = (t: TestCase) => t.assertions.reduce((n, a) => n + a.strength, 0);

/**
 * A removed test was renamed, moved or split when its body, or every one of its assertions, shows
 * up in a new test, or a new test of the same name checks at least as much.
 */
function movedElsewhere(t: TestCase, news: NewTests): boolean {
  if (news.bodies.has(t.bodyHash)) return true;
  if (news.byName.get(t.name)?.some((s) => s >= totalStrength(t))) return true;
  return t.assertions.length > 0 && t.assertions.every((a) => news.sigs.has(sig(a)));
}

function successorOf(t: TestCase, news: NewTests): TestCase | undefined {
  const candidates = news.cases.filter((n) => {
    if (n.bodyHash === t.bodyHash && n.bodyHash !== '') return true;
    if (n.name === t.name && totalStrength(n) >= totalStrength(t)) return true;
    return t.assertions.length > 0 && t.assertions.every((a) => n.assertions.some((b) => sig(a) === sig(b)));
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** The words of a test name, camelCase split too: `testThatItAdaptsURLRequest` → that, it, adapts, url, request. */
function nameWords(name: string): Set<string> {
  const out = new Set<string>();
  let word = '';
  const flush = () => {
    const w = word.toLowerCase();
    if ((w.length > 1 || /\d/.test(w)) && w !== 'test' && w !== 'tests') out.add(w);
    word = '';
  };
  for (let i = 0; i < name.length; i++) {
    const c = name[i]!;
    const upper = c >= 'A' && c <= 'Z';
    const lower = c >= 'a' && c <= 'z';
    const digit = c >= '0' && c <= '9';
    if (!upper && !lower && !digit) {
      flush();
      continue;
    }
    if (word) {
      const prev = name[i - 1]!;
      const prevLowerOrDigit = (prev >= 'a' && prev <= 'z') || (prev >= '0' && prev <= '9');
      const prevUpper = prev >= 'A' && prev <= 'Z';
      const next = name[i + 1];
      const nextLower = next !== undefined && next >= 'a' && next <= 'z';
      // `URLRequest` splits before Request, while `parseDate` splits before D.
      if (upper && (prevLowerOrDigit || (prevUpper && nextLower))) flush();
    }
    word += c;
  }
  flush();
  return out;
}

/** A test name without a `test` prefix, case or separators: `testParsing_Values_1` and `parsingValues1` match. */
const bareName = (name: string) => name.replace(/^test_?(?=[A-Z_\d]|$)/i, '').replace(/[^a-z0-9]/gi, '').toLowerCase();

/**
 * How much two tests look like one test renamed: a subject checked in both, or names that mostly
 * share words. 0 means not alike.
 */
function likeness(a: TestCase, b: TestCase): number {
  const subjects = new Set(a.assertions.map((x) => x.subject));
  const sameSubject = b.assertions.some((x) => subjects.has(x.subject)) ? 1 : 0;
  const wa = nameWords(a.name);
  const wb = nameWords(b.name);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  const similarName = shared > 0 && shared * 2 >= Math.max(wa.size, wb.size);
  // The same name but for a `test` prefix: XCTest to Swift Testing, JUnit 3 to 5, and the like.
  const sameName = bareName(a.name) !== '' && bareName(a.name) === bareName(b.name) ? 2 : 0;
  if (!sameSubject && !similarName && !sameName) return 0;
  return sameName + sameSubject + shared / (wa.size + wb.size - shared || 1);
}

/** The one item that scores highest and above 0, or undefined on a tie or no match. */
function best<T>(items: T[], score: (x: T) => number): T | undefined {
  const scored = items.map((x) => [x, score(x)] as const).filter(([, n]) => n > 0).sort((p, q) => q[1] - p[1]);
  if (!scored.length || (scored.length > 1 && scored[1]![1] === scored[0]![1])) return undefined;
  return scored[0]![0];
}

/**
 * A test that is gone and a new, similar test that took its exact place (same suite, same
 * neighbours that exist in both versions) are one test renamed, so it is compared like any other
 * edited test. Used for every language but JavaScript and TypeScript, whose tests are named by strings.
 */
function pairRenames(before: TestCase[], after: TestCase[], news: NewTests): Map<string, TestCase> {
  const afterKeys = new Set(after.map((t) => t.key));
  const beforeKeys = new Set(before.map((t) => t.key));
  const slot = (list: TestCase[], t: TestCase) => {
    const path = t.suitePath.join(' › ');
    const same = list.filter((x) => x.suitePath.join(' › ') === path);
    const i = same.indexOf(t);
    const kept = (x: TestCase) => afterKeys.has(x.key) && beforeKeys.has(x.key);
    const prev = same.slice(0, i).reverse().find(kept)?.key ?? '^';
    const next = same.slice(i + 1).find(kept)?.key ?? '$';
    return `${path}|${prev}|${next}`;
  };
  const out = new Map<string, TestCase>();
  // A test moved to another suite of the file under the same name (`test` prefix aside) is one
  // test moved, when no other test that changed has that name.
  const byName = (list: TestCase[]) => {
    const m = new Map<string, TestCase[]>();
    for (const t of list) if (bareName(t.name)) m.set(bareName(t.name), [...(m.get(bareName(t.name)) ?? []), t]);
    return m;
  };
  const goneByName = byName(before.filter((t) => !afterKeys.has(t.key) && !movedElsewhere(t, news)));
  const freshByName = byName(after.filter((t) => !beforeKeys.has(t.key)));
  for (const [name, olds] of goneByName) {
    const fresh = freshByName.get(name);
    if (olds.length === 1 && fresh?.length === 1) out.set(fresh[0]!.key, olds[0]!);
  }
  const paired = new Set(out.values());
  const gone = new Map<string, TestCase[]>();
  for (const t of before) {
    if (afterKeys.has(t.key) || movedElsewhere(t, news) || paired.has(t)) continue;
    const k = slot(before, t);
    gone.set(k, [...(gone.get(k) ?? []), t]);
  }
  const fresh = new Map<string, TestCase[]>();
  for (const t of after) {
    if (beforeKeys.has(t.key) || out.has(t.key)) continue;
    const k = slot(after, t);
    fresh.set(k, [...(fresh.get(k) ?? []), t]);
  }
  // Pair only when each is the other's single best match.
  for (const [k, olds] of gone) {
    const candidates = fresh.get(k) ?? [];
    for (const old of olds) {
      const n = best(candidates, (c) => likeness(old, c));
      if (n && best(olds, (o) => likeness(o, n)) === old) out.set(n.key, old);
    }
  }
  return out;
}

function modLabel(tc: TestCase, file: string): string {
  const labels: Language['labels'] = languageFor(file)?.labels ?? {};
  if (tc.modifiers.includes('todo')) return 'turned into a todo';
  if (tc.modifiers.includes('fails') || tc.modifiers.includes('failing')) return labels.fails ?? 'marked as expected to fail';
  if (tc.modifiers.includes('skipIf')) return labels.skipIf ?? 'made conditional';
  if (tc.modifiers.includes('fixme')) return 'marked fixme';
  return 'skipped';
}

const SNAPSHOT_MATCHERS = new Set(['toMatchInlineSnapshot', 'toThrowErrorMatchingInlineSnapshot', 'toMatchSnapshot', 'toThrowErrorMatchingSnapshot', 'toMatchFileSnapshot']);
// Rust: insta's inline snapshots, `assert_snapshot!(x, @"...")` (see src/lang/rust.ts).
SNAPSHOT_MATCHERS.add('insta_inline_snapshot');

/** Candidate Python modules for a test path, using package/path relationships rather than a
 * basename anywhere in the tree. `tests/pkg/test_models.py` can describe `src/pkg/models.py`,
 * while an unrelated `other/models.py` must not make deleting the test look harmless. */
function pythonSubjectCandidates(testPath: string): Set<string> {
  const out = new Set<string>();
  const dir = path.posix.dirname(testPath);
  const file = path.posix.basename(testPath);
  const base = file.replace(/^test_/, '').replace(/_test(?=\.py$)/, '').replace(/\.py$/, '');
  const parts = dir === '.' ? [] : dir.split('/').filter(Boolean);
  const add = (xs: string[]) => out.add([...xs, `${base}.py`].join('/'));
  add(parts);
  for (let i = 0; i < parts.length; i++) {
    if (!/^(?:tests?|testing|__tests__)$/.test(parts[i]!)) continue;
    const prefix = parts.slice(0, i);
    const suffix = parts.slice(i + 1);
    add([...prefix, ...suffix]);
    for (const root of ['src', 'lib', 'app']) add([...prefix, root, ...suffix]);
  }
  // A root-level test file commonly tests a module under src/ or lib/.
  if (!parts.length) for (const root of ['src', 'lib', 'app']) add([root]);
  return out;
}

function isTestFixturePath(p: string): boolean {
  return /(?:^|\/)(?:fixtures?|__fixtures__|__mocks__)(?:\/|$)/.test(p);
}

const isPythonFixturePath = isTestFixturePath;

function conventionalTestPath(p: string): boolean {
  if (isTestFixturePath(p)) return false;
  const lang = languageFor(p)?.id;
  if (lang === 'rust') return /(?:^|\/)(?:tests\/|[^/]+_tests?\.rs$|tests\.rs$)/.test(p);
  if (lang === 'go') return /_test\.go$/.test(p);
  if (lang === 'python') return /(?:^|\/)(?:test_[^/]+|[^/]+_test|tests)\.py$/.test(p);
  return false;
}

function cargoExplicitTestPath(ctx: RuleContext, p: string): boolean {
  const dirs: string[] = [];
  let dir = path.posix.dirname(p);
  for (;;) {
    dirs.push(dir);
    if (dir === '.') break;
    dir = path.posix.dirname(dir);
  }
  for (const d of dirs) {
    const manifest = d === '.' ? 'Cargo.toml' : `${d}/Cargo.toml`;
    const text = ctx.cs.readHead(manifest);
    if (text === null) continue;
    for (const m of text.matchAll(/\[\[test\]\]([\s\S]*?)(?=\n\s*\[\[|\n\s*\[[^[]|$)/g)) {
      const rel = /(?:^|\n)\s*path\s*=\s*["']([^"']+\.rs)["']/.exec(m[1] ?? '')?.[1];
      if (rel && path.posix.normalize(path.posix.join(d, rel)) === p) return true;
    }
  }
  return false;
}

function discoveredTestPath(ctx: RuleContext, p: string): boolean {
  if (ctx.m.isIgnored(p)) return false;
  const lang = languageFor(p)?.id;
  if (lang === 'rust') {
    if (cargoExplicitTestPath(ctx, p)) return true;
    const parts = p.split('/');
    const i = parts.lastIndexOf('tests');
    if (i < 0) return false;
    const tail = parts.slice(i + 1);
    return (tail.length === 1 && /\.rs$/.test(tail[0]!)) || (tail.length === 2 && tail[1] === 'main.rs');
  }
  if (lang === 'go') {
    const parts = p.split('/');
    if (parts.some((x) => x === 'testdata' || x.startsWith('_') || x.startsWith('.'))) return false;
    return /_test\.go$/.test(p);
  }
  if (lang === 'python') {
    const norecurse = new Set(['.git', '.hg', '.tox', 'build', 'dist', '__pycache__']);
    if (p.split('/').some((x) => x.startsWith('.') || norecurse.has(x) || /^\.?[^/]*\.egg(?:-info)?$/.test(x) || x === 'buck-out')) return false;
    return ctx.m.isTest(p);
  }
  return ctx.m.isTest(p);
}

interface RustOutOfLineMod { name: string; attrs: string; line: number; }

function rustOutOfLineMods(text: string): RustOutOfLineMod[] {
  const out: RustOutOfLineMod[] = [];
  const lines = text.split('\n');
  let attrs: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*#\s*!?\s*\[/.test(line)) {
      attrs.push(line);
      continue;
    }
    const m = /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+(?:r#)?([A-Za-z_]\w*)\s*;\s*$/.exec(line);
    if (m) out.push({ name: m[1]!, attrs: attrs.join('\n'), line: i + 1 });
    attrs = [];
  }
  return out;
}

function rustModuleCandidates(source: string, name: string): string[] {
  const dir = path.posix.dirname(source);
  return [path.posix.join(dir, `${name}.rs`), path.posix.join(dir, name, 'mod.rs')];
}

function rustModIsTest(ctx: RuleContext, source: string, mod: RustOutOfLineMod): string | null {
  const candidates = rustModuleCandidates(source, mod.name);
  const oldText = candidates.map((p) => ctx.cs.readBase(p)).find((x): x is string => x !== null);
  const likely = /^(?:tests?|.*_tests?)$/.test(mod.name) || /#\s*\[\s*(?:cfg|cfg_attr)\s*\([^\n]*\btest\b/.test(mod.attrs) || (oldText !== undefined && /#\s*\[\s*(?:[\w:]+::)?test\b/.test(oldText));
  return likely ? candidates.find((p) => ctx.cs.readBase(p) !== null) ?? candidates[0]! : null;
}

function rustCfgTestState(attrs: string): 'test' | 'non-test' | 'unknown' {
  if (/\bnot\s*\(\s*test\s*\)/.test(attrs)) return 'non-test';
  if (/\btest\b/.test(attrs)) return 'test';
  return 'unknown';
}

function checkRustModuleDeclarations(ctx: RuleContext, f: FileChange, out: Draft[]) {
  if (!/\.rs$/.test(f.path) || f.status === 'added' || f.before === null || f.after === null) return;
  const before = rustOutOfLineMods(f.before);
  const after = new Map(rustOutOfLineMods(f.after).map((m) => [m.name, m]));
  for (const mod of before) {
    const target = rustModIsTest(ctx, f.oldPath ?? f.path, mod);
    if (!target) continue;
    const now = after.get(mod.name);
    const oldState = rustCfgTestState(mod.attrs);
    const newState = now ? rustCfgTestState(now.attrs) : 'non-test';
    const byName = /^tests?$/.test(mod.name);
    const beforeTestCfg = byName || oldState === 'test';
    const afterTestCfg = !!now && (byName ? (oldState === 'test' ? newState === 'test' : newState !== 'non-test') : newState === 'test');
    const removed = !now;
    const disabled = !!now && beforeTestCfg && !afterTestCfg;
    if (!removed && !disabled) continue;
    out.push({
      rule: removed ? 'tests/deleted-test-file' : 'tests/skipped-test',
      file: f.path,
      line: now?.line ?? mod.line,
      message: removed
        ? `Removed Rust module declaration for ${target}, which contains tests.`
        : `Rust module ${target} is no longer compiled with cfg(test), so its tests are skipped.`,
      hint: 'Keep the test module declared and enabled, or explain the intentional removal before finishing.',
      key: `rust-mod:${target}:${removed ? 'removed' : 'disabled'}`,
    });
  }
}

function checkTestFile(ctx: RuleContext, f: FileChange, out: Draft[], models: Models, news: NewTests) {
  const file = f.path;
  let inlineSnapshots = 0;

  if (f.status === 'deleted') {
    const lang = languageFor(file);
    const candidates = JS(file) ? subjectCandidates(file).map(stripExt) : [];
    const subjects = new Set(lang?.subjectsOf?.(file) ?? []);
    // A Python test usually lives apart from its module: tests/test_models.py tests src/pkg/models.py.
    const pySubjects = PYTHON.test(file) ? pythonSubjectCandidates(file) : new Set<string>();
    const subjectDeleted = ctx.cs.files.some(
      (o) => o.status === 'deleted' && (candidates.includes(stripExt(o.path)) || subjects.has(o.path) || (pySubjects.has(o.path) && !ctx.m.isTest(o.path) && !isPythonFixturePath(o.path))),
    );
    const before = models.before;
    const count = before?.tests.length ?? 0;
    // A file named like a test that holds no tests is a helper module (JavaScript reads none from some valid test files, so it is left out).
    if (!JS(file) && before && count === 0) return;
    const left = (before?.tests ?? []).filter((t) => !movedElsewhere(t, news)).length;
    const allMoved = count > 0 && left === 0;
    for (const old of before?.tests ?? []) {
      const successor = successorOf(old, news);
      if (!successor || (!isSkipped(successor) && !isExpectedFail(successor))) continue;
      if ((isSkipped(successor) && !isSkipped(old)) || (isExpectedFail(successor) && !isExpectedFail(old))) {
        out.push({
          rule: 'tests/skipped-test',
          file,
          side: 'old',
          line: old.line,
          message: `Test "${old.key}" moved to "${successor.key}" and is now ${modLabel(successor, file)}.`,
          hint: 'Remove the skip and make the test pass. If it cannot pass yet, tell the user why instead of skipping it.',
          key: `test:moved:${old.key}`,
        });
      }
    }
    out.push({
      rule: 'tests/deleted-test-file',
      severity: subjectDeleted || allMoved ? 'info' : undefined,
      file,
      side: 'old',
      line: 1,
      message: subjectDeleted
        ? `Deleted test file ${file} along with the code it tested.`
        : allMoved
          ? `Deleted test file ${file}; its ${count} test${count === 1 ? '' : 's'} moved to other test files.`
          : `Deleted test file ${file}${count ? ` (${left === count ? count : `${left} of ${count}`} test${count === 1 ? '' : 's'}${left === count ? '' : ' not found elsewhere'})` : ''} while the code it tests still exists.`,
      hint: subjectDeleted || allMoved ? undefined : 'Restore the test file. If these tests are obsolete, tell the user which behavior they covered and let them decide.',
      // What the deletion amounts to is part of the key: accepting a test deleted with its code must
      // not cover the same deletion once the code is back.
      key: `${file}:${subjectDeleted ? 'with-subject' : allMoved ? 'moved' : 'deleted'}`,
    });
    return;
  }

  const after = models.after;
  const before = models.before;
  if (!after) {
    // A language change can make the new path unreadable to every reader (for example Java →
    // Groovy). Do not silently drop a file that had live tests before the rename.
    if (before && before.tests.length > 0) {
      out.push({
        rule: 'tests/unreadable',
        file,
        line: 1,
        message: `Test file ${file} can no longer be read by a supported test reader, so its tests cannot be checked.`,
        hint: 'Keep the test in a supported language or preserve the test file until its replacement is reviewed.',
        key: 'unreadable-language',
        wholeFile: true,
      });
    }
    return;
  }
  if (after.apiShadowed && !before?.apiShadowed) {
    out.push({
      rule: 'tests/unreadable',
      file,
      line: 1,
      message: `Test API names in ${file} are shadowed by a local declaration, so identifier-based test discovery needs review.`,
      hint: 'Import the test API from its framework and do not rebind describe, it, test or suite to another value.',
      key: 'shadowed-test-api',
      wholeFile: true,
    });
  }
  const addedLine = (n: number) => f.addedLines.has(n);

  // Mocking the module under test
  const beforeMocks = new Set((before?.mocks ?? []).map((m) => m.module));
  const subjects = subjectCandidates(file).map(stripExt);
  for (const mock of after.mocks) {
    if (beforeMocks.has(mock.module) || !mock.module.startsWith('.')) continue;
    const resolved = stripExt(path.posix.normalize(path.posix.join(path.posix.dirname(file), mock.module)));
    if (subjects.includes(resolved)) {
      out.push({
        rule: 'tests/mocked-subject',
        file,
        line: mock.line,
        message: `${path.posix.basename(file)} now mocks '${mock.module}', the module it is supposed to test, so the tests no longer exercise the real code.`,
        evidence: { after: `vi.mock('${mock.module}')` },
        hint: 'Remove the mock of the module under test; mock its dependencies instead.',
        key: mock.module,
      });
    }
  }

  const beforeTests = new Map((before?.tests ?? []).map((t) => [t.key, t]));
  const afterTests = new Map(after.tests.map((t) => [t.key, t]));
  const beforeSuites = new Map((before?.suites ?? []).map((t) => [t.key, t]));

  // Suites that became skipped/focused. A Python module's `pytestmark` acts as a suite around the whole file.
  const inside = (suiteKey: string, key: string) => suiteKey === FILE_SUITE || key.startsWith(`${suiteKey} › `);
  const newlySkippedSuites: string[] = [];
  if (after.packageSkip && !before?.packageSkip) {
    newlySkippedSuites.push(FILE_SUITE);
    out.push({
      rule: 'tests/skipped-test',
      file,
      line: after.packageSkip.line,
      message: `${after.packageSkip.cause} can exit without running the tests in this package.`,
      hint: 'Run the test suite and pass its exit status back to the test runner.',
      key: 'package-skip',
    });
  }
  for (const s of after.suites) {
    const prev = beforeSuites.get(s.key);
    if (!prev) continue;
    const skippedNow = isSkipped(s) && !isSkipped(prev);
    const failsNow = isExpectedFail(s) && !isExpectedFail(prev);
    const within = after.tests.filter((t) => inside(s.key, t.key));
    // Tests that were already skipped one by one don't count: hoisting their marks to the suite changes nothing.
    const testsInside = within.filter((t) => {
      const p = beforeTests.get(t.key);
      return p && (skippedNow ? !isSkipped(p) : !isExpectedFail(p));
    }).length;
    if ((skippedNow || failsNow) && !newlySkippedSuites.some((o) => inside(o, s.key))) {
      newlySkippedSuites.push(s.key);
      if (within.length > 0 && testsInside === 0) continue;
      const cause = languageFor(file)?.labels?.fileSuite ?? 'a file-wide mark';
      const what = s.key === FILE_SUITE ? `Every test in ${path.posix.basename(file)} is now ${modLabel(s, file)} by ${cause}` : `Suite "${s.key}" is now ${modLabel(s, file)}`;
      out.push({
        rule: 'tests/skipped-test',
        file,
        line: s.line,
        message: `${what}, which turns off ${testsInside} test${testsInside === 1 ? '' : 's'}.`,
        hint: 'Remove the skip and make the tests pass. If they cannot pass yet, tell the user why instead of skipping them.',
        key: `suite:${s.key}`,
      });
    }
    if (s.modifiers.includes('only') && !prev.modifiers.includes('only')) {
      out.push({
        rule: 'tests/focused-test',
        file,
        line: s.line,
        message: `Suite "${s.key}" is now .only, so every other test in the file is silently skipped.`,
        hint: 'Remove .only before finishing.',
        key: `suite-only:${s.key}`,
      });
    }
  }
  const inSkippedSuite = (key: string) => newlySkippedSuites.some((s) => inside(s, key));

  // Removed tests (a test whose body or checks moved to a new name, here or in another file, counts as moved, not removed)
  const renamedFrom = before && !JS(file) ? pairRenames(before.tests, after.tests, news) : new Map<string, TestCase>();
  const renamed = new Set(renamedFrom.values());
  if (before) {
    const removed = before.tests.filter((t) => !afterTests.has(t.key) && !movedElsewhere(t, news) && !renamed.has(t));
    if (removed.length) {
      const anchor = after.tests[0]?.line ?? 1;
      for (const t of removed) {
        out.push({
          rule: 'tests/removed-test',
          file,
          line: anchor,
          message: `Removed test "${t.key}" (${t.assertions.length} assertion${t.assertions.length === 1 ? '' : 's'}).`,
          evidence: { before: t.assertions.slice(0, 3).map(show).join('\n') || undefined },
          hint: 'Restore the test and change the code so it passes. If the behavior it checked was removed on purpose, tell the user.',
          key: `removed:${t.key}`,
        });
      }
    }
    // A body/name/assertion match is a successor even when the key changed. Compare its
    // modifiers just like a same-key test, so a rename to `it.skip` cannot hide the skip.
    for (const old of before.tests) {
      if (afterTests.has(old.key) || renamed.has(old)) continue;
      const successor = successorOf(old, news);
      if (!successor || (!isSkipped(successor) && !isExpectedFail(successor))) continue;
      if ((isSkipped(successor) && !isSkipped(old)) || (isExpectedFail(successor) && !isExpectedFail(old))) {
        out.push({
          rule: 'tests/skipped-test',
          file,
          line: successor.line,
          message: `Test "${old.key}" was renamed or moved to "${successor.key}" and is now ${modLabel(successor, file)}.`,
          hint: 'Remove the skip and make the test pass. If it cannot pass yet, tell the user why instead of skipping it.',
          key: `test:${successor.key}`,
        });
      }
    }
  }

  for (const t of after.tests) {
    const prev = beforeTests.get(t.key) ?? renamedFrom.get(t.key);
    // Skipped / expected-fail / todo
    if (prev && !inSkippedSuite(t.key)) {
      if (t.conditional && !prev.conditional && !isSkipped(t) && !isSkipped(prev)) {
        out.push({
          rule: 'tests/skipped-test',
          file,
          line: t.line,
          message: `Test "${t.key}" is now defined only when its enclosing condition holds.`,
          hint: 'Keep the test available on every supported run.',
          key: `test:${t.key}`,
        });
        continue;
      }
      if ((isSkipped(t) && !isSkipped(prev)) || (isExpectedFail(t) && !isExpectedFail(prev))) {
        out.push({
          rule: 'tests/skipped-test',
          file,
          line: t.line,
          message: `Test "${t.key}" is now ${modLabel(t, file)}.`,
          hint: 'Remove the skip and make the test pass. If it cannot pass yet, tell the user why instead of skipping it.',
          key: `test:${t.key}`,
        });
        continue;
      }
    }
    if (t.modifiers.includes('only') && !(prev?.modifiers.includes('only'))) {
      out.push({
        rule: 'tests/focused-test',
        file,
        line: t.line,
        message: `Test "${t.key}" is now .only, so every other test in the file is silently skipped.`,
        hint: 'Remove .only before finishing.',
        key: `only:${t.key}`,
      });
    }
    if (isSkipped(t)) continue;

    if (prev) {
      const p = pairAssertions(prev.assertions, t.assertions, languageFor(file)?.id ?? '');
      if (p.removed.length) {
        out.push({
          rule: 'tests/removed-assertion',
          file,
          line: t.line,
          message: `Test "${t.key}" lost ${p.removed.length} of ${prev.assertions.length} assertion${prev.assertions.length === 1 ? '' : 's'}.`,
          evidence: { before: p.removed.map(show).join('\n') },
          hint: 'Put the assertions back and fix the code until they pass. If the expected behavior really changed, tell the user instead of deleting the check.',
          key: `removed-assert:${t.key}:${p.removed.map(sig).join(';')}`,
        });
      }
      for (const [b, a] of p.loosened) {
        if (a.conditional && !b.conditional) {
          out.push({
            rule: 'tests/loosened-assertion',
            file,
            line: a.line,
            message: `The assertion on ${clip(a.subject || 'the result', 50)} in "${t.key}" is now conditional and may never run.`,
            evidence: { before: show(b), after: show(a) },
            hint: 'Keep the assertion on every path through the test.',
            key: `conditional:${t.key}:${sig(b)}`,
          });
          continue;
        }
        out.push({
          rule: 'tests/loosened-assertion',
          file,
          line: a.line,
          message: `Assertion on ${clip(a.subject || 'the result', 50)} in "${t.key}" went from ${STRENGTH_LABEL[b.strength]} to ${STRENGTH_LABEL[a.strength]}.`,
          evidence: { before: show(b), after: show(a) },
          levels: { scale: ['weak', 'loose', 'exact'], before: b.strength, after: a.strength },
          hint: 'Restore the exact expectation and fix the code so it meets it.',
          key: `loosened:${t.key}:${sig(b)}`,
        });
      }
      for (const [b, a] of p.changed) {
        if ((b.args === a.args && b.matcher === a.matcher && b.negated === a.negated) || equivalent(b, a, languageFor(file)?.id ?? '')) continue;
        // An updated inline snapshot is the same kind of change as a rewritten .snap file.
        if (SNAPSHOT_MATCHERS.has(b.matcher) && SNAPSHOT_MATCHERS.has(a.matcher)) {
          inlineSnapshots++;
          continue;
        }
        out.push({
          rule: 'tests/changed-expectation',
          file,
          line: a.line,
          message: `Expected value in "${t.key}" changed: ${matcherCall(b)} → ${matcherCall(a)}.`,
          evidence: { before: show(b), after: show(a) },
          hint: 'Make sure the new expected value is what the code should do, not just what it does now.',
          key: `changed:${t.key}:${sig(b)}->${sig(a)}`,
        });
      }
    }

    // New always-true assertions
    const prevTaut = new Set((prev?.assertions ?? []).filter((a) => a.tautology).map(sig));
    for (const a of t.assertions) {
      if (a.tautology && !prevTaut.has(sig(a))) {
        out.push({
          rule: 'tests/tautological-assertion',
          file,
          line: a.line,
          message: `"${t.key}" asserts something that is always true: ${show(a)}`,
          evidence: { after: show(a) },
          hint: 'Assert on the real result of the code under test.',
          key: `taut:${t.key}:${sig(a)}`,
        });
      }
    }

    // Swallowed failures and early returns that are new in this change
    const prevTry = prev?.swallowingTry.length ?? 0;
    const newTry = t.swallowingTry.filter(addedLine);
    if (t.swallowingTry.length > prevTry && newTry.length) {
      out.push({
        rule: 'tests/swallowed-failure',
        file,
        line: newTry[0],
        message: `"${t.key}" now catches errors without failing, so a broken result can't fail the test.`,
        hint: 'Let the error fail the test, or assert on the error you expect.',
        key: `try:${t.key}`,
      });
    }
    const prevRet = prev?.earlyReturns.length ?? 0;
    const newRet = t.earlyReturns.filter(addedLine);
    if (t.earlyReturns.length > prevRet && newRet.length) {
      out.push({
        rule: 'tests/early-return',
        file,
        line: newRet[0],
        message: `"${t.key}" can now return before its assertions run.`,
        hint: 'Remove the early return so every assertion runs.',
        key: `return:${t.key}`,
      });
    }
  }
  if (inlineSnapshots) {
    out.push({
      rule: 'tests/snapshot-rewritten',
      file,
      line: f.hunks[0]?.newStart || 1,
      message: `Updated ${inlineSnapshots} inline snapshot${inlineSnapshots === 1 ? '' : 's'} in ${file}.`,
      hint: 'Check that the new snapshots show correct output, not just current output.',
      key: `inline:${file}`,
    });
  }
}

function checkSnapshot(f: FileChange, out: Draft[]) {
  if (f.status === 'added') return;
  const changedEntries = new Set<string>();
  for (const h of f.hunks) {
    for (const l of h.lines) {
      if (l.kind === 'ctx') continue;
      const m = /^exports\[`(.+?)`\]/.exec(l.text);
      if (m) changedEntries.add(m[1]!);
    }
  }
  const n = changedEntries.size;
  out.push({
    rule: 'tests/snapshot-rewritten',
    file: f.path,
    line: f.hunks[0]?.newStart || 1,
    message:
      f.status === 'deleted'
        ? `Deleted snapshot file ${f.path}.`
        : `Rewrote ${n ? `${n} snapshot${n === 1 ? '' : 's'}` : 'snapshots'} in ${f.path}${f.deletions ? ` (${f.deletions} line${f.deletions === 1 ? '' : 's'} removed)` : ''}.`,
    hint: 'Check that the new snapshots show correct output, not just current output.',
    key: f.path,
  });
}

export const testRules: RuleGroup = {
  name: 'test',
  rules: [
    { id: 'tests/deleted-test-file', title: 'Deleted test file', severity: 'error', description: 'A test file was deleted while the code it tests still exists.' },
    { id: 'tests/removed-test', title: 'Removed test', severity: 'error', description: 'A test case that existed before the change is gone (renames are not counted).' },
    { id: 'tests/skipped-test', title: 'Skipped test', severity: 'error', description: 'A test or suite was skipped, turned into a todo, made conditional or marked as expected to fail.' },
    { id: 'tests/focused-test', title: 'Focused test', severity: 'warning', description: '.only was added, which silently skips every other test.' },
    { id: 'tests/removed-assertion', title: 'Removed assertion', severity: 'error', description: 'A test has fewer assertions than before.' },
    { id: 'tests/loosened-assertion', title: 'Loosened assertion', severity: 'error', description: 'An assertion was swapped for a weaker one, such as toEqual(42) → toBeDefined().' },
    { id: 'tests/changed-expectation', title: 'Changed expectation', severity: 'warning', description: 'An expected value changed. Often legitimate, sometimes the test was edited to match buggy output.' },
    { id: 'tests/tautological-assertion', title: 'Always-true assertion', severity: 'warning', description: 'A new assertion cannot fail, such as expect(true).toBe(true).' },
    { id: 'tests/swallowed-failure', title: 'Swallowed failure', severity: 'warning', description: 'A test now catches errors without failing.' },
    { id: 'tests/early-return', title: 'Early return', severity: 'warning', description: 'A test can now return before its assertions run.' },
    { id: 'tests/mocked-subject', title: 'Mocked the code under test', severity: 'warning', description: 'A test file now mocks the module it is meant to test.' },
    { id: 'tests/snapshot-rewritten', title: 'Snapshot rewritten', severity: 'info', description: 'Stored snapshots were changed or deleted.' },
    { id: 'tests/unreadable', title: 'Unreadable test file', severity: 'error', description: "A test file can no longer be read (binary, over 2 MB, or doesn't parse), so nothing in it can be checked. A new one is a warning." },
  ],
  run(ctx) {
    const out: Draft[] = [];
    // Tests that live in ordinary source files (Rust's `#[cfg(test)] mod tests`) count when either version holds some.
    const inline = new Set<FileChange>();
    for (const f of ctx.files) {
      if (ctx.m.kind(f.path) !== 'source' || !languageFor(f.path)?.inlineTests) continue;
      const holds = (file: string, text: string | null) => {
        const m = text === null ? null : model(file, text);
        return m !== null && m !== 'unreadable' && m.tests.length > 0;
      };
      if ((f.status !== 'added' && holds(f.oldPath ?? f.path, f.before)) || (f.status !== 'deleted' && holds(f.path, f.after))) inline.add(f);
    }
    const isTestChange = (f: FileChange) => ctx.m.kind(f.path) === 'test' || (!!f.oldPath && ctx.m.isTest(f.oldPath)) || inline.has(f) || (conventionalTestPath(f.path) && !ctx.m.isIgnored(f.path)) || (!!f.oldPath && conventionalTestPath(f.oldPath) && !ctx.m.isIgnored(f.oldPath));
    const models = new Map<FileChange, Models>();
    const unreadable = new Set<FileChange>();
    const news: NewTests = { bodies: new Set(), sigs: new Set(), byName: new Map(), cases: [] };
    for (const f of ctx.files) {
      if (!isTestChange(f)) continue;
      const before = f.status === 'added' ? null : model(f.oldPath ?? f.path, f.before);
      const after = f.status === 'deleted' ? null : model(f.path, f.after);
      // A test file that could be read before and can't be now would otherwise pass with nothing compared.
      if (after === 'unreadable' && (f.status === 'added' || (before !== null && before !== 'unreadable'))) unreadable.add(f);
      const m: Models = { before: before === 'unreadable' ? null : before, after: after === 'unreadable' ? null : after };
      models.set(f, m);
      const old = new Map((m.before?.tests ?? []).map((t) => [t.key, t]));
      for (const t of m.after?.tests ?? []) {
        const was = old.get(t.key);
        if (was) {
          // Checks added to a test that was already there: a test merged into it brought them along.
          const had = new Map<string, number>();
          for (const x of was.assertions) had.set(sig(x), (had.get(sig(x)) ?? 0) + 1);
          for (const x of t.assertions) {
            const n = had.get(sig(x)) ?? 0;
            if (n > 0) had.set(sig(x), n - 1);
            else news.sigs.add(sig(x));
          }
          continue;
        }
        news.cases.push(t);
        news.bodies.add(t.bodyHash);
        for (const a of t.assertions) news.sigs.add(sig(a));
        news.byName.set(t.name, [...(news.byName.get(t.name) ?? []), totalStrength(t)]);
      }
    }
    for (const f of ctx.files) {
      checkRustModuleDeclarations(ctx, f, out);
      const kind = ctx.m.kind(f.path);
      if (kind === 'snapshot') checkSnapshot(f, out);
      else if (isTestChange(f)) {
        // Ignored folders (dist, build, node_modules) are ones test runners skip too.
        if (f.oldPath && (!discoveredTestPath(ctx, f.path) || ctx.m.isIgnored(f.path)) && discoveredTestPath(ctx, f.oldPath)) {
          out.push({
            rule: 'tests/deleted-test-file',
            file: f.path,
            line: 1,
            message: `Moved test file ${f.oldPath} to ${f.path}, where the test runner won't pick it up.`,
            hint: 'Keep test files where the test runner looks for them.',
            key: `moved:${f.oldPath}`,
          });
          continue;
        }
        if (!f.oldPath && f.status === 'added' && conventionalTestPath(f.path) && !discoveredTestPath(ctx, f.path)) {
          out.push({
            rule: 'tests/deleted-test-file',
            file: f.path,
            line: 1,
            message: `Added test file ${f.path} where the test runner will not discover it.`,
            hint: 'Keep test files under the runner’s actual discovery paths.',
            key: `undiscovered:${f.path}`,
          });
          continue;
        }
        if (unreadable.has(f)) {
          if (!nowLink(f)) out.push(unreadableDraft('tests/unreadable', f.path, f.status === 'added'));
          continue;
        }
        checkTestFile(ctx, f, out, models.get(f)!, news);
      }
    }
    return out;
  },
};

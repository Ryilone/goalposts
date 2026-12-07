import ts from 'typescript';
import { createHash } from 'node:crypto';

/** 2 = pins an exact value, 1 = constrains it, 0 = barely checks anything. */
export type Strength = 0 | 1 | 2;

export interface Assertion {
  line: number;
  subject: string;
  matcher: string;
  negated: boolean;
  args: string;
  strength: Strength;
  tautology: boolean;
  text: string;
}

export interface TestCase {
  key: string;
  name: string;
  suitePath: string[];
  kind: 'test' | 'suite';
  line: number;
  endLine: number;
  modifiers: string[];
  assertions: Assertion[];
  bodyHash: string;
  /** try/catch whose catch neither rethrows nor asserts. */
  swallowingTry: number[];
  /** Lines of `return` statements directly in the test body before its last assertion. */
  earlyReturns: number[];
}

export interface MockCall {
  module: string;
  line: number;
}

export interface TestFileModel {
  ok: boolean;
  tests: TestCase[];
  suites: TestCase[];
  mocks: MockCall[];
}

const SUITE_NAMES = new Set(['describe', 'context', 'suite']);
const TEST_NAMES = new Set(['it', 'test', 'specify', 'bench']);
const PREFIXED: Record<string, { base: string; mod: string }> = {
  xit: { base: 'it', mod: 'skip' },
  xtest: { base: 'test', mod: 'skip' },
  xdescribe: { base: 'describe', mod: 'skip' },
  xcontext: { base: 'context', mod: 'skip' },
  xspecify: { base: 'specify', mod: 'skip' },
  fit: { base: 'it', mod: 'only' },
  ftest: { base: 'test', mod: 'only' },
  fdescribe: { base: 'describe', mod: 'only' },
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(PREFIXED, null);
const MODIFIERS = new Set(['skip', 'only', 'todo', 'fails', 'concurrent', 'sequential', 'each', 'for', 'skipIf', 'runIf', 'failing', 'fixme', 'slow', 'serial', 'parallel']);

const STRONG = new Set([
  'toBe', 'toEqual', 'toStrictEqual', 'toHaveBeenCalledWith', 'toHaveBeenLastCalledWith', 'toHaveBeenNthCalledWith',
  'toHaveBeenCalledTimes', 'toHaveBeenCalledOnce', 'toHaveBeenCalledExactlyOnceWith', 'toHaveReturnedWith', 'toHaveLastReturnedWith', 'toHaveNthReturnedWith',
  'toHaveLength', 'toMatchObject', 'toMatch', 'toContain', 'toContainEqual', 'toBeCloseTo', 'toMatchInlineSnapshot',
  'toBeNull', 'toBeUndefined', 'toBeNaN', 'toHaveURL', 'toHaveText', 'toHaveValue', 'toHaveCount', 'toHaveTitle', 'toThrowErrorMatchingInlineSnapshot',
  // chai
  'equal', 'equals', 'eq', 'eql', 'members', 'lengthOf', 'property', 'include', 'includes', 'contain', 'contains', 'oneOf', 'closeTo',
  // node:assert / ava / tap
  'strictEqual', 'deepStrictEqual', 'deepEqual', 'is', 'like', 'same', 'strictSame', 'regex',
]);
const MEDIUM = new Set([
  'toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual', 'toBeInstanceOf', 'toBeTypeOf',
  'toMatchSnapshot', 'toMatchFileSnapshot', 'toThrowErrorMatchingSnapshot', 'toBeVisible', 'toBeHidden', 'toBeEnabled', 'toBeDisabled', 'toBeChecked',
  'toHaveAttribute', 'toHaveClass', 'toBeInTheDocument', 'toSatisfy', 'toBeOneOf', 'toBeTrue', 'toBeFalse',
  'true', 'false', 'null', 'undefined', 'NaN', 'a', 'an', 'instanceOf', 'instanceof', 'above', 'below', 'least', 'most', 'within', 'keys', 'empty', 'match', 'matches',
  'notStrictEqual', 'notDeepStrictEqual', 'notDeepEqual', 'notEqual', 'not', 'notSame', 'rejects', 'throws',
]);
const WEAK = new Set(['toBeDefined', 'toBeTruthy', 'toBeFalsy', 'toHaveBeenCalled', 'ok', 'exist', 'truthy', 'falsy', 'pass', 'assert', 'doesNotThrow', 'doesNotReject']);
const THROW_MATCHERS = new Set(['toThrow', 'toThrowError', 'throw', 'throws', 'rejects', 'Throw']);
const NODE_ASSERT_METHODS = new Set([
  'ok', 'equal', 'notEqual', 'strictEqual', 'notStrictEqual', 'deepEqual', 'deepStrictEqual', 'notDeepEqual', 'notDeepStrictEqual',
  'throws', 'rejects', 'doesNotThrow', 'doesNotReject', 'match', 'doesNotMatch', 'fail', 'ifError',
]);
const AVA_METHODS = new Set(['is', 'not', 'deepEqual', 'notDeepEqual', 'like', 'truthy', 'falsy', 'true', 'false', 'throws', 'throwsAsync', 'notThrows', 'notThrowsAsync', 'regex', 'notRegex', 'snapshot', 'pass', 'fail', 'assert', 'same', 'strictSame', 'ok', 'equal', 'match']);

function normalize(text: string): string {
  return text.replace(/\s+/g, '').replace(/;$/, '').replace(/,(?=[)\]}])/g, '');
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function scriptKind(fileName: string): ts.ScriptKind {
  if (/\.tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function parseSource(fileName: string, text: string): ts.SourceFile {
  return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind(fileName));
}

/** Modifiers that take their own arguments and return the test function: `it.each(table)`, `it.skipIf(cond)`. */
const CALL_MODS = new Set(['each', 'for', 'skipIf', 'runIf']);

/**
 * Names along a callee such as `it.skip.each` → ['it', 'skip', 'each'], stepping through the calls of
 * CALL_MODS, so `it.skipIf(c).for(t)` → ['it', 'skipIf', 'for']. Returns null for anything else.
 */
function calleeNames(expr: ts.Expression): string[] | null {
  if (ts.isIdentifier(expr)) return [expr.text];
  if (ts.isPropertyAccessExpression(expr)) {
    const left = calleeNames(expr.expression);
    return left ? [...left, expr.name.text] : null;
  }
  if (ts.isCallExpression(expr)) {
    const inner = calleeNames(expr.expression);
    return inner && CALL_MODS.has(inner.at(-1) ?? '') ? inner : null;
  }
  return null;
}

interface TestCallInfo {
  kind: 'test' | 'suite';
  modifiers: string[];
  nameArg: ts.Expression | undefined;
  callback: ts.FunctionLikeDeclaration | undefined;
}

function classifyTestCall(call: ts.CallExpression): TestCallInfo | null {
  const calleeExpr: ts.Expression = call.expression;
  const extraMods: string[] = [];
  // test.describe('x', fn) in Playwright, test.skip(...), it.each(table)('name', fn), it.skipIf(c).for(t)('name', fn)
  const names = calleeNames(calleeExpr);
  if (!names || names.length === 0) return null;
  // `it.each(table)` and `it.skipIf(cond)` only build a test function: the call after them names the test.
  if (!ts.isCallExpression(calleeExpr) && CALL_MODS.has(names.at(-1) ?? '')) return null;
  let [head, ...rest] = names as [string, ...string[]];
  const prefixed = PREFIXED[head];
  if (prefixed) {
    extraMods.push(prefixed.mod);
    head = prefixed.base;
  }
  let kind: 'test' | 'suite';
  if (SUITE_NAMES.has(head)) kind = 'suite';
  else if (TEST_NAMES.has(head)) kind = 'test';
  else return null;
  // Playwright: test.describe(...), test.describe.skip(...)
  if (head === 'test' && rest[0] === 'describe') {
    kind = 'suite';
    rest = rest.slice(1);
  }
  if (head === 'test' && (rest[0] === 'beforeEach' || rest[0] === 'afterEach' || rest[0] === 'beforeAll' || rest[0] === 'afterAll' || rest[0] === 'use' || rest[0] === 'extend' || rest[0] === 'step' || rest[0] === 'info' || rest[0] === 'setTimeout')) return null;
  if (!rest.every((r) => MODIFIERS.has(r))) return null;
  const args = call.arguments;
  const first = args[0];
  // Playwright's in-body test.skip() / test.skip(condition) with no title: treat as a skip of the enclosing test (handled by caller).
  if (!first) return null;
  const callback = [...args].reverse().find((a): a is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
  if (kind === 'test' && !callback && !rest.includes('todo') && !extraMods.includes('skip') && !rest.includes('skip')) {
    // `it('name')` with no body is a pending test in mocha.
    return { kind, modifiers: [...extraMods, ...rest, 'todo'], nameArg: first, callback: undefined };
  }
  return { kind, modifiers: [...extraMods, ...rest], nameArg: first, callback };
}

function nameText(sf: ts.SourceFile, expr: ts.Expression | undefined): string {
  if (!expr) return '(unnamed)';
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  return expr.getText(sf);
}

function strengthOf(matcher: string, negated: boolean, argCount: number, argsText: string): Strength {
  let s: Strength;
  if (THROW_MATCHERS.has(matcher)) s = argCount > 0 ? 2 : 0;
  else if (matcher === 'toHaveProperty' || matcher === 'toHaveAttribute' || matcher === 'property') s = argCount >= 2 ? 2 : 1;
  else if (STRONG.has(matcher)) s = 2;
  else if (MEDIUM.has(matcher)) s = 1;
  else if (WEAK.has(matcher)) s = 0;
  else s = 1;
  if (negated && (matcher === 'toHaveProperty' || matcher === 'toHaveAttribute' || matcher === 'property') && argCount === 1) {
    // `not.toHaveProperty('x')` pins down that x is absent: as exact as checking its value.
    s = 2;
  } else if (negated) {
    if (['toBeNull', 'toBeUndefined', 'toThrow', 'toThrowError', 'toBeFalsy', 'toBeNaN', 'throw', 'null', 'undefined', 'exist'].includes(matcher)) s = 0;
    else s = Math.min(s, 1) as Strength;
  }
  if (/expect\.(anything|any)\(/.test(argsText) && s > 0) s = (s - 1) as Strength;
  return s;
}

const LITERAL_RE = /^(true|false|null|undefined|-?\d+(\.\d+)?|'[^']*'|"[^"]*"|`[^`$]*`|\[\]|\{\})$/;

function isTautology(subject: string, matcher: string, args: string): boolean {
  if (LITERAL_RE.test(subject)) return true;
  if (subject && args && subject === args && !THROW_MATCHERS.has(matcher)) return true;
  return false;
}

interface Collected {
  assertions: Assertion[];
  swallowingTry: number[];
  earlyReturns: number[];
}

function expectRoot(expr: ts.Expression): ts.CallExpression | null {
  let cur: ts.Expression = expr;
  while (true) {
    if (ts.isPropertyAccessExpression(cur)) cur = cur.expression;
    else if (ts.isCallExpression(cur)) {
      if (ts.isIdentifier(cur.expression) && cur.expression.text === 'expect') return cur;
      if (ts.isPropertyAccessExpression(cur.expression) && ts.isIdentifier(cur.expression.expression) && cur.expression.expression.text === 'expect' && cur.expression.name.text === 'soft') return cur;
      cur = cur.expression;
    } else if (ts.isAwaitExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression;
    else return null;
  }
}

function chainNames(expr: ts.Expression, stopAt: ts.Node): string[] {
  const names: string[] = [];
  let cur: ts.Node = expr;
  while (cur !== stopAt) {
    if (ts.isPropertyAccessExpression(cur)) {
      names.unshift(cur.name.text);
      cur = cur.expression;
    } else if (ts.isCallExpression(cur)) cur = cur.expression;
    else break;
  }
  return names;
}

function collectBody(sf: ts.SourceFile, fn: ts.FunctionLikeDeclaration): Collected {
  const assertions: Assertion[] = [];
  const swallowingTry: number[] = [];
  const earlyReturns: number[] = [];
  const firstParam = fn.parameters[0];
  const tName = firstParam && ts.isIdentifier(firstParam.name) ? firstParam.name.text : null;
  const consumed = new Set<ts.Node>();
  /**
   * `catch (e) { thrown = e; }` and then, later in the same block, an assertion on `thrown`: the
   * error is kept and checked, not swallowed. Only an assertion whose subject is the kept error
   * itself counts: the variable, a property of it, or one call on it alone (`String(thrown)`), and
   * only while nothing has assigned or redeclared the name in between. `expect(thrown || true)`
   * still counts as swallowed. Read from the syntax tree, so a long file costs one pass.
   */
  const keptAndChecked = (t: ts.TryStatement): boolean => {
    const caught = t.catchClause?.variableDeclaration?.name;
    const block = t.parent;
    if (!caught || !ts.isIdentifier(caught) || !ts.isBlock(block)) return false;
    const kept = new Set<string>();
    const isAssign = (k: ts.SyntaxKind) =>
      k === ts.SyntaxKind.EqualsToken || k === ts.SyntaxKind.BarBarEqualsToken || k === ts.SyntaxKind.QuestionQuestionEqualsToken || k === ts.SyntaxKind.AmpersandAmpersandEqualsToken;
    const findKept = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && ts.isIdentifier(n.right) && n.right.text === caught.text) kept.add(n.left.text);
      ts.forEachChild(n, findKept);
    };
    findKept(t.catchClause!.block);
    if (!kept.size) return false;
    const touches = (n: ts.Node): boolean =>
      (ts.isBinaryExpression(n) && isAssign(n.operatorToken.kind) && ts.isIdentifier(n.left) && kept.has(n.left.text)) ||
      ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && !!n.name && ts.isIdentifier(n.name) && kept.has(n.name.text)) ||
      (ts.forEachChild(n, (c) => touches(c) || undefined) ?? false);
    const mentions = (n: ts.Node): boolean => (ts.isIdentifier(n) && kept.has(n.text)) || (ts.forEachChild(n, (c) => mentions(c) || undefined) ?? false);
    const subject = (e: ts.Expression): boolean => {
      while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
      if (ts.isIdentifier(e)) return kept.has(e.text);
      if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) return subject(e.expression);
      return ts.isCallExpression(e) && e.arguments.length === 1 && !mentions(e.expression) && subject(e.arguments[0]!);
    };
    /** `expect(x).matcher(...)`, `assert(x)` or `assert.ok(x, ...)` with x the kept error, and a matcher that doesn't compare it with itself. */
    const checks = (e: ts.Expression): boolean => {
      if (!ts.isCallExpression(e)) return false;
      const callee = e.expression;
      if ((ts.isIdentifier(callee) && callee.text === 'assert') || (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'assert')) {
        return e.arguments.length > 0 && subject(e.arguments[0]!) && !e.arguments.slice(1).some(mentions);
      }
      // Walk down the chain to expect(...), past .not, .resolves and the like.
      let c: ts.Expression = callee;
      while (ts.isPropertyAccessExpression(c)) c = c.expression;
      if (!ts.isCallExpression(c) || !ts.isIdentifier(c.expression) || c.expression.text !== 'expect') return false;
      return c.arguments.length === 1 && subject(c.arguments[0]!) && !e.arguments.some(mentions);
    };
    for (const st of block.statements.slice(block.statements.indexOf(t) + 1)) {
      if (ts.isExpressionStatement(st) && checks(st.expression)) return true;
      if (touches(st)) return false;
    }
    return false;
  };

  const push = (node: ts.Node, subject: string, matcher: string, negated: boolean, argNodes: readonly ts.Expression[]) => {
    const args = normalize(argNodes.map((a) => a.getText(sf)).join(','));
    const subj = normalize(subject);
    assertions.push({
      line: lineOf(sf, node.getStart(sf)),
      subject: subj,
      matcher,
      negated,
      args,
      strength: strengthOf(matcher, negated, argNodes.length, args),
      tautology: isTautology(subj, matcher, args),
      text: node.getText(sf).replace(/\s+/g, ' ').slice(0, 200),
    });
  };

  const visit = (node: ts.Node) => {
    if (node !== fn.body && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node))) {
      // helpers declared inside a test still run only if called; keep scanning them for assertions
    }
    if (ts.isCallExpression(node) && !consumed.has(node)) {
      // A nested test call (rare) is analysed separately.
      if (classifyTestCall(node)) return;
      const root = expectRoot(node);
      if (root && root !== node) {
        // Only count the outermost call of an expect chain.
        const parent = node.parent;
        const isInner = (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent) && parent.parent.expression === parent);
        if (!isInner) {
          const names = chainNames(node.expression, root);
          const matcher = names.at(-1) ?? '';
          const negated = names.includes('not');
          push(node, root.arguments[0]?.getText(sf) ?? '', matcher, negated, node.arguments);
          consumed.add(node);
          return;
        }
      }
      // node:assert style
      const callee = node.expression;
      if (ts.isIdentifier(callee) && callee.text === 'assert') {
        push(node, node.arguments[0]?.getText(sf) ?? '', 'assert', false, node.arguments.slice(1));
      } else if (ts.isPropertyAccessExpression(callee)) {
        const obj = callee.expression;
        const method = callee.name.text;
        const objName = ts.isIdentifier(obj) ? obj.text : ts.isPropertyAccessExpression(obj) && ts.isIdentifier(obj.expression) && obj.name.text === 'assert' ? `${obj.expression.text}.assert` : null;
        if ((objName === 'assert' || objName?.endsWith('.assert')) && NODE_ASSERT_METHODS.has(method)) {
          const [subj, ...rest] = node.arguments;
          push(node, subj?.getText(sf) ?? '', method, method.startsWith('not') || method.startsWith('doesNot'), method === 'ok' ? [] : rest);
        } else if (tName && objName === tName && AVA_METHODS.has(method)) {
          const [subj, ...rest] = node.arguments;
          const subject = method === 'pass' ? 'true' : subj?.getText(sf) ?? '';
          push(node, subject, method, method.startsWith('not') || method === 'not', rest);
        }
      }
    }
    if (ts.isExpressionStatement(node) && ts.isPropertyAccessExpression(node.expression)) {
      // chai property assertions: expect(x).to.be.true
      const root = expectRoot(node.expression);
      if (root) {
        const names = chainNames(node.expression, root);
        const matcher = names.at(-1) ?? '';
        push(node.expression, root.arguments[0]?.getText(sf) ?? '', matcher, names.includes('not'), []);
      }
    }
    if (ts.isTryStatement(node) && node.catchClause) {
      const catchText = node.catchClause.block.getText(sf);
      if (!/\bthrow\b|\bexpect\b|\bassert\b|\bfail\(|\.fail\(/.test(catchText) && !keptAndChecked(node)) swallowingTry.push(lineOf(sf, node.getStart(sf)));
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'catch') {
      const handler = node.arguments[0];
      if (handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) {
        const body = handler.body.getText(sf);
        if (!/\bthrow\b|\bexpect\b|\bassert\b|\bfail\(/.test(body)) swallowingTry.push(lineOf(sf, node.getStart(sf)));
      }
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body) visit(fn.body);

  // `return` statements at the top level of the test body that come before its last assertion.
  if (fn.body && ts.isBlock(fn.body)) {
    const lastAssertLine = assertions.reduce((m, a) => Math.max(m, a.line), 0);
    for (const stmt of fn.body.statements) {
      const isReturn = ts.isReturnStatement(stmt) || (ts.isIfStatement(stmt) && containsReturn(stmt.thenStatement));
      if (isReturn && lineOf(sf, stmt.getStart(sf)) < lastAssertLine) earlyReturns.push(lineOf(sf, stmt.getStart(sf)));
    }
  }
  return { assertions, swallowingTry, earlyReturns };
}

function containsReturn(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.some((s) => ts.isReturnStatement(s));
  return false;
}

function hashText(text: string): string {
  return createHash('sha1').update(text.replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 12);
}

/** Playwright-style `test.skip()` / `test.fixme()` / `test.fail()` inside a test body. */
function inBodySkips(fn: ts.FunctionLikeDeclaration): string[] {
  const mods: string[] = [];
  if (!fn.body || !ts.isBlock(fn.body)) return mods;
  for (const stmt of fn.body.statements) {
    if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) continue;
    const names = calleeNames(stmt.expression.expression);
    if (names && names.length === 2 && names[0] === 'test' && ['skip', 'fixme', 'fail'].includes(names[1]!) && stmt.expression.arguments.length <= 2) {
      const first = stmt.expression.arguments[0];
      if (!first || !(ts.isArrowFunction(first) || ts.isFunctionExpression(first))) mods.push(names[1] === 'fail' ? 'fails' : 'skip');
    }
    // ctx.skip() / t.skip() in vitest and node:test
    if (names && names.length === 2 && fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) && names[0] === fn.parameters[0].name.text && (names[1] === 'skip' || names[1] === 'todo')) {
      mods.push(names[1]);
    }
  }
  return mods;
}

export function analyzeTestFile(fileName: string, text: string): TestFileModel {
  try {
    return readTests(parseSource(fileName, text));
  } catch {
    // The parser and the walk both recurse, so input nested deep enough overflows the stack.
    return { ok: false, tests: [], suites: [], mocks: [] };
  }
}

function readTests(sf: ts.SourceFile): TestFileModel {
  const tests: TestCase[] = [];
  const suites: TestCase[] = [];
  const mocks: MockCall[] = [];
  const seen = new Map<string, number>();

  const uniqueKey = (base: string) => {
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} #${n}`;
  };

  const walk = (node: ts.Node, suitePath: string[], inheritedMods: string[]) => {
    if (ts.isCallExpression(node)) {
      const names = calleeNames(node.expression);
      if (names && names.length === 2 && (names[0] === 'vi' || names[0] === 'jest') && (names[1] === 'mock' || names[1] === 'doMock' || names[1] === 'unstable_mockModule')) {
        const arg = node.arguments[0];
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) mocks.push({ module: arg.text, line: lineOf(sf, node.getStart(sf)) });
        else if (arg && ts.isCallExpression(arg) && arg.arguments[0] && ts.isStringLiteral(arg.arguments[0])) mocks.push({ module: arg.arguments[0].text, line: lineOf(sf, node.getStart(sf)) });
      }
      const info = classifyTestCall(node);
      if (info) {
        const name = nameText(sf, info.nameArg);
        const key = uniqueKey([...suitePath, name].join(' › '));
        const ownMods = info.modifiers.filter((m) => ['skip', 'only', 'todo', 'fails', 'skipIf', 'failing', 'fixme'].includes(m));
        const mods = [...new Set([...inheritedMods, ...ownMods])];
        const fn = info.callback;
        const bodyText = fn?.body ? fn.body.getText(sf) : '';
        const tc: TestCase = {
          key,
          name,
          suitePath,
          kind: info.kind,
          line: lineOf(sf, node.getStart(sf)),
          endLine: lineOf(sf, node.getEnd()),
          modifiers: info.kind === 'test' && fn ? [...new Set([...mods, ...inBodySkips(fn)])] : mods,
          assertions: [],
          bodyHash: hashText(bodyText),
          swallowingTry: [],
          earlyReturns: [],
        };
        if (info.kind === 'suite') {
          suites.push(tc);
          if (fn?.body) ts.forEachChild(fn.body, (c) => walk(c, [...suitePath, name], mods.filter((m) => m !== 'each')));
        } else {
          if (fn) Object.assign(tc, collectBody(sf, fn));
          tests.push(tc);
        }
        return;
      }
    }
    ts.forEachChild(node, (c) => walk(c, suitePath, inheritedMods));
  };
  walk(sf, [], []);
  return { ok: true, tests, suites, mocks };
}

export function isSkipped(tc: TestCase): boolean {
  return tc.modifiers.some((m) => m === 'skip' || m === 'todo' || m === 'skipIf' || m === 'fixme');
}

export function isExpectedFail(tc: TestCase): boolean {
  return tc.modifiers.some((m) => m === 'fails' || m === 'failing');
}

export const STRENGTH_LABEL: Record<Strength, string> = { 0: 'weak', 1: 'loose', 2: 'exact' };

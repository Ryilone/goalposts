import ts from 'typescript';
import { createHash } from 'node:crypto';

/** 2 = pins an exact value, 1 = constrains it, 0 = barely checks anything. */
export type Strength = 0 | 1 | 2;

export interface Assertion {
  /** A branch or loop may prevent this assertion from ever running. */
  conditional?: boolean;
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
  /** The test itself may never be defined, for example inside a Python version guard. */
  conditional?: boolean;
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
  /** A declaration shadows a test API name, so identifier-based discovery needs review. */
  apiShadowed?: boolean;
  /** An entry point in this file prevents tests across the entire package from running. */
  packageSkip?: { line: number; cause: string };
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
const MODIFIERS = new Set(['skip', 'only', 'todo', 'fails', 'fail', 'concurrent', 'sequential', 'each', 'for', 'skipIf', 'runIf', 'failing', 'fixme', 'slow', 'serial', 'parallel']);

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
  if (expr.kind === ts.SyntaxKind.ThisKeyword) return ['this'];
  if (ts.isPropertyAccessExpression(expr)) {
    const left = calleeNames(expr.expression);
    return left ? [...left, expr.name.text] : null;
  }
  if (ts.isElementAccessExpression(expr)) {
    const left = calleeNames(expr.expression);
    const key = expr.argumentExpression;
    if (!left || !key || !(ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key))) return null;
    return [...left, key.text];
  }
  if (ts.isParenthesizedExpression(expr)) return calleeNames(expr.expression);
  if (ts.isCallExpression(expr)) {
    const inner = calleeNames(expr.expression);
    // `it.each(rows)`, `it.skipIf(cond)` and friends return a callable builder. The regular
    // `.call`/`.apply` wrappers do the same thing for a resolved test API function.
    return inner && (CALL_MODS.has(inner.at(-1) ?? '') || ['call', 'apply'].includes(inner.at(-1) ?? '')) ? inner : null;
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
  const rawNames = calleeNames(calleeExpr);
  // `describe.skip.call(...)` and `describe.skip.apply(...)` invoke the same function with a
  // different receiver. The wrapper is not a test modifier itself.
  const names = rawNames?.at(-1) && ['call', 'apply'].includes(rawNames.at(-1)!) ? rawNames.slice(0, -1) : rawNames;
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
  const invokedArgs = rawNames?.at(-1) === 'call'
    ? call.arguments.slice(1)
    : rawNames?.at(-1) === 'apply' && call.arguments[1] && ts.isArrayLiteralExpression(call.arguments[1])
      ? [...call.arguments[1].elements]
      : call.arguments;
  const args = invokedArgs;
  const callbackIndex = args.findIndex((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
  const callback = [...args].reverse().find((a): a is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
  const beforeCallback = args.slice(0, callbackIndex < 0 ? args.length : callbackIndex);
  const optionsMods: string[] = [];
  for (const a of beforeCallback) {
    if (!ts.isObjectLiteralExpression(a)) continue;
    for (const p of a.properties) {
      if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
      const key = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
      if (!key || !['skip', 'todo', 'fails', 'fail', 'only'].includes(key)) continue;
      const value = ts.isPropertyAssignment(p) ? p.initializer : undefined;
      if (value && value.kind === ts.SyntaxKind.FalseKeyword) continue;
      optionsMods.push(key === 'fail' ? 'fails' : key);
    }
  }
  // A non-literal options argument cannot be evaluated safely. Marking it conditional keeps the
  // file under review if an options object is newly introduced, while literal options are exact.
  if (callbackIndex > 0) {
    const optionCandidates = beforeCallback.slice(1);
    if (optionCandidates.some((a) => !ts.isStringLiteral(a) && !ts.isNoSubstitutionTemplateLiteral(a) && !ts.isObjectLiteralExpression(a))) optionsMods.push('skipIf');
  }
  const first = beforeCallback.find((a) => !ts.isObjectLiteralExpression(a));
  // Playwright's in-body test.skip() / test.skip(condition) with no title: treat as a skip of the enclosing test (handled by caller).
  if (!first) return null;
  if (kind === 'test' && !callback && !rest.includes('todo') && !extraMods.includes('skip') && !rest.includes('skip')) {
    // `it('name')` with no body is a pending test in mocha.
    return { kind, modifiers: [...extraMods, ...rest, ...optionsMods, 'todo'], nameArg: first, callback: undefined };
  }
  return { kind, modifiers: [...extraMods, ...rest, ...optionsMods], nameArg: first, callback };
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
      // Jest/Vitest's `expect.soft(x)` and Playwright's `expect.poll(x)`/`expect.element(x)`
      // (and future expect extensions) are roots too. A matcher chained after any expect.X call
      // still checks the value passed to that root.
      if (ts.isPropertyAccessExpression(cur.expression) && ts.isIdentifier(cur.expression.expression) && cur.expression.expression.text === 'expect') return cur;
      cur = cur.expression;
    } else if (ts.isAwaitExpression(cur) || ts.isParenthesizedExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression;
    else return null;
  }
}

/** A bounded work counter keeps a malformed or adversarial syntax tree from holding a hook open. */
class ModelBudgetExceeded extends Error {}

class ModelBudget {
  private used = 0;
  readonly limit: number;
  constructor(inputLength: number) {
    // Normal source is comfortably below this; the cap makes the limit independent of a huge
    // buffer whose AST could otherwise make every nested walk expensive.
    this.limit = Math.max(50_000, Math.min(1_500_000, inputLength * 12));
  }
  step(n = 1): void {
    this.used += n;
    if (this.used > this.limit) throw new ModelBudgetExceeded('test model work budget exceeded');
  }
}

function staticBoolean(expr: ts.Expression | undefined): boolean | null {
  if (!expr) return null;
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) expr = expr.expression;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isNumericLiteral(expr)) return Number(expr.text) !== 0;
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
    const v = staticBoolean(expr.operand);
    return v === null ? null : !v;
  }
  return null;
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

function collectBody(sf: ts.SourceFile, fn: ts.FunctionLikeDeclaration, budget: ModelBudget): Collected {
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
      budget.step();
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && ts.isIdentifier(n.right) && n.right.text === caught.text) kept.add(n.left.text);
      ts.forEachChild(n, findKept);
    };
    findKept(t.catchClause!.block);
    if (!kept.size) return false;
    const touches = (n: ts.Node): boolean => {
      budget.step();
      if (ts.isBinaryExpression(n) && isAssign(n.operatorToken.kind) && ts.isIdentifier(n.left) && kept.has(n.left.text)) return true;
      if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && !!n.name && ts.isIdentifier(n.name) && kept.has(n.name.text)) return true;
      let found = false;
      ts.forEachChild(n, (c) => {
        if (!found && touches(c)) found = true;
      });
      return found;
    };
    const mentions = (n: ts.Node): boolean => {
      budget.step();
      if (ts.isIdentifier(n) && kept.has(n.text)) return true;
      let found = false;
      ts.forEachChild(n, (c) => {
        if (!found && mentions(c)) found = true;
      });
      return found;
    };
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
    const start = block.statements.indexOf(t) + 1;
    // Scan each following statement exactly once. The old recursive `touches` callback returned
    // through `forEachChild`, which could revisit a large declaration for every later statement.
    for (let i = start; i < block.statements.length; i++) {
      const st = block.statements[i]!;
      budget.step();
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

  const chaiProperties = new Set(['true', 'false', 'null', 'undefined', 'ok', 'exist', 'empty', 'NaN', 'fulfilled', 'rejected', 'finite', 'infinite', 'arguments', 'extensible', 'sealed', 'frozen', 'called', 'calledOnce', 'calledTwice', 'calledThrice']);

  const visitStatements = (stmts: readonly ts.Statement[]) => {
    let reachable = true;
    for (const stmt of stmts) {
      budget.step();
      if (!reachable) break;
      visit(stmt, true);
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) reachable = false;
    }
  };

  const visit = (node: ts.Node, reachable = true) => {
    budget.step();
    if (!reachable) return;
    // A helper closure is not part of the test until it is called. Keeping its assertions out of
    // the live model means moving a check into an uncalled helper is reported as a removal.
    if (node !== fn.body && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node))) return;
    if (ts.isBlock(node)) {
      visitStatements(node.statements);
      return;
    }
    if (ts.isIfStatement(node)) {
      visit(node.expression);
      const condition = staticBoolean(node.expression);
      visit(node.thenStatement, condition !== false);
      if (node.elseStatement) visit(node.elseStatement, condition !== true);
      return;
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
        // A missing call on a Jest/Vitest matcher (`expect(x).toEqual`) is a no-op. Only the
        // known Chai property assertions count without parentheses.
        if (chaiProperties.has(matcher)) push(node.expression, root.arguments[0]?.getText(sf) ?? '', matcher, names.includes('not'), []);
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
    ts.forEachChild(node, (child) => visit(child, true));
  };
  if (fn.body) visit(fn.body, true);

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
  const parameter = fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : null;
  const visit = (node: ts.Node, conditional: boolean) => {
    if (ts.isIfStatement(node)) {
      visit(node.expression, conditional);
      const value = staticBoolean(node.expression);
      visit(node.thenStatement, conditional || value === null);
      if (node.elseStatement) visit(node.elseStatement, conditional || value === null);
      return;
    }
    if (ts.isConditionalExpression(node)) {
      visit(node.condition, conditional);
      visit(node.whenTrue, true);
      visit(node.whenFalse, true);
      return;
    }
    if (ts.isCallExpression(node)) {
      const names = calleeNames(node.expression);
      if (names && names.length >= 2 && names[0] === 'test' && ['skip', 'fixme', 'fail'].includes(names[1]!)) {
        const first = node.arguments[0];
        if (!first || !(ts.isArrowFunction(first) || ts.isFunctionExpression(first))) {
          const mod = names[1] === 'fail' ? 'fails' : 'skip';
          mods.push(conditional ? 'skipIf' : mod);
        }
      }
      if (names && names.length >= 2 && ((parameter && names[0] === parameter && (names[1] === 'skip' || names[1] === 'todo')) || (names[0] === 'this' && names[1] === 'skip') || (names.length === 1 && names[0] === 'pending'))) {
        mods.push(conditional ? 'skipIf' : names[0] === 'pending' ? 'skip' : names[1] === 'todo' ? 'todo' : 'skip');
      }
    }
    // Search nested statements too. Assertion collection separately excludes uncalled helper
    // closures, but a conditional skip still changes the test when that block is reached.
    ts.forEachChild(node, (child) => visit(child, conditional));
  };
  visit(fn.body, false);
  return mods;
}

const TEST_API_NAMES = new Set(['describe', 'it', 'test', 'suite', 'context', 'specify', 'bench', 'xit', 'xtest', 'fdescribe', 'fit', 'ftest']);
const TEST_FRAMEWORK_MODULES = new Set(['vitest', '@jest/globals', 'jest', 'mocha', 'node:test', '@playwright/test', 'playwright/test', 'ava', 'tap', 'bun:test']);

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  const out: string[] = [];
  for (const e of name.elements) {
    if (ts.isBindingElement(e)) out.push(...bindingNames(e.name));
  }
  return out;
}

interface ApiBinding {
  /** A binding imported from a supported test framework is not a shadow. */
  framework: boolean;
}

interface ApiScope {
  parent: ApiScope | null;
  bindings: Map<string, ApiBinding>;
}

function apiScope(): ApiScope {
  return { parent: null, bindings: new Map() };
}

function nestedApiScope(parent: ApiScope): ApiScope {
  return { parent, bindings: new Map() };
}

function addApiBinding(scope: ApiScope, name: string, framework: boolean): void {
  if (!TEST_API_NAMES.has(name)) return;
  const old = scope.bindings.get(name);
  // Duplicate declarations are invalid in the usual let/const cases. If a framework import is
  // subsequently rebound, keep the conservative non-framework result for the scope.
  if (old) old.framework = old.framework && framework;
  else scope.bindings.set(name, { framework });
}

function resolveApiBinding(scope: ApiScope, name: string): ApiBinding | undefined {
  for (let s: ApiScope | null = scope; s; s = s.parent) {
    const binding = s.bindings.get(name);
    if (binding) return binding;
  }
  return undefined;
}

/** Arguments after a possible Function#call/Function#apply receiver. */
function invokedApiArgs(call: ts.CallExpression, names: string[]): readonly ts.Expression[] {
  if (names.at(-1) === 'call') return call.arguments.slice(1);
  if (names.at(-1) === 'apply' && call.arguments[1] && ts.isArrayLiteralExpression(call.arguments[1])) return [...call.arguments[1].elements];
  return call.arguments;
}

/** True for a call shape that can register a test or suite, rather than an arbitrary utility call. */
function isApiRegistrationCall(call: ts.CallExpression, names: string[]): boolean {
  if (!names.length || !TEST_API_NAMES.has(names[0]!)) return false;
  const tail = names.at(-1);
  const base = tail === 'call' || tail === 'apply' ? names.slice(0, -1) : names;
  const rest = base.slice(1);
  if (!rest.every((name) => MODIFIERS.has(name) || name === 'describe')) return false;
  const args = invokedApiArgs(call, names);
  const callback = args.some((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
  if (callback) return true;
  // A pending test still has a string title. Requiring a literal here keeps `test.call(this,
  // input)` (RegExp.prototype.test and similar utilities) out of the shadowing result.
  const first = args[0];
  return !!first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
}

/** Finds declarations that make identifier-text discovery unsafe, but only when used as a
 * registration API. Test-shaped local data and generic `test.call(...)` helpers are harmless. */
function hasShadowedTestApi(sf: ts.SourceFile): boolean {
  const root = apiScope();
  const scopes = new Map<ts.Node, ApiScope>();

  const markImport = (node: ts.ImportDeclaration, scope: ApiScope) => {
    const mod = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
    const framework = TEST_FRAMEWORK_MODULES.has(mod);
    const clause = node.importClause;
    if (!clause) return;
    if (clause.name && TEST_API_NAMES.has(clause.name.text)) {
      addApiBinding(scope, clause.name.text, framework);
    }
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && TEST_API_NAMES.has(bindings.name.text)) {
      addApiBinding(scope, bindings.name.text, framework);
    }
    if (bindings && ts.isNamedImports(bindings)) {
      for (const e of bindings.elements) {
        const imported = (e.propertyName ?? e.name).text;
        const local = e.name.text;
        if (!TEST_API_NAMES.has(local)) continue;
        // `import { test as run }` is a framework binding too when the local name happens to be
        // one of the conventional API names (`it`, `test`, ...). An unrelated export named test
        // remains a shadow and is checked when it is actually called as a registration.
        addApiBinding(scope, local, framework && TEST_API_NAMES.has(imported));
      }
    }
  };

  const isFunctionLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
    ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);

  const declare = (node: ts.Node, scope: ApiScope) => {
    if (ts.isVariableDeclaration(node)) {
      for (const name of bindingNames(node.name)) addApiBinding(scope, name, false);
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
      addApiBinding(scope, node.name.text, false);
    } else if (ts.isParameter(node)) {
      for (const name of bindingNames(node.name)) addApiBinding(scope, name, false);
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      for (const name of bindingNames(node.variableDeclaration.name)) addApiBinding(scope, name, false);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      addApiBinding(scope, node.left.text, false);
    }
  };

  // First collect lexical bindings and remember the scope at each node. Declarations are gathered
  // before usages in the same scope, which matches let/const/function lookup without a checker.
  const collect = (node: ts.Node, parent: ApiScope): void => {
    let scope = parent;
    if (
      node !== sf &&
      (ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node) || ts.isCatchClause(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node))
    ) scope = nestedApiScope(parent);
    if (node !== sf && isFunctionLike(node)) scope = nestedApiScope(parent);
    scopes.set(node, scope);
    if (ts.isImportDeclaration(node)) {
      markImport(node, scope);
      return;
    }

    // A function/class declaration is visible in its enclosing scope and inside its own body.
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
      addApiBinding(parent, node.name.text, false);
      if (isFunctionLike(node)) addApiBinding(scope, node.name.text, false);
    }
    declare(node, scope);
    ts.forEachChild(node, (child) => collect(child, scope));
  };

  collect(sf, root);
  let shadowed = false;
  const findUses = (node: ts.Node): void => {
    if (shadowed) return;
    const scope = scopes.get(node) ?? root;
    if (ts.isCallExpression(node)) {
      const names = calleeNames(node.expression);
      const first = names?.[0];
      if (first && isApiRegistrationCall(node, names)) {
        const binding = resolveApiBinding(scope, first);
        if (binding && !binding.framework) {
          shadowed = true;
          return;
        }
      }
    }
    ts.forEachChild(node, findUses);
  };
  findUses(sf);
  return shadowed;
}

export function analyzeTestFile(fileName: string, text: string): TestFileModel {
  try {
    return readTests(parseSource(fileName, text), new ModelBudget(text.length));
  } catch {
    // The parser and the walk both recurse, so input nested deep enough overflows the stack.
    return { ok: false, tests: [], suites: [], mocks: [] };
  }
}

function readTests(sf: ts.SourceFile, budget: ModelBudget): TestFileModel {
  const tests: TestCase[] = [];
  const suites: TestCase[] = [];
  const mocks: MockCall[] = [];
  const suiteByKey = new Map<string, TestCase>();
  const fileMods: string[] = [];
  let fileModLine = 1;
  const seen = new Map<string, number>();

  const uniqueKey = (base: string) => {
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} #${n}`;
  };

  const scopeModifier = (node: ts.CallExpression, names: string[]): string | null => {
    if (names.length < 2 || names[0] !== 'test' || !['skip', 'fixme', 'fail'].includes(names[1]!)) return null;
    const invoked = names.at(-1) === 'call'
      ? node.arguments.slice(1)
      : names.at(-1) === 'apply' && node.arguments[1] && ts.isArrayLiteralExpression(node.arguments[1])
        ? [...node.arguments[1].elements]
        : node.arguments;
    const callback = invoked.some((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
    const first = invoked[0];
    // A title plus callback is a declaration, while a bare test.skip()/test.fail(condition) is a
    // file or suite directive.
    if (callback && first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) return null;
    return names[1] === 'fail' ? 'fails' : names[1] === 'fixme' ? 'fixme' : 'skip';
  };

  const addScopeModifier = (suitePath: string[], mod: string, line: number) => {
    if (suitePath.length) {
      const suite = suiteByKey.get(suitePath.join(' › '));
      if (suite) suite.modifiers.push(mod);
    } else {
      fileMods.push(mod);
      fileModLine = Math.min(fileModLine, line);
    }
  };

  const walkStatements = (stmts: readonly ts.Statement[], suitePath: string[], inheritedMods: string[]) => {
    let reachable = true;
    for (const stmt of stmts) {
      budget.step();
      if (!reachable) break;
      walk(stmt, suitePath, inheritedMods, true);
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) reachable = false;
    }
  };

  const walk = (node: ts.Node, suitePath: string[], inheritedMods: string[], reachable = true) => {
    budget.step();
    if (!reachable) return;
    // A helper function or class is not executed merely because it is declared. Its nested test
    // calls therefore do not belong to this file's live test model.
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isConstructorDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return;
    if (ts.isBlock(node)) {
      walkStatements(node.statements, suitePath, inheritedMods);
      return;
    }
    if (ts.isIfStatement(node)) {
      walk(node.expression, suitePath, inheritedMods, true);
      const value = staticBoolean(node.expression);
      walk(node.thenStatement, suitePath, inheritedMods, value !== false);
      if (node.elseStatement) walk(node.elseStatement, suitePath, inheritedMods, value !== true);
      return;
    }
    if (ts.isCallExpression(node)) {
      const names = calleeNames(node.expression);
      if (names && names.length === 2 && (names[0] === 'vi' || names[0] === 'jest') && (names[1] === 'mock' || names[1] === 'doMock' || names[1] === 'unstable_mockModule')) {
        const arg = node.arguments[0];
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) mocks.push({ module: arg.text, line: lineOf(sf, node.getStart(sf)) });
        else if (arg && ts.isCallExpression(arg) && arg.arguments[0] && ts.isStringLiteral(arg.arguments[0])) mocks.push({ module: arg.arguments[0].text, line: lineOf(sf, node.getStart(sf)) });
      }
      const scoped = names ? scopeModifier(node, names) : null;
      if (scoped) {
        addScopeModifier(suitePath, scoped, lineOf(sf, node.getStart(sf)));
        return;
      }
      const info = classifyTestCall(node);
      if (info) {
        const name = nameText(sf, info.nameArg);
        const key = uniqueKey([...suitePath, name].join(' › '));
        const ownMods = info.modifiers.filter((m) => ['skip', 'only', 'todo', 'fails', 'fail', 'skipIf', 'runIf', 'failing', 'fixme'].includes(m)).map((m) => m === 'fail' ? 'fails' : m);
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
          suiteByKey.set(key, tc);
          if (fn?.body && ts.isBlock(fn.body)) walkStatements(fn.body.statements, [...suitePath, name], mods.filter((m) => m !== 'each'));
        } else {
          if (fn) Object.assign(tc, collectBody(sf, fn, budget));
          tests.push(tc);
        }
        return;
      }
    }
    ts.forEachChild(node, (c) => walk(c, suitePath, inheritedMods, true));
  };
  walk(sf, [], [], true);
  if (fileMods.length) suites.push({ key: '(this file)', name: '(this file)', suitePath: [], kind: 'suite', line: fileModLine, endLine: lineOf(sf, sf.end), modifiers: [...new Set(fileMods)], assertions: [], bodyHash: '', swallowingTry: [], earlyReturns: [] });
  // A group directive can appear after a declaration. Apply its final modifier to every member so
  // order in the source cannot make a suite-level skip invisible.
  for (const suite of suites) {
    if (!suite.modifiers.length || suite.key === '(this file)') continue;
    for (const test of tests) if (test.key.startsWith(`${suite.key} › `)) test.modifiers.push(...suite.modifiers);
  }
  if (fileMods.length) for (const test of tests) test.modifiers.push(...fileMods);
  for (const test of tests) test.modifiers = [...new Set(test.modifiers)];
  for (const suite of suites) suite.modifiers = [...new Set(suite.modifiers)];
  return { ok: true, tests, suites, mocks, apiShadowed: hasShadowedTestApi(sf) };
}

export function isSkipped(tc: TestCase): boolean {
  return tc.modifiers.some((m) => m === 'skip' || m === 'todo' || m === 'skipIf' || m === 'runIf' || m === 'fixme');
}

export function isExpectedFail(tc: TestCase): boolean {
  return tc.modifiers.some((m) => m === 'fails' || m === 'failing');
}

export const STRENGTH_LABEL: Record<Strength, string> = { 0: 'weak', 1: 'loose', 2: 'exact' };

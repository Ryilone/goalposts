import ts from 'typescript';
import { parse as parseJsonc } from 'jsonc-parser';
import { parseSource } from '../testModel.js';
import { parseYaml, stripBom } from './types.js';

export type Leaf = string | number | boolean | null;

/**
 * A flattened view of a config: dotted paths to scalar values, and dotted paths to the
 * string members of arrays. Works the same for JSON, YAML and JS/TS config files.
 *
 * Object-key dots and brackets are escaped in paths. A config key is data, not a path separator;
 * keeping that distinction prevents a decoy key such as `compilerOptions.strict` from replacing
 * the real nested setting. The escape is deliberately private to the shape and decoded only when
 * a finding is written.
 */
export interface Shape {
  values: Map<string, Leaf>;
  arrays: Map<string, Set<string>>;
  /** Every `x.configs.y` reference in a JS config (ESLint presets). */
  presets: Set<string>;
  ok: boolean;
  /** The shape hit a bounded complexity limit; the file is still parseable but only partially read. */
  limited?: boolean;
  /** Object paths, including empty objects. Used for settings whose keys carry meaning themselves. */
  objects?: Set<string>;
  /** Values in an exclusion/ignore setting that could not be resolved statically. */
  unknown?: Set<string>;
}

interface WalkState {
  keys: Set<string>;
  keyChars: number;
}

const states = new WeakMap<Shape, WalkState>();

// These are intentionally conservative. A normal config is a few hundred paths; once a config
// is this large, continuing to build dotted strings costs more than a bounded unreadable finding.
const MAX_KEYS = 20_000;
const MAX_KEY_LENGTH = 1_024;
// The changeset already caps one text file at 2 MB. Keep ordinary long values (notably package
// scripts) readable; the dangerous unbounded part here is the number and length of derived keys.
const MAX_VALUE_LENGTH = 2_000_000;
const MAX_ARRAY_ITEMS = 20_000;
const MAX_PRESETS = 2_000;
const MAX_CONTEXT_PREFIX = 96;

function emptyShape(ok: boolean): Shape {
  const shape: Shape = { values: new Map(), arrays: new Map(), presets: new Set(), ok, objects: new Set(), unknown: new Set() };
  states.set(shape, { keys: new Set(), keyChars: 0 });
  return shape;
}

function stateFor(shape: Shape): WalkState {
  let state = states.get(shape);
  if (!state) {
    state = { keys: new Set(), keyChars: 0 };
    states.set(shape, state);
  }
  shape.objects ??= new Set();
  shape.unknown ??= new Set();
  return state;
}

function unreadable(shape: Shape, limited = false): void {
  shape.ok = false;
  if (limited) shape.limited = true;
}

/** Accounts for a path before inserting it, so an attacker cannot make unbounded key strings. */
function accountKey(shape: Shape, key: string): boolean {
  if (!shape.ok) return false;
  if (key.length > MAX_KEY_LENGTH) {
    // A key containing a line break is not a useful dotted path. Drop it without making an
    // otherwise readable config fail; this also keeps malformed diagnostic keys out of messages.
    if (key.includes('\n') || key.includes('\r')) {
      unreadable(shape, true);
      return false;
    }
    unreadable(shape);
    return false;
  }
  if (!key) return true;
  const state = stateFor(shape);
  if (!state.keys.has(key)) {
    state.keys.add(key);
    state.keyChars += key.length;
    if (state.keys.size > MAX_KEYS || state.keyChars > MAX_KEYS * MAX_KEY_LENGTH) {
      unreadable(shape);
      return false;
    }
  }
  return true;
}

function scalarSafe(shape: Shape, value: Leaf): boolean {
  if (typeof value === 'string' && value.length > MAX_VALUE_LENGTH) {
    unreadable(shape);
    return false;
  }
  return true;
}

function setValue(shape: Shape, key: string, value: Leaf): void {
  if (!accountKey(shape, key) || !scalarSafe(shape, value)) return;
  shape.values.set(key, value);
}

function addArray(shape: Shape, key: string, value: string): void {
  if (!accountKey(shape, key) || value.length > MAX_VALUE_LENGTH) {
    if (value.length > MAX_VALUE_LENGTH) unreadable(shape);
    return;
  }
  let set = shape.arrays.get(key);
  if (!set) shape.arrays.set(key, (set = new Set()));
  if (set.size >= MAX_ARRAY_ITEMS && !set.has(value)) {
    unreadable(shape);
    return;
  }
  set.add(value);
}

function ensureArray(shape: Shape, key: string): boolean {
  if (!accountKey(shape, key)) return false;
  if (!shape.arrays.has(key)) shape.arrays.set(key, new Set());
  return true;
}

function encodeSegment(segment: string): string {
  return segment.replace(/%/g, '%25').replace(/\./g, '%2E').replace(/\[/g, '%5B').replace(/\]/g, '%5D');
}

/** Decodes a shape path for human-facing messages while retaining array indexes. */
export function decodeShapePath(path: string): string {
  // Decode one escape token at a time. Replacing `%25` first and then `%2E` would turn a literal
  // key containing the four characters `%2E` into a path separator.
  return path.replace(/%25|%2E|%5B|%5D/gi, (token) => ({ '%25': '%', '%2E': '.', '%5B': '[', '%5D': ']' }[token.toUpperCase()] ?? token));
}

function objectPath(shape: Shape, key: string): void {
  if (!key || !accountKey(shape, key)) return;
  shape.objects?.add(key);
}

function markUnknown(shape: Shape, key: string): void {
  if (!key || !accountKey(shape, key)) return;
  shape.unknown?.add(key);
}

function isScalar(v: unknown): v is Leaf {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function walkArray(shape: Shape, key: string, arr: unknown[]): void {
  if (!ensureArray(shape, key)) return;
  if (arr.length > MAX_ARRAY_ITEMS) {
    unreadable(shape);
    return;
  }
  if (arr.length > 0 && isScalar(arr[0])) setValue(shape, key, arr[0]);
  for (let i = 0; i < arr.length && shape.ok; i++) {
    const item = arr[i];
    if (typeof item === 'string') addArray(shape, key, item);
    else if (item && typeof item === 'object' && !Array.isArray(item)) shapeFromObject(item, shape, `${key}[${i}]`);
  }
}

export function shapeFromObject(obj: unknown, shape: Shape = emptyShape(true), prefix = ''): Shape {
  stateFor(shape);
  if (obj === null || typeof obj !== 'object') return shape;
  if (Array.isArray(obj)) {
    walkArray(shape, prefix, obj);
    return shape;
  }
  for (const [rawKey, value] of Object.entries(obj as Record<string, unknown>)) {
    if (!shape.ok) break;
    const segment = encodeSegment(rawKey);
    const key = prefix ? `${prefix}.${segment}` : segment;
    if (!accountKey(shape, key)) break;
    if (isScalar(value)) setValue(shape, key, value);
    else if (Array.isArray(value)) walkArray(shape, key, value);
    else {
      objectPath(shape, key);
      shapeFromObject(value, shape, key);
    }
  }
  return shape;
}

export function shapeFromJson(text: string): Shape {
  try {
    const errors: unknown[] = [];
    const obj = parseJsonc(stripBom(text), errors as never, { allowTrailingComma: true });
    if (errors.length || obj === undefined) return emptyShape(false);
    return shapeFromObject(obj);
  } catch {
    // Nested deeper than the stack allows, for the parser or the walk.
    return emptyShape(false);
  }
}

export function shapeFromYaml(text: string): Shape {
  try {
    return shapeFromObject(parseYaml(stripBom(text)));
  } catch {
    return emptyShape(false);
  }
}

function propName(name: ts.PropertyName, sf: ts.SourceFile): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    // `['exclude']` and [`exclude`] are data keys, not source snippets. Any other computed name
    // depends on execution and is unreadable rather than silently omitted.
    const expression = name.expression;
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
    return null;
  }
  // Keep the parameter in the signature for callers that used to rely on source-aware names.
  void sf;
  return null;
}

function literal(expr: ts.Expression): Leaf | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(expr.operand)) return -Number(expr.operand.text);
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (expr.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) return literal(expr.expression);
  return undefined;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let out = expr;
  while (ts.isAsExpression(out) || ts.isSatisfiesExpression(out) || ts.isParenthesizedExpression(out) || ts.isNonNullExpression(out)) out = out.expression;
  return out;
}

function compactContext(text: string): string {
  let out = '';
  const limit = Math.min(text.length, 2048);
  for (let i = 0; i < limit && out.length < MAX_CONTEXT_PREFIX; i++) {
    const c = text[i]!;
    if (/\s/.test(c)) continue;
    out += /[A-Za-z0-9_/@*?{}:=+\-]/.test(c) ? c : '·';
  }
  return out;
}

function contextHash(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i]!)) continue;
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** A bounded context identifier for a flat-config `files` glob. */
function filesContext(expr: ts.Expression, sf: ts.SourceFile): string {
  const source = expr.getText(sf);
  return `files=${compactContext(source)}:${source.length}:${contextHash(source)}`;
}

/**
 * Walks only the exported config expression. Top-level objects in unrelated helper declarations
 * are not config, so treating them as a last-wins overlay would let a decoy object hide a change.
 * `defineConfig` and simple const bindings are resolved without executing user code.
 */
function walkScript(sf: ts.SourceFile): Shape {
  const shape = emptyShape(true);
  const bindings = new Map<string, ts.Expression>();
  const roots: ts.Expression[] = [];

  const exported = (node: ts.Node): boolean => ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
  const moduleExports = (node: ts.Expression): boolean => ts.isPropertyAccessExpression(node) && node.name.text === 'exports' && ts.isIdentifier(node.expression) && node.expression.text === 'module';

  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer) bindings.set(declaration.name.text, declaration.initializer);
        if (exported(statement) && ts.isIdentifier(declaration.name) && declaration.initializer) roots.push(declaration.initializer);
      }
    } else if (ts.isExportAssignment(statement)) {
      roots.push(statement.expression);
    } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && moduleExports(statement.expression.left)) {
      roots.push(statement.expression.right);
    }
  }
  if (!roots.length) {
    unreadable(shape);
    return shape;
  }

  const resolving = new Set<string>();

  const uncertain = (key: string): boolean => /(^|\.)(?:exclude|excludes|ignore|ignores|ignorePatterns|testIgnore|testPathIgnorePatterns|modulePathIgnorePatterns|includes|collectCoverageFrom|coverage\.include)$/.test(decodeShapePath(key));
  const sensitive = (key: string): boolean => !key || uncertain(key) || /(^|\.)(?:rules|extends|compilerOptions|coverageThreshold)(?:\.|$)/.test(decodeShapePath(key));

  const preset = (expr: ts.Expression): boolean => {
    const value = unwrap(expr);
    let text: string | null = null;
    if (ts.isPropertyAccessExpression(value) && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'configs') text = value.getText(sf).replace(/\s+/g, '');
    else if (ts.isElementAccessExpression(value) && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'configs' && value.argumentExpression && (ts.isStringLiteral(value.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(value.argumentExpression))) text = `${value.expression.getText(sf)}['${value.argumentExpression.text}']`.replace(/\s+/g, '');
    if (text && shape.presets.size < MAX_PRESETS && text.length <= MAX_KEY_LENGTH) {
      shape.presets.add(text);
      return true;
    }
    if (text) unreadable(shape);
    return false;
  };

  const objectContext = (obj: ts.ObjectLiteralExpression): string => {
    for (const property of obj.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      if (propName(property.name, sf) === 'files') return filesContext(property.initializer, sf);
    }
    return '';
  };

  // These are function declarations so the mutually recursive object/array readers stay local
  // to this source file and cannot accidentally be called with a different source file.
  function readExpression(input: ts.Expression, key: string, spread = false): void {
    if (!shape.ok) return;
    const expr = unwrap(input);
    preset(expr);
    const lit = literal(expr);
    if (lit !== undefined) {
      setValue(shape, key, lit);
      return;
    }
    if (ts.isRegularExpressionLiteral(expr)) {
      if (key) {
        ensureArray(shape, key);
        addArray(shape, key, expr.text);
      }
      return;
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      if (!preset(expr) && sensitive(key)) unreadable(shape);
      return;
    }
    if (ts.isObjectLiteralExpression(expr)) {
      if (key) objectPath(shape, key);
      walkObject(expr, key);
      return;
    }
    if (ts.isArrayLiteralExpression(expr)) {
      readArray(expr, key);
      return;
    }
    if (ts.isIdentifier(expr)) {
      const value = bindings.get(expr.text);
      if (!value || resolving.has(expr.text)) {
        if (spread) unreadable(shape);
        else if (uncertain(key)) markUnknown(shape, key);
        else if (sensitive(key)) unreadable(shape);
        return;
      }
      resolving.add(expr.text);
      readExpression(value, key, spread);
      resolving.delete(expr.text);
      return;
    }
    if (ts.isCallExpression(expr)) {
      const callee = ts.isIdentifier(expr.expression) ? expr.expression.text : ts.isPropertyAccessExpression(expr.expression) ? expr.expression.name.text : '';
      if (callee === 'globalIgnores') {
        const arg = expr.arguments[0];
        if (arg && !ts.isSpreadElement(arg)) readArray(arg, 'ignores');
        else markUnknown(shape, 'ignores');
        return;
      }
      if (callee === 'defineConfig' || callee === 'config' || callee === 'defineWorkspace') {
        for (const arg of expr.arguments) if (!ts.isSpreadElement(arg)) readExpression(arg, key);
        return;
      }
      if (spread) unreadable(shape);
      else if (uncertain(key)) markUnknown(shape, key);
      else if (sensitive(key)) unreadable(shape);
      return;
    }
    if (spread) unreadable(shape);
    else if (uncertain(key)) markUnknown(shape, key);
    else if (sensitive(key)) unreadable(shape);
  }

  function readArray(array: ts.ArrayLiteralExpression | ts.Expression, key: string): void {
    const expr = unwrap(array);
    if (ts.isIdentifier(expr)) {
      readExpression(expr, key);
      return;
    }
    if (!ts.isArrayLiteralExpression(expr)) {
      if (uncertain(key)) markUnknown(shape, key);
      return;
    }
    if (key && !ensureArray(shape, key)) return;
    if (expr.elements.length > MAX_ARRAY_ITEMS) {
      unreadable(shape);
      return;
    }
    const first = expr.elements[0];
    if (key && first && !ts.isSpreadElement(first)) {
      const firstLit = literal(first);
      if (firstLit !== undefined) setValue(shape, key, firstLit);
    }
    for (let i = 0; i < expr.elements.length && shape.ok; i++) {
      const element = expr.elements[i]!;
      if (ts.isSpreadElement(element)) {
        readExpression(element.expression, key, true);
      } else {
        const value = literal(element);
        if (typeof value === 'string' && key) addArray(shape, key, value);
        else if (ts.isRegularExpressionLiteral(element) && key) addArray(shape, key, element.text);
        else if (ts.isObjectLiteralExpression(element)) walkObject(element, key ? `${key}[${i}]` : '');
        else if (ts.isIdentifier(element)) readExpression(element, key);
        else readExpression(element, key);
      }
    }
  }

  function walkObject(obj: ts.ObjectLiteralExpression, prefix: string): void {
    if (!shape.ok) return;
    const ctx = objectContext(obj);
    for (const property of obj.properties) {
      if (!shape.ok) break;
      if (ts.isSpreadAssignment(property)) {
        const spread = unwrap(property.expression);
        if (ts.isObjectLiteralExpression(spread)) walkObject(spread, prefix);
        else if (ts.isIdentifier(spread) && bindings.has(spread.text)) readExpression(spread, prefix, true);
        else unreadable(shape);
        continue;
      }
      if (ts.isShorthandPropertyAssignment(property)) {
        const name = property.name.text;
        const key = prefix ? `${prefix}.${encodeSegment(name)}` : encodeSegment(name);
        readExpression(property.name, key);
        continue;
      }
      if (!ts.isPropertyAssignment(property)) continue;
      const name = propName(property.name, sf);
      if (name === null) {
        unreadable(shape);
        continue;
      }
      let key = prefix ? `${prefix}.${encodeSegment(name)}` : encodeSegment(name);
      if (name === 'rules' && ctx) key = `${prefix ? `${prefix}.` : ''}rules@${ctx}`;
      readExpression(property.initializer, key);
    }
  }

  for (const root of roots) readExpression(root, '');
  return shape;
}

export function shapeFromScript(fileName: string, text: string): Shape {
  try {
    return walkScript(parseSource(fileName, text));
  } catch {
    // The parser and the walk both recurse, so input nested deep enough overflows the stack.
    return emptyShape(false);
  }
}

export function shapeOf(fileName: string, text: string | null): Shape | null {
  if (text === null) return null;
  const base = fileName.split('/').pop() ?? fileName;
  if (/\.(ya?ml)$/.test(base) || base === '.eslintrc') {
    // .eslintrc without extension may be JSON or YAML
    if (base === '.eslintrc') {
      const j = shapeFromJson(text);
      return j.ok ? j : shapeFromYaml(text);
    }
    return shapeFromYaml(text);
  }
  if (/\.(json|jsonc)$/.test(base)) return shapeFromJson(text);
  if (/\.(js|mjs|cjs|ts|mts|cts)$/.test(base)) return shapeFromScript(fileName, text);
  return null;
}

export function lintLevel(v: Leaf | undefined): number | null {
  if (v === undefined || v === null) return null;
  if (v === 'off' || v === 0 || v === '0' || v === false) return 0;
  if (v === 'warn' || v === 'warning' || v === 1 || v === '1' || v === 'info') return 1;
  if (v === 'error' || v === 2 || v === '2' || v === 'on' || v === true) return 2;
  return null;
}

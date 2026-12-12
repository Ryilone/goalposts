import ts from 'typescript';
import { parse as parseJsonc } from 'jsonc-parser';
import { parseSource } from '../testModel.js';
import { parseYaml, stripBom } from './types.js';

export type Leaf = string | number | boolean | null;

/**
 * A flattened view of a config: dotted paths to scalar values, and dotted paths to the
 * string members of arrays. Works the same for JSON, YAML and JS/TS config files.
 */
export interface Shape {
  values: Map<string, Leaf>;
  arrays: Map<string, Set<string>>;
  /** Every `x.configs.y` reference in a JS config (ESLint presets). */
  presets: Set<string>;
  ok: boolean;
}

function emptyShape(ok: boolean): Shape {
  return { values: new Map(), arrays: new Map(), presets: new Set(), ok };
}

function addArray(shape: Shape, key: string, value: string) {
  let set = shape.arrays.get(key);
  if (!set) shape.arrays.set(key, (set = new Set()));
  set.add(value);
}

function isScalar(v: unknown): v is Leaf {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function walkArray(shape: Shape, key: string, arr: unknown[]) {
  if (!shape.arrays.has(key)) shape.arrays.set(key, new Set());
  if (arr.length === 0) return;
  // ESLint rule entries look like ["error", {...}] or ["warn", "single"]: the first item is the level.
  if (isScalar(arr[0])) shape.values.set(key, arr[0]);
  arr.forEach((item, i) => {
    if (typeof item === 'string') addArray(shape, key, item);
    else if (item && typeof item === 'object' && !Array.isArray(item)) shapeFromObject(item, shape, `${key}[${i}]`);
  });
}

export function shapeFromObject(obj: unknown, shape: Shape = emptyShape(true), prefix = ''): Shape {
  if (obj === null || typeof obj !== 'object') return shape;
  if (Array.isArray(obj)) {
    walkArray(shape, prefix, obj);
    return shape;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isScalar(v)) shape.values.set(key, v);
    else if (Array.isArray(v)) walkArray(shape, key, v);
    else shapeFromObject(v, shape, key);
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
  if (ts.isComputedPropertyName(name)) return name.expression.getText(sf);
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

/**
 * Walks every object literal in a JS/TS config. Top-level objects (those not nested inside a
 * property) start at the root path, so `defineConfig({ test: { exclude: [...] } })` yields `test.exclude`.
 * ESLint flat-config `rules` objects are keyed by their sibling `files` glob, when there is one.
 */
export function shapeFromScript(fileName: string, text: string): Shape {
  try {
    return walkScript(parseSource(fileName, text));
  } catch {
    // The parser and the walk both recurse, so input nested deep enough overflows the stack.
    return emptyShape(false);
  }
}

function walkScript(sf: ts.SourceFile): Shape {
  const shape = emptyShape(true);

  const objectContext = (obj: ts.ObjectLiteralExpression): string => {
    for (const p of obj.properties) {
      // Dots would break the dotted path, so they are swapped for a middle dot.
      if (ts.isPropertyAssignment(p) && propName(p.name, sf) === 'files') return `files=${p.initializer.getText(sf).replace(/\s+/g, '').replace(/\./g, '·')}`;
    }
    return '';
  };

  const walkObject = (obj: ts.ObjectLiteralExpression, prefix: string) => {
    const ctx = objectContext(obj);
    for (const p of obj.properties) {
      if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
      if (ts.isShorthandPropertyAssignment(p)) continue;
      const name = propName(p.name, sf);
      if (name === null) continue;
      let key = prefix ? `${prefix}.${name}` : name;
      if (name === 'rules' && ctx) key = `${prefix ? `${prefix}.` : ''}rules@${ctx}`;
      walkValue(p.initializer, key);
    }
  };

  const walkValue = (init: ts.Expression, key: string) => {
    const lit = literal(init);
    if (lit !== undefined) {
      shape.values.set(key, lit);
      return;
    }
    if (ts.isObjectLiteralExpression(init)) return walkObject(init, key);
    if (ts.isArrayLiteralExpression(init)) {
      if (!shape.arrays.has(key)) shape.arrays.set(key, new Set());
      const first = init.elements[0];
      const firstLit = first && !ts.isSpreadElement(first) ? literal(first) : undefined;
      // ESLint rule entries look like ["error", {...}]: the first item is the level.
      if (firstLit !== undefined) shape.values.set(key, firstLit);
      init.elements.forEach((el, i) => {
        if (ts.isSpreadElement(el)) return;
        const v = literal(el);
        if (typeof v === 'string') addArray(shape, key, v);
        else if (ts.isRegularExpressionLiteral(el)) addArray(shape, key, el.text);
        else if (ts.isObjectLiteralExpression(el)) walkObject(el, `${key}[${i}]`);
      });
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      // Only start at objects that are not themselves the value of a property or an array element inside one.
      let parent: ts.Node | undefined = node.parent;
      let nested = false;
      while (parent && !ts.isSourceFile(parent)) {
        if (ts.isPropertyAssignment(parent)) {
          nested = true;
          break;
        }
        if (ts.isFunctionLike(parent)) break;
        parent = parent.parent;
      }
      if (!nested) walkObject(node, '');
    }
    // Only `x.configs.y` and `x.configs['y']` are presets. Checking the shape first keeps a long
    // `a.b.c.d…` chain from copying its text once per link.
    const onConfigs = (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'configs';
    if (onConfigs && ts.isPropertyAccessExpression(node)) {
      const text = node.getText(sf).replace(/\s+/g, '');
      if (/\.configs\.[\w-]+$/.test(text) || /\.configs\[['"][^'"]+['"]\]$/.test(text)) shape.presets.add(text);
    }
    if (onConfigs && ts.isElementAccessExpression(node)) {
      const text = node.getText(sf).replace(/\s+/g, '');
      if (/\.configs\[['"][^'"]+['"]\]$/.test(text)) shape.presets.add(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return shape;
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

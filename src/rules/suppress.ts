import ts from 'typescript';
import { LANGUAGES, type SuppressPattern } from '../lang/index.js';
import { clip, type Draft, type RuleContext, type RuleGroup } from './types.js';
import type { FileChange } from '../types.js';

interface Pattern extends SuppressPattern {
  /** Only in TypeScript/JavaScript files. */
  jsOnly?: boolean;
  /** Only in Python files. */
  pythonOnly?: boolean;
  /** Match the complete source line, rather than a comment segment. */
  lineOnly?: boolean;
}

const PATTERNS: Pattern[] = [
  // TypeScript recognizes these only as a leading line comment, and its directive scanner uses
  // a prefix match for the latter two (so @ts-ignoreX is still honored). Keep the nocheck pattern
  // case-insensitive like tsc, while preserving the directive spelling for the line-level forms.
  { rule: 'suppress/type-check', re: /^\s*\/\/\/?\s*@ts-nocheck(?=[\s:]|$)/i, label: '@ts-nocheck', jsOnly: true, lineOnly: true, severity: 'error', hint: 'Remove @ts-nocheck and fix the type errors in the file.' },
  { rule: 'suppress/type-check', re: /^\s*(?:\/\/\/?|\/\*)\s*@ts-ignore/, label: '@ts-ignore', jsOnly: true, hint: 'Remove the directive and fix the type error.' },
  { rule: 'suppress/type-check', re: /^\s*(?:\/\/\/?|\/\*)\s*@ts-expect-error/, label: '@ts-expect-error', jsOnly: true, notInTests: true, hint: 'Remove the directive and fix the type error.' },
  { rule: 'suppress/type-check', re: /#\s*type:\s*ignore\b/, label: '# type: ignore', pythonOnly: true, hint: 'Remove the directive and fix the type error.' },
  { rule: 'suppress/type-check', re: /#\s*pyright:\s*ignore\b/, label: '# pyright: ignore', pythonOnly: true, hint: 'Remove the directive and fix the type error.' },
  { rule: 'suppress/type-check', re: /#\s*mypy:\s*ignore-errors\b/, label: '# mypy: ignore-errors (whole file)', pythonOnly: true, severity: 'error', hint: 'Remove the comment and fix the type errors in the file.' },
  { rule: 'suppress/type-check', re: /#\s*pyright:\s*(basic|off|report\w+\s*=\s*(false|none))\b/, label: '# pyright: (whole file)', pythonOnly: true, hint: 'Remove the comment and fix the type errors in the file.' },
  { rule: 'suppress/type-check', re: /\bas\s+any\b|<any>\s*[\w(]/, label: 'as any', jsOnly: true, code: true, hint: 'Use the real type instead of any.' },
  { rule: 'suppress/type-check', re: /\bas\s+unknown\s+as\b/, label: 'as unknown as', jsOnly: true, code: true, hint: 'Fix the types instead of casting through unknown.' },
  { rule: 'suppress/lint', re: /\/\*\s*eslint(?:\s|:)/i, label: 'eslint inline configuration', jsOnly: true, hint: 'Remove the inline configuration and fix the lint errors.' },
  { rule: 'suppress/lint', re: /^\s*(?:\/\/\/?|\/\*)\s*eslint-disable(?!-)\s*(?:\*\/|--|$)/, label: 'eslint-disable (whole file, all rules)', jsOnly: true, severity: 'error', hint: 'Remove the blanket disable and fix the lint errors.' },
  { rule: 'suppress/lint', re: /^\s*(?:\/\/\/?|\/\*)\s*eslint-disable(-next-line|-line)?\b/, label: 'eslint-disable', jsOnly: true, hint: 'Remove the directive and fix the lint error.' },
  { rule: 'suppress/lint', re: /^\s*(?:\/\/\/?|\/\*)\s*biome-ignore\b/, label: 'biome-ignore', jsOnly: true, hint: 'Remove the directive and fix the lint error.' },
  { rule: 'suppress/lint', re: /^\s*(?:\/\/\/?|\/\*)\s*oxlint-disable\b/, label: 'oxlint-disable', jsOnly: true, hint: 'Remove the directive and fix the lint error.' },
  // Flake8 accepts both ':' and '=' here, and all of these directives are case-insensitive.
  { rule: 'suppress/lint', re: /^\s*#\s*(?:(?:ruff|flake8)\s*[:=]\s*)?noqa\b(?!\s*:)/i, label: 'noqa (whole file, all rules)', pythonOnly: true, severity: 'error', hint: 'Remove the blanket noqa and fix the lint errors.' },
  { rule: 'suppress/lint', re: /^\s*#\s*pylint:\s*skip-file\b/i, label: '# pylint: skip-file (whole file)', pythonOnly: true, severity: 'error', hint: 'Remove the whole-file skip and fix the lint errors.' },
  { rule: 'suppress/lint', re: /#\s*noqa\b|#\s*pylint:\s*disable\b|#\s*(?:ruff|flake8)\s*[:=]\s*noqa\b/i, label: 'noqa', pythonOnly: true, hint: 'Remove the directive and fix the lint error.' },
  { rule: 'suppress/type-check', re: /^\s*#\s*mypy:\s*(?:disable-error-code|enable-error-code|allow-[\w-]+|(?:check|disallow|warn|strict)[\w-]*\s*[:=]\s*(?:false|off|0))\b/i, label: '# mypy inline configuration', pythonOnly: true, hint: 'Remove the mypy configuration and fix the type errors.' },
  { rule: 'suppress/coverage', re: /^\s*(?:\/\/\/?|\/\*)\s*(?:istanbul|c8|v8)\s+ignore\b/i, label: 'coverage ignore', jsOnly: true, hint: 'Test the code instead of hiding it from coverage.' },
  { rule: 'suppress/coverage', re: /#\s*(?:pragma\s*:\s*)?no\s*(cover|branch)\b/i, label: 'coverage ignore', pythonOnly: true, hint: 'Test the code instead of hiding it from coverage.' },
];

const JS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro)$/;
const COMMENTABLE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|astro|py|pyi)$/;

/**
 * Replaces each quoted string in a line with "". Scanned by hand in one pass: the regex this replaced
 * took exponential time on a quote followed by many backslashes. A quote with no closing match stays
 * as it is, and so does every later quote of its kind, since each of those was escaped in the scan
 * that failed and would fail the same way.
 */
function stripStrings(line: string): string {
  const parts: string[] = [];
  const unclosed = new Set<string>();
  let from = 0;
  for (let i = 0; i < line.length; i++) {
    const q = line[i]!;
    if ((q !== '"' && q !== "'" && q !== '`') || unclosed.has(q)) continue;
    let j = i + 1;
    while (j < line.length && line[j] !== q) j += line[j] === '\\' ? 2 : 1;
    if (j >= line.length) {
      unclosed.add(q);
      continue;
    }
    parts.push(line.slice(from, i), '""');
    i = j;
    from = j + 1;
  }
  parts.push(line.slice(from));
  return parts.join('');
}

interface CommentPart {
  text: string;
}

interface SourceView {
  lines: string[];
  comments: Map<number, CommentPart[]>;
  code: string[];
}

function lineAt(starts: number[], offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid]! <= offset) low = mid + 1;
    else high = mid - 1;
  }
  return Math.max(0, high);
}

/**
 * Views JavaScript and TypeScript as comments plus code. The TypeScript scanner knows that `//`
 * inside a string or regular expression is not a comment, which keeps prose and fixture strings
 * from becoming directives. Comment ranges are retained per line so a block comment can be found
 * even when only one of its lines was added.
 */
function jsView(text: string): SourceView {
  const lines = text.split('\n');
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const comments = new Map<number, CommentPart[]>();
  const ranges = new Map<number, Array<[number, number]>>();
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  for (;;) {
    const kind = scanner.scan();
    const start = scanner.getTokenPos();
    const end = scanner.getTextPos();
    if (kind === ts.SyntaxKind.EndOfFileToken) break;
    if (kind !== ts.SyntaxKind.SingleLineCommentTrivia && kind !== ts.SyntaxKind.MultiLineCommentTrivia) continue;
    let cursor = start;
    while (cursor < end) {
      const line = lineAt(starts, cursor);
      const next = starts[line + 1];
      const segmentEnd = next === undefined ? end : Math.min(next - 1, end);
      const lineStart = starts[line]!;
      const segment = text.slice(cursor, segmentEnd).replace(/\r$/, '');
      const list = comments.get(line) ?? [];
      list.push({ text: segment });
      comments.set(line, list);
      const lineRanges = ranges.get(line) ?? [];
      lineRanges.push([cursor - lineStart, segmentEnd - lineStart]);
      ranges.set(line, lineRanges);
      if (segmentEnd >= end) break;
      cursor = segmentEnd + 1;
    }
  }
  const code = lines.map((line, i) => {
    const lineRanges = ranges.get(i);
    if (!lineRanges) return stripStrings(line);
    // The scanner produces sorted, disjoint ranges. Copy each remaining span just once.
    const spans: string[] = [];
    let from = 0;
    for (const [start, end] of lineRanges) {
      spans.push(line.slice(from, start), ' ');
      from = end;
    }
    spans.push(line.slice(from));
    return stripStrings(spans.join(''));
  });
  return { lines, comments, code };
}

function sourceView(file: string, text: string): SourceView | null {
  return JS.test(file) ? jsView(text) : null;
}

function matches(p: Pattern, line: string, lineNo: number, view: SourceView | null): boolean {
  if (p.jsOnly) {
    if (!view) return false;
    if (p.code) return p.re.test(view.code[lineNo] ?? '');
    const parts = view.comments.get(lineNo) ?? [];
    if (p.lineOnly) return parts.length > 0 && p.re.test(line);
    return parts.some((part) => p.re.test(part.text));
  }
  return p.re.test(p.code ? (view?.code[lineNo] ?? stripStrings(line)) : line);
}

function count(lines: string[], p: Pattern, before: string | null, view: SourceView | null): number {
  let n = 0;
  lines.forEach((line, i) => {
    if (matches(p, line, i, view) && (!p.when || p.when(lines, i, before))) n++;
  });
  return n;
}

/** The patterns searched in a file: the JavaScript and Python ones, then those of any language whose files it is. */
function patternsFor(file: string): Pattern[] {
  const out: Pattern[] = [];
  if (COMMENTABLE.test(file)) {
    const isJs = JS.test(file);
    const isPython = /\.pyi?$/.test(file);
    out.push(...PATTERNS.filter((p) => (!p.jsOnly || isJs) && (!p.pythonOnly || isPython)));
  }
  for (const lang of LANGUAGES) if (lang.suppressions && (lang.suppressIn ?? lang.extensions).test(file)) out.push(...lang.suppressions);
  return out;
}

function checkFile(f: FileChange, out: Draft[], isTest: boolean) {
  if (f.status === 'deleted') return;
  const patterns = patternsFor(f.path);
  if (!patterns.length) return;
  const view = sourceView(f.path, f.after ?? '');
  const oldView = sourceView(f.path, f.before ?? '');
  const lines = view?.lines ?? f.after?.split('\n') ?? [];
  const oldLines = oldView?.lines ?? f.before?.split('\n') ?? [];
  const seenLines = new Set<string>();
  for (const p of patterns) {
    // In a test, @ts-expect-error checks that a type error exists, which is a test of the types.
    if (isTest && p.notInTests) continue;
    // Only count suppressions that are new, not ones that moved.
    if (count(lines, p, f.before, view) <= count(oldLines, p, f.before, oldView)) continue;
    for (const n of f.addedLines) {
      const line = lines[n - 1];
      if (line === undefined) continue;
      if (!matches(p, line, n - 1, view)) continue;
      if (p.when && !p.when(lines, n - 1, f.before)) continue;
      const lineKey = `${p.rule}:${n}`;
      if (seenLines.has(lineKey)) continue;
      seenLines.add(lineKey);
      out.push({
        rule: p.rule,
        severity: p.severity,
        file: f.path,
        line: n,
        message: `Added ${p.label} in ${f.path}.`,
        evidence: { after: clip(line, 140) },
        hint: p.hint,
        key: `${p.label}:${clip(line, 80)}`,
      });
    }
  }
}

export const suppressRules: RuleGroup = {
  name: 'suppression',
  rules: [
    { id: 'suppress/type-check', title: 'Type check silenced', severity: 'warning', description: 'New comments or code that silence the type checker or compiler: @ts-ignore, as any, # type: ignore, and their equivalents in other languages.' },
    { id: 'suppress/lint', title: 'Lint silenced', severity: 'warning', description: 'New comments that silence a linter: eslint-disable, noqa, //nolint, and their equivalents in other languages.' },
    { id: 'suppress/coverage', title: 'Coverage silenced', severity: 'warning', description: 'New comments that hide code from coverage: istanbul ignore, pragma: no cover, and their equivalents in other languages.' },
  ],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const f of ctx.files) checkFile(f, out, ctx.m.isTest(f.path));
    return out;
  },
};

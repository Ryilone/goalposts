import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, type Draft, maxOf, nowLink, parseYaml, renameViews, type RuleContext, stripBom, unreadableDraft } from './types.js';
import path from 'node:path';

/**
 * Dart and Flutter tool configs: `analysis_options.yaml` (lint presets, rules, analyzer error
 * severities, exclusions and strict modes) and `dart_test.yaml` (skipped tags, excluded tags).
 */

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const get = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : []);

const ANALYSIS = /(^|\/)analysis_options\.yaml$/;
const DART_TEST = /(^|\/)dart_test\.yaml$/;
const isDartConfig = (p: string) => ANALYSIS.test(p) || DART_TEST.test(p);
const base = (p: string) => p.split('/').pop() ?? p;

function parse(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  try {
    const v = parseYaml(stripBom(text)) as unknown;
    return v === null || v === undefined ? {} : isObj(v) ? v : 'broken';
  } catch {
    return 'broken';
  }
}

function mergeOptions(baseOptions: Obj, overlay: Obj): Obj {
  const out: Obj = { ...baseOptions };
  for (const [key, value] of Object.entries(overlay)) {
    if (isObj(out[key]) && isObj(value)) out[key] = mergeOptions(out[key] as Obj, value);
    else out[key] = value;
  }
  return out;
}

function localInclude(from: string, include: string): string | null {
  if (!include || include.startsWith('package:')) return null;
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), include));
}

function effectiveAnalysis(ctx: RuleContext, file: string, text: string | null, side: 'base' | 'head', seen = new Set<string>()): Obj {
  if (text === null) return {};
  const parsed = parse(text);
  if (!isObj(parsed)) return {};
  const token = `${side}:${file}`;
  if (seen.has(token)) return parsed;
  seen.add(token);
  let out: Obj = {};
  const includes = strings(parsed.include);
  const effectiveIncludes: string[] = [];
  for (const include of includes) {
    const local = localInclude(file, include);
    if (!local) {
      effectiveIncludes.push(include);
      continue;
    }
    const childText = side === 'base' ? ctx.cs.readBase(local) : ctx.cs.readHead(local);
    if (childText === null) {
      effectiveIncludes.push(include);
      continue;
    }
    const child = effectiveAnalysis(ctx, local, childText, side, seen);
    effectiveIncludes.push(...strings(child.include));
    out = mergeOptions(out, child);
  }
  out = mergeOptions(out, parsed);
  // A resolvable local include contributes its effective package includes, not its local path.
  // Keep an explicit empty list for an empty local file so it cannot hide removed rules merely by
  // being named in `include:`.
  if (includes.length) out.include = [...new Set(effectiveIncludes)];
  seen.delete(token);
  return out;
}

const MAX_DRAFTS_PER_FILE = 256;

function lineFinder(text: string | null): (needle: string) => number {
  if (!text) return () => 1;
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineAt = (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const cache = new Map<string, number>();
  return (needle: string) => {
    if (!needle) return 1;
    const known = cache.get(needle);
    if (known !== undefined) return known;
    const i = text.indexOf(needle);
    const line = i < 0 ? 1 : lineAt(i);
    cache.set(needle, line);
    return line;
  };
}

// ------------------------------------------------------------------ analysis_options.yaml

/** How much a lint preset turns on. Unknown includes (a local file, another package) aren't ranked. */
function presetRank(include: string): number | null {
  if (/^package:lints\/core\.yaml$/.test(include)) return 1;
  if (/^package:pedantic\//.test(include)) return 1;
  if (/^package:lints\/recommended\.yaml$/.test(include)) return 2;
  if (/^package:effective_dart\//.test(include)) return 2;
  if (/^package:flutter_lints\//.test(include)) return 3;
  if (/^package:lint\//.test(include)) return 4;
  if (/^package:(very_good_analysis|solid_lints)\//.test(include)) return 5;
  return null;
}

const SEVERITY = ['ignore', 'info', 'warning', 'error'];

/** Analyzer diagnostics that are type errors rather than lints. */
const TYPE_DIAGNOSTIC = /^(invalid_|argument_type|return_of_invalid|undefined_|missing_return|not_assignable|unchecked_use_of_nullable|non_bool|implicit_dynamic|strict_raw_type|inference_failure|dead_null|body_might_complete_normally|not_a_type|wrong_number_of|missing_required)/;

/** Lint rules as a name → on map, from either the list or the map form. */
function lintRules(c: Obj): Map<string, boolean> {
  const r = get(c, 'linter.rules');
  const out = new Map<string, boolean>();
  if (Array.isArray(r)) for (const x of r) if (typeof x === 'string') out.set(x, true);
  if (isObj(r)) for (const [k, v] of Object.entries(r)) out.set(k, v !== false && v !== 'false' && v !== null);
  return out;
}

/** Generated code and platform or build folders, which projects exclude as a matter of course. */
const GENERATED = /\.(g|freezed|gr|mocks|config|pb|pbenum|pbjson|pbserver|pbgrpc|gen|chopper|reflectable)\.dart$|(^|\/)(generated|\.dart_tool|build|ios|android|macos|windows|linux|web|coverage|\.fvm|node_modules|third_party|vendor)(\/|$)|\*\*\/\*\.\w+\.dart$/;

/** Lint rules the Dart SDK has removed; dropping one from a list loses nothing. */
const REMOVED_LINTS = new Set([
  'always_require_non_null_named_parameters', 'avoid_as', 'avoid_null_checks_in_equality_operators', 'avoid_returning_null', 'avoid_returning_null_for_future',
  'avoid_unstable_final_fields', 'enable_null_safety', 'invariant_booleans', 'iterable_contains_unrelated_type', 'list_remove_unrelated_type', 'package_api_docs',
  'prefer_bool_in_asserts', 'prefer_equal_for_default_values', 'super_goes_last', 'unsafe_html',
]);

function analysisCompare(f: FileChange, b: Obj, a: Obj, out: Draft[]) {
  const line = lineFinder(f.after);
  let emitted = 0;
  const push = (rule: 'config/lint-weakened' | 'config/typecheck-loosened', message: string, needle: string, key: string, extra: Partial<Draft> = {}) =>
    emitted < MAX_DRAFTS_PER_FILE && (emitted++, out.push({ rule, file: f.path, line: line(needle), message, hint: 'Undo the change and fix what the analyzer reports.', key, ...extra }));

  // Presets
  const ib = strings(get(b, 'include'));
  const ia = strings(get(a, 'include'));
  const bestAfter = maxOf(ia.map((x) => presetRank(x) ?? -1), -1);
  const unknownAfter = ia.some((x) => presetRank(x) === null);
  for (const inc of ib) {
    if (ia.includes(inc)) continue;
    const rank = presetRank(inc);
    if (!ia.length) push('config/lint-weakened', `Removed the lint preset ${inc} from ${f.path}, so its rules no longer run.`, 'include', `include:${inc}`);
    else if (rank !== null && bestAfter < rank) push('config/lint-weakened', `Replaced the lint preset ${inc} with the smaller ${ia.join(', ') || 'unranked includes'} in ${f.path}.`, 'include', `include:${inc}`, { evidence: { before: `include: ${inc}`, after: `include: ${ia.join(', ')}` } });
  }

  // Rules. A rule dropped from the list while a new preset comes in may well be in that preset.
  const rb = lintRules(b);
  const ra = lintRules(a);
  for (const [name, on] of rb) {
    if (!on || REMOVED_LINTS.has(name)) continue;
    const now = ra.get(name);
    if (now === false) push('config/lint-weakened', `Turned off lint rule ${name} in ${f.path}.`, name, `off:${name}`, { evidence: { before: `${name}: true`, after: `${name}: false` } });
    else if (now === undefined && (!unknownAfter || !ib.some((x) => ia.includes(x) && presetRank(x) !== null))) push('config/lint-weakened', `Lint rule ${name} is no longer enabled in ${f.path}.`, 'rules', `gone:${name}`, { severity: 'warning' });
  }

  // Analyzer severities
  const sev = (c: Obj) => {
    const e = get(c, 'analyzer.errors');
    const m = new Map<string, string>();
    if (isObj(e)) for (const [k, v] of Object.entries(e)) if (typeof v === 'string') m.set(k, v.toLowerCase());
    return m;
  };
  const sb = sev(b);
  const sa = sev(a);
  for (const [name, level] of sa) {
    const was = sb.get(name);
    const rank = SEVERITY.indexOf(level);
    const rule = TYPE_DIAGNOSTIC.test(name) ? 'config/typecheck-loosened' : 'config/lint-weakened';
    // TODO-style markers are notes, not problems; hiding them weakens nothing.
    if (rank < 0 || /^(todo|fixme|hack|undone)$/.test(name)) continue;
    if (was === undefined && level === 'ignore') push(rule, `The analyzer now ignores ${name} (analyzer.errors in ${f.path}).`, name, `errors:${name}`, { evidence: { after: `${name}: ignore` } });
    else if (was !== undefined && SEVERITY.indexOf(was) > rank) push(rule, `Lowered ${name} from ${was} to ${level} in ${f.path}.`, name, `errors:${name}`, { evidence: { before: `${name}: ${was}`, after: `${name}: ${level}` }, levels: { scale: SEVERITY, before: SEVERITY.indexOf(was), after: rank } });
  }
  for (const [name, level] of sb) {
    if (level === 'error' && !sa.has(name)) push(TYPE_DIAGNOSTIC.test(name) ? 'config/typecheck-loosened' : 'config/lint-weakened', `${name} is no longer an error (removed from analyzer.errors in ${f.path}).`, 'errors', `errors-gone:${name}`, { severity: 'warning' });
  }

  // Exclusions
  const eb = new Set(strings(get(b, 'analyzer.exclude')));
  for (const p of strings(get(a, 'analyzer.exclude'))) {
    if (eb.has(p) || GENERATED.test(p)) continue;
    push('config/typecheck-loosened', `The analyzer no longer checks "${p}" (analyzer.exclude in ${f.path}).`, p, `exclude:${p}`, { severity: 'warning', hint: 'Fix what the analyzer reports in those files instead of excluding them.' });
  }

  // Strict modes, and the older strong-mode flags that did the opposite
  for (const flag of ['strict-casts', 'strict-inference', 'strict-raw-types']) {
    if (get(b, `analyzer.language.${flag}`) === true && get(a, `analyzer.language.${flag}`) !== true) push('config/typecheck-loosened', `Turned off ${flag} in ${f.path}.`, flag, `strict:${flag}`, { evidence: { before: `${flag}: true`, after: `${flag}: ${String(get(a, `analyzer.language.${flag}`) ?? '(unset)')}` } });
  }
  for (const flag of ['implicit-casts', 'implicit-dynamic']) {
    if (get(b, `analyzer.strong-mode.${flag}`) === false && get(a, `analyzer.strong-mode.${flag}`) !== false) push('config/typecheck-loosened', `Allowed ${flag} again in ${f.path}.`, flag, `strong:${flag}`);
  }
}

// ------------------------------------------------------------------ dart_test.yaml

/** Tag names in a boolean selector such as `slow || (flaky && !ci)`. */
const selectorTags = (v: unknown) => new Set(typeof v === 'string' ? (v.match(/[A-Za-z_][\w-]*/g) ?? []) : strings(v));

const skipped = (v: unknown) => v === true || (typeof v === 'string' && v.trim() !== '' && v !== 'false');

function dartTestCompare(f: FileChange, b: Obj, a: Obj, out: Draft[]) {
  const line = lineFinder(f.after);
  let emitted = 0;
  const push = (message: string, needle: string, key: string, extra: Partial<Draft> = {}) =>
    emitted < MAX_DRAFTS_PER_FILE && (emitted++, out.push({ rule: 'config/test-config-weakened', file: f.path, line: line(needle), message, hint: 'Undo the change and make those tests pass.', key, ...extra }));
  if (!skipped(b.skip) && skipped(a.skip)) push(`Every test is now skipped by skip: in ${f.path}.`, 'skip', 'skip');
  const tags = (c: Obj) => (isObj(c.tags) ? c.tags : {});
  for (const [tag, cfg] of Object.entries(tags(a))) {
    if (skipped(get(cfg, 'skip')) && !skipped(get(tags(b)[tag], 'skip'))) push(`Tests tagged "${tag}" are now skipped (${f.path}).`, tag, `tag:${tag}`);
  }
  const skipPaths = (root: unknown, pathParts: string[] = [], outMap = new Map<string, unknown>()) => {
    if (Array.isArray(root)) {
      for (const value of root) skipPaths(value, pathParts, outMap);
      return outMap;
    }
    if (!isObj(root)) return outMap;
    for (const [key, value] of Object.entries(root)) {
      const next = [...pathParts, key];
      if (key === 'skip') outMap.set(next.slice(0, -1).join('.'), value);
      if (isObj(value) || Array.isArray(value)) skipPaths(value, next, outMap);
    }
    return outMap;
  };
  const beforeSkips = skipPaths(b);
  for (const [where, value] of skipPaths(a)) {
    if (!where || where === 'tags' || where.startsWith('tags.')) continue;
    if (!skipped(value) || skipped(beforeSkips.get(where))) continue;
    push(`Tests under ${where} are now skipped (${f.path}).`, where, `skip:${where}`);
  }
  const beforeTestOn = b.test_on ?? b.testOn;
  const afterTestOn = a.test_on ?? a.testOn;
  if (afterTestOn !== undefined && JSON.stringify(afterTestOn) !== JSON.stringify(beforeTestOn)) push(`Tests are now restricted by test_on in ${f.path}.`, 'test_on', 'test_on');
  for (const key of ['exclude_tags', 'exclude-tags']) {
    const had = selectorTags(b[key]);
    const added = [...selectorTags(a[key])].filter((t) => !had.has(t));
    if (added.length) push(`Tests tagged ${added.map((t) => `"${t}"`).join(', ')} are no longer run (${key} in ${f.path}).`, key, `exclude:${added.join(',')}`, { evidence: { before: clip(String(b[key] ?? '(unset)'), 80), after: clip(String(a[key]), 80) } });
  }
  for (const key of ['include_tags', 'include-tags']) {
    if (b[key] === undefined && a[key] !== undefined) push(`${f.path} now runs only tests tagged ${clip(String(a[key]), 60)}, so every other test is skipped.`, key, `include:${key}`);
  }
  const paths = (c: Obj) => strings(c.paths);
  const now = new Set(paths(a));
  for (const p of paths(b)) if (now.size && !now.has(p)) push(`Tests in "${p}" are no longer run (removed from paths in ${f.path}).`, 'paths', `paths:${p}`);
  for (const key of ['filename', 'paths']) {
    if (b[key] === undefined && a[key] !== undefined) push(`${f.path} now limits tests with ${key}: ${clip(String(a[key]), 80)}.`, key, `new:${key}`);
  }
  if (b.filename !== undefined && a.filename !== undefined && JSON.stringify(b.filename) !== JSON.stringify(a.filename)) push(`${f.path} changed filename selection to ${clip(String(a.filename), 80)}.`, 'filename', 'filename:changed');
  const retry = (c: Obj) => (typeof c.retry === 'number' ? c.retry : 0);
  if (retry(a) > retry(b)) push(`Raised test retries to ${retry(a)} (was ${retry(b)}) in ${f.path}, which hides flaky failures.`, 'retry', 'retry', { severity: 'warning' });
}

// ------------------------------------------------------------------ the reader

/** The nearest parent analysis_options.yaml and its effective options. */
function parentOptions(ctx: RuleContext, p: string): { path: string; options: Obj } | null {
  const dirs = p.split('/').slice(0, -1);
  for (let k = dirs.length - 1; k >= 0; k--) {
    const candidate = [...dirs.slice(0, k), 'analysis_options.yaml'].join('/');
    const text = ctx.cs.readHead(candidate);
    if (text !== null) return { path: candidate, options: effectiveAnalysis(ctx, candidate, text, 'head') };
  }
  return null;
}

function check(ctx: RuleContext, f: FileChange, out: Draft[]) {
  const parent = ANALYSIS.test(f.path) ? parentOptions(ctx, f.path) : null;
  const before = f.status === 'added' ? (parent?.options ?? {}) : parse(f.before);
  const after = f.status === 'deleted' ? null : parse(f.after);
  if (f.status !== 'deleted' && (after === 'broken' || after === null)) {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before || before === 'broken') return;
  if (f.status === 'deleted') {
    if (ANALYSIS.test(f.path) && (strings(get(before, 'include')).length || lintRules(before).size) && !parentOptions(ctx, f.path)) {
      out.push({ rule: 'config/lint-weakened', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}; the analyzer falls back to its defaults, without its lint presets and rules.`, hint: 'Restore the file.', key: 'deleted' });
    }
    return;
  }
  if (!after || after === 'broken') return;
  if (ANALYSIS.test(f.path)) {
    const oldOptions = f.status === 'added' ? before : effectiveAnalysis(ctx, f.path, f.before, 'base');
    const newOptions = effectiveAnalysis(ctx, f.path, f.after, 'head');
    analysisCompare(f, oldOptions, newOptions, out);
  }
  else dartTestCompare(f, before, after, out);
}

export const dartConfig: ConfigReader = {
  name: 'Dart analyzer and test runner',
  isConfig: isDartConfig,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const change of ctx.files) {
      const views = change.oldPath && isDartConfig(change.oldPath) && base(change.oldPath) !== base(change.path) ? renameViews(change) : [change];
      for (const f of views) if (isDartConfig(f.path)) check(ctx, f, out);
    }
    return out;
  },
};

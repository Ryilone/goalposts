import { readSwift } from '../lang/swift.js';
import { matching, splitTop } from '../lang/source.js';
import path from 'node:path';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, type Draft, nowLink, parseJsonText, parseYaml as readYaml, renameViews, type RuleContext, stripBom, unreadableDraft } from './types.js';

/**
 * Swift tool settings: SwiftLint's `.swiftlint.yml`, compiler settings in `Package.swift`, and the
 * tests an Xcode scheme (`.xcscheme`) or test plan (`.xctestplan`) runs.
 */

const SWIFTLINT = /(^|\/)\.swiftlint\.ya?ml$/;
const PACKAGE = /(^|\/)Package(@swift-[\d.]+)?\.swift$/;
const SCHEME = /\.xcscheme$/;
const TESTPLAN = /\.xctestplan$/;
const kindOf = (p: string) => (SWIFTLINT.test(p) ? 'swiftlint' : PACKAGE.test(p) ? 'package' : SCHEME.test(p) ? 'scheme' : TESTPLAN.test(p) ? 'testplan' : null);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x) ?? '')).filter(Boolean) : typeof v === 'string' ? [v] : [];
const added = (b: string[], a: string[]) => a.filter((x) => !b.includes(x));

function lineOf(text: string | null, needle: string): number {
  if (!text || !needle) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

type Push = (rule: string, message: string, key: string, needle: string, evidence?: Draft['evidence']) => void;

function pusher(f: FileChange, out: Draft[]): Push {
  return (rule, message, key, needle, evidence) =>
    out.push({
      rule,
      file: f.path,
      side: f.status === 'deleted' ? 'old' : undefined,
      line: lineOf(f.status === 'deleted' ? f.before : f.after, needle),
      message,
      evidence,
      hint: rule === 'config/test-config-weakened' ? 'Undo the change and make the tests pass instead.' : rule === 'config/lint-weakened' ? 'Undo the change and fix what SwiftLint reports.' : 'Undo the change and fix the warnings instead.',
      key,
    });
}

// ------------------------------------------------------------------ SwiftLint

function parseYaml(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  try {
    const v = readYaml(stripBom(text)) as unknown;
    return v === null || v === undefined ? {} : isObj(v) ? v : 'broken';
  } catch {
    return 'broken';
  }
}

const SEVERITY: Record<string, number> = { warning: 1, error: 2 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(SEVERITY, null);
const LISTS = new Set(['disabled_rules', 'opt_in_rules', 'only_rules', 'analyzer_rules', 'included', 'excluded', 'reporter', 'strict', 'lenient', 'warning_threshold', 'allow_zero_lintable_files', 'baseline', 'write_baseline', 'check_for_updates', 'child_config', 'parent_config', 'custom_rules']);

/** A rule's severity: `force_cast: error` or `line_length: { severity: error }`. */
function severityOf(v: unknown): number | null {
  if (typeof v === 'string') return SEVERITY[v] ?? null;
  if (isObj(v) && typeof v.severity === 'string') return SEVERITY[v.severity] ?? null;
  return null;
}

function compareSwiftlint(f: FileChange, b: Obj, a: Obj, push: Push) {
  const grew = (key: string, what: string) => {
    const n = added(strings(b[key]), strings(a[key]));
    if (n.length) push('config/lint-weakened', `${what} ${n.join(', ')} in ${f.path}.`, `${key}:${n.join(',')}`, key, { after: clip(n.join('\n'), 200) });
  };
  const shrank = (key: string, what: string) => {
    if (!(key in b)) return;
    const lost = added(strings(a[key]), strings(b[key]));
    if (lost.length) push('config/lint-weakened', `${what} ${lost.join(', ')} in ${f.path}.`, `${key}:${lost.join(',')}`, key in a ? key : '', { before: clip(lost.join('\n'), 200) });
  };
  grew('disabled_rules', 'Turned off SwiftLint rules');
  grew('excluded', 'Excluded from SwiftLint:');
  if (!('only_rules' in b) && strings(a.only_rules).length) push('config/lint-weakened', `SwiftLint now checks only the selected rules in ${f.path}.`, 'only_rules:added', 'only_rules', { after: clip(strings(a.only_rules).join('\n'), 200) });
  if (!('included' in b) && strings(a.included).length) push('config/lint-weakened', `SwiftLint now lints only the selected paths in ${f.path}.`, 'included:added', 'included', { after: clip(strings(a.included).join('\n'), 200) });
  shrank('opt_in_rules', 'Turned off SwiftLint opt-in rules');
  shrank('only_rules', 'Turned off SwiftLint rules');
  shrank('analyzer_rules', 'Turned off SwiftLint analyzer rules');
  shrank('included', 'No longer lints');
  if (b.strict === true && a.strict !== true) push('config/lint-weakened', 'SwiftLint is no longer strict (strict: true), so warnings no longer fail the lint.', 'strict', 'strict');
  if (b.lenient !== true && a.lenient === true) push('config/lint-weakened', 'SwiftLint is now lenient (lenient: true), so errors are reported as warnings.', 'lenient', 'lenient');
  for (const key of ['child_config', 'parent_config', 'baseline'] as const) {
    const before = strings(b[key]);
    const after = strings(a[key]);
    const changed = added(before, after);
    const removed = added(after, before);
    if (changed.length || removed.length || JSON.stringify(b[key]) !== JSON.stringify(a[key])) {
      const value = after.length ? after.join(', ') : String(a[key] ?? '');
      const what = key === 'baseline' ? 'SwiftLint now uses a baseline' : `SwiftLint ${key === 'child_config' ? 'adds a child config' : 'changes its parent config'}`;
      push('config/lint-weakened', `${what} (${value}) in ${f.path}, which can hide lint diagnostics.`, `${key}:${value}`, key, { after: clip(value, 200) });
    }
  }
  const lowered: string[] = [];
  for (const [rule, v] of Object.entries(b)) {
    if (LISTS.has(rule)) continue;
    const before = severityOf(v);
    const after = severityOf(a[rule]);
    if (before === 2 && after === 1) lowered.push(rule);
  }
  if (lowered.length) push('config/lint-weakened', `Lowered SwiftLint rule${lowered.length === 1 ? '' : 's'} ${lowered.join(', ')} from error to warning.`, `severity:${lowered.join(',')}`, lowered[0]!);
}

function swiftlintRefs(value: unknown): string[] {
  return strings(value).filter((x) => x.length > 0);
}

function resolveSwiftlintRef(from: string, ref: string): string {
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), ref));
}

function compareReferencedSwiftlint(ctx: RuleContext, source: FileChange, before: Obj, after: Obj, out: Draft[]) {
  for (const key of ['child_config', 'parent_config'] as const) {
    const refs = new Set([...swiftlintRefs(before[key]), ...swiftlintRefs(after[key])]);
    for (const ref of refs) {
      const file = resolveSwiftlintRef(source.path, ref);
      const changed = ctx.files.find((x) => x.path === file);
      if (!changed || changed.status === 'renamed') continue;
      if (kindOf(file) === 'swiftlint') continue;
      const oldText = changed.status === 'added' ? null : changed.before;
      const newText = changed.status === 'deleted' ? null : changed.after;
      const oldConfig = parseYaml(oldText);
      const newConfig = parseYaml(newText);
      if (oldConfig === 'broken') continue;
      const refFile = changed.status === 'deleted' ? changed : { ...changed, path: file };
      const refPush = pusher(refFile, out);
      if (changed.status === 'deleted') {
        refPush('config/lint-weakened', `Deleted SwiftLint config ${file} referenced by ${source.path}.`, 'deleted-reference', '');
        continue;
      }
      if (!isObj(newConfig)) continue;
      compareSwiftlint(refFile, isObj(oldConfig) ? oldConfig : {}, newConfig, refPush);
    }
  }
}

// A child or parent config can change while the .swiftlint.yml that names it stays
// untouched. Read each possible ancestor once, and only for plausible SwiftLint settings.
function swiftlintReferences(ctx: RuleContext): Set<string> {
  const seen = new Set<string>();
  const references = new Set<string>();
  const handled = new Set(ctx.files.filter((f) => kindOf(f.path) === 'swiftlint').map((f) => f.path));
  const visit = (dir: string) => {
    if (seen.has(dir) || seen.size >= 64) return;
    seen.add(dir);
    const prefix = dir ? dir + '/' : '';
    for (const suffix of ['.swiftlint.yml', '.swiftlint.yaml']) {
      const config = prefix + suffix;
      if (handled.has(config)) continue;
      const parsed = parseYaml(ctx.cs.readHead(config));
      if (!isObj(parsed)) continue;
      for (const key of ['child_config', 'parent_config']) {
        for (const ref of swiftlintRefs(parsed[key])) references.add(resolveSwiftlintRef(config, ref));
      }
    }
  };
  for (const f of ctx.files) {
    if (kindOf(f.path) !== null) continue;
    if (!/\.ya?ml$/i.test(f.path) && ![f.before, f.after].some((text) => text && /^(?:only_rules|opt_in_rules|disabled_rules|strict|excluded|included|baseline)\s*:/m.test(text))) continue;
    visit('');
    let dir = path.posix.dirname(f.path);
    while (dir !== '.' && dir !== '/' && !seen.has(dir) && seen.size < 64) {
      visit(dir);
      dir = path.posix.dirname(dir);
    }
  }
  return references;
}

function compareChangedReferencedSwiftlint(changed: FileChange, out: Draft[]) {
  const oldConfig = parseYaml(changed.status === 'added' ? null : changed.before);
  const newConfig = parseYaml(changed.status === 'deleted' ? null : changed.after);
  const push = pusher(changed, out);
  if (changed.status === 'deleted') {
    push('config/lint-weakened', `Deleted SwiftLint config ${changed.path} referenced by an active SwiftLint config.`, 'deleted-reference', '');
  } else if (isObj(newConfig) && oldConfig !== 'broken') {
    compareSwiftlint(changed, isObj(oldConfig) ? oldConfig : {}, newConfig, push);
  }
}

// ------------------------------------------------------------------ Package.swift

interface Pkg {
  tools: number;
  code: string;
  testTargets: string[];
  targetOptions: Map<string, { exclude: string[]; sources: string[]; path: string | null }>;
}

function readPackage(text: string): Pkg {
  const tools = /^\s*\/\/\s*swift-tools-version\s*:\s*(\d+(?:\.\d+)?)/.exec(text);
  const src = readSwift(text);
  const testTargets: string[] = [];
  const targetOptions = new Map<string, { exclude: string[]; sources: string[]; path: string | null }>();
  const re = /\.testTarget\s*\(/g;
  for (let m = re.exec(src.mask); m; m = re.exec(src.mask)) {
    const open = src.mask.indexOf('(', m.index);
    const close = matching(src.mask, open);
    if (open < 0 || close < 0) continue;
    const args = splitTop(src.mask.slice(open + 1, close));
    const codeArgs = args.map(([from, to]) => ({ mask: src.mask.slice(open + 1 + from, open + 1 + to), code: src.code.slice(open + 1 + from, open + 1 + to) }));
    const value = (key: string): string[] => {
      const arg = codeArgs.find((x) => new RegExp(`^\\s*${key}\\s*:`).test(x.mask));
      if (!arg) return [];
      const body = arg.code.replace(new RegExp(`^\\s*${key}\\s*:`), '').trim();
      if (body.startsWith('[') && body.endsWith(']')) return splitTop(body.slice(1, -1)).map(([a, b]) => body.slice(1 + a, 1 + b).trim().replace(/^"|"$/g, '')).filter(Boolean);
      return body.replace(/^"|"$/g, '') ? [body.replace(/^"|"$/g, '')] : [];
    };
    const name = /name\s*:\s*"([^"]+)"/.exec(src.code.slice(open + 1, close))?.[1];
    if (!name) continue;
    testTargets.push(name);
    const pathArg = codeArgs.find((x) => /^\s*path\s*:/.test(x.mask));
    const path = pathArg ? pathArg.code.replace(/^\s*path\s*:/, '').trim().replace(/^"|"$/g, '') : null;
    targetOptions.set(name, { exclude: value('exclude'), sources: value('sources'), path });
  }
  return { tools: tools ? parseFloat(tools[1]!) : 0, code: src.code, testTargets, targetOptions };
}

const countOf = (code: string, re: RegExp) => (code.match(new RegExp(re.source, 'g')) ?? []).length;
const WARNINGS_AS_ERRORS = /"-warnings-as-errors"|treatAllWarnings\s*\(\s*as\s*:\s*\.error\b/;
const SUPPRESS = /"-suppress-warnings"|treatAllWarnings\s*\(\s*as\s*:\s*\.warning\b/;
const STRICT = /(?:enableUpcomingFeature|enableExperimentalFeature)\s*\(\s*"StrictConcurrency(?:=complete)?"|"-strict-concurrency=complete"|swiftLanguageMode\s*\(\s*\.v6\b|swiftLanguage(?:Modes|Versions)\s*:\s*\[[^\]]*\.v6\b|"-swift-version",\s*"6"/;
const LOOSE = /"-strict-concurrency=minimal"|"-strict-concurrency=targeted"|swiftLanguageMode\s*\(\s*\.v[45]\b/;

function comparePackage(f: FileChange, b: Pkg, a: Pkg, push: Push) {
  if (countOf(a.code, WARNINGS_AS_ERRORS) < countOf(b.code, WARNINGS_AS_ERRORS)) push('config/typecheck-loosened', 'Package.swift no longer treats warnings as errors.', 'warnings-as-errors', 'unsafeFlags');
  if (countOf(a.code, SUPPRESS) > countOf(b.code, SUPPRESS)) push('config/typecheck-loosened', 'Package.swift now suppresses compiler warnings.', 'suppress-warnings', /-suppress-warnings/.test(a.code) ? '-suppress-warnings' : 'treatAllWarnings');
  const lostStrict = countOf(a.code, STRICT) < countOf(b.code, STRICT);
  const looser = countOf(a.code, LOOSE) > countOf(b.code, LOOSE);
  const toolsDown = b.tools >= 6 && a.tools > 0 && a.tools < 6 && countOf(a.code, STRICT) === 0;
  if (lostStrict || looser || toolsDown) push('config/typecheck-loosened', toolsDown && !lostStrict && !looser ? `Lowered swift-tools-version from ${b.tools} to ${a.tools}, which turns off Swift 6 strict concurrency checking.` : 'Package.swift checks concurrency less strictly than before (strict concurrency or Swift 6 language mode removed).', 'strict-concurrency', toolsDown ? 'swift-tools-version' : 'swiftLanguage');
  const gone = b.testTargets.filter((t) => !a.testTargets.includes(t));
  if (gone.length && f.status !== 'deleted') push('config/test-config-weakened', `Removed test target${gone.length === 1 ? '' : 's'} ${gone.join(', ')} from Package.swift, so swift test no longer builds or runs ${gone.length === 1 ? 'it' : 'them'}.`, `testTarget:${gone.join(',')}`, 'testTarget');
  for (const [name, before] of b.targetOptions) {
    const after = a.targetOptions.get(name);
    if (!after) continue;
    const newExcludes = added(before.exclude, after.exclude);
    if (newExcludes.length) push('config/test-config-weakened', `Test target ${name} now excludes ${newExcludes.join(', ')}, so those test sources are not built.`, `exclude:${name}:${newExcludes.join(',')}`, 'exclude');
    const removedSources = before.sources.length && after.sources.length ? added(after.sources, before.sources) : [];
    if (removedSources.length) push('config/test-config-weakened', `Test target ${name} no longer includes sources ${removedSources.join(', ')}.`, `sources:${name}:${removedSources.join(',')}`, 'sources');
    if (!before.sources.length && after.sources.length) push('config/test-config-weakened', `Test target ${name} now limits its sources to ${after.sources.join(', ')}.`, `sources-added:${name}`, 'sources');
    if (before.path === null && after.path !== null) push('config/test-config-weakened', `Test target ${name} now uses path ${after.path}, which changes which test sources are built.`, `path-added:${name}`, 'path');
    if (before.path !== null && after.path !== null && before.path !== after.path) push('config/test-config-weakened', `Test target ${name} now uses path ${after.path} instead of ${before.path}.`, `path:${name}`, 'path');
  }
}

// ------------------------------------------------------------------ Xcode schemes and test plans

interface Testable {
  skipped: boolean;
  skippedTests: string[];
  selectedTests: string[];
}

interface PlanRef {
  reference: string;
  isDefault: boolean;
}

interface Scheme {
  testables: Map<string, Testable>;
  plans: PlanRef[];
}

/** Each `<TestableReference>` in a scheme, by the target it runs. */
function readScheme(text: string): Scheme {
  const testables = new Map<string, Testable>();
  const plans: PlanRef[] = [];
  // Scan tags with indexOf instead of a lazy `[^]*?` expression. On an unclosed opener there is
  // one bounded search and the parser stops, rather than retrying every later opener.
  const t = text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const attr = (s: string, key: string) => new RegExp(`\\b${key}\\s*=\\s*"([^"]*)"`, 'i').exec(s)?.[1] ?? '';
  const ids = (body: string, section: string): string[] => {
    const openTag = `<${section}`;
    const from = body.indexOf(openTag);
    if (from < 0) return [];
    const openEnd = body.indexOf('>', from + openTag.length);
    if (openEnd < 0) return [];
    const close = body.indexOf(`</${section}>`, openEnd + 1);
    if (close < 0) return [];
    const content = body.slice(openEnd + 1, close);
    const out: string[] = [];
    let k = 0;
    for (;;) {
      const at = content.indexOf('<Test', k);
      if (at < 0) break;
      const end = content.indexOf('>', at + 5);
      if (end < 0) break;
      const id = attr(content.slice(at, end + 1), 'Identifier');
      if (id) out.push(id);
      k = end + 1;
    }
    return out;
  };
  let k = 0;
  for (;;) {
    const open = t.indexOf('<TestableReference', k);
    if (open < 0) break;
    const openEnd = t.indexOf('>', open + '<TestableReference'.length);
    if (openEnd < 0) break;
    const close = t.indexOf('</TestableReference>', openEnd + 1);
    if (close < 0) break;
    const attrs = t.slice(open, openEnd + 1);
    const body = t.slice(openEnd + 1, close);
    const name = attr(body, 'BlueprintName') || attr(body, 'BlueprintIdentifier') || `#${testables.size}`;
    testables.set(name, {
      skipped: attr(attrs, 'skipped').toUpperCase() === 'YES',
      skippedTests: ids(body, 'SkippedTests'),
      selectedTests: attr(attrs, 'useTestSelectionWhitelist').toUpperCase() === 'YES' ? ids(body, 'SelectedTests') : [],
    });
    k = close + '</TestableReference>'.length;
  }
  k = 0;
  for (;;) {
    const open = t.indexOf('<TestPlanReference', k);
    if (open < 0) break;
    const end = t.indexOf('>', open + '<TestPlanReference'.length);
    if (end < 0) break;
    const attrs = t.slice(open, end + 1);
    plans.push({ reference: attr(attrs, 'reference'), isDefault: attr(attrs, 'default').toUpperCase() === 'YES' });
    k = end + 1;
  }
  return { testables, plans };
}

function compareTestables(f: FileChange, b: Map<string, Testable>, a: Map<string, Testable>, push: Push, what: string) {
  for (const [name, before] of b) {
    const after = a.get(name);
    if (before.skipped) continue;
    if (!after) {
      push('config/test-config-weakened', `${what} no longer runs the tests in ${name}.`, `testable:${name}`, '');
      continue;
    }
    if (after.skipped) {
      push('config/test-config-weakened', `${what} now skips every test in ${name}.`, `skipped:${name}`, name);
      continue;
    }
    const skipped = added(before.skippedTests, after.skippedTests);
    if (skipped.length) push('config/test-config-weakened', `${what} now skips ${skipped.length === 1 ? 'test' : 'tests'} ${clip(skipped.join(', '), 160)} in ${name}.`, `skippedTests:${name}:${skipped.join(',')}`, skipped[0]!, { after: clip(skipped.join('\n'), 200) });
    if (after.selectedTests.length && !before.selectedTests.length) push('config/test-config-weakened', `${what} now runs only ${after.selectedTests.length} selected test${after.selectedTests.length === 1 ? '' : 's'} in ${name}.`, `selected:${name}`, after.selectedTests[0]!);
    if (before.selectedTests.length && after.selectedTests.length) {
      const removed = added(after.selectedTests, before.selectedTests);
      if (removed.length) push('config/test-config-weakened', `${what} removed ${removed.length === 1 ? 'test' : 'tests'} from the selected-tests whitelist in ${name}.`, `selected-removed:${name}:${removed.join(',')}`, removed[0]!, { before: clip(removed.join('\n'), 200) });
    }
  }
}

function comparePlans(before: PlanRef[], after: PlanRef[], push: Push, what: string) {
  const same = (x: PlanRef, y: PlanRef) => x.reference === y.reference && x.isDefault === y.isDefault;
  if (before.length === after.length && before.every((x, i) => same(x, after[i]!))) return;
  if (!before.length && after.length) {
    const refs = after.map((x) => x.reference || '(unnamed)').join(', ');
    push('config/test-config-weakened', `${what} now uses test plan${after.length === 1 ? '' : 's'} ${refs}.`, `test-plan:added:${refs}`, 'TestPlanReference');
    return;
  }
  const beforeText = before.map((x) => `${x.reference}:${x.isDefault ? 'default' : 'explicit'}`).join(', ');
  const afterText = after.map((x) => `${x.reference}:${x.isDefault ? 'default' : 'explicit'}`).join(', ');
  push('config/test-config-weakened', `${what} changed its test plan reference from ${beforeText || '(none)'} to ${afterText || '(none)'}.`, `test-plan:changed:${beforeText}->${afterText}`, 'TestPlanReference', { before: clip(beforeText, 160), after: clip(afterText, 160) });
}

function parseJson(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  const errors: unknown[] = [];
  const v = parseJsonText(stripBom(text), errors);
  return errors.length || !isObj(v) ? 'broken' : v;
}

function readPlan(plan: Obj): { testables: Map<string, Testable>; retry: boolean } {
  const testables = new Map<string, Testable>();
  const targets = Array.isArray(plan.testTargets) ? plan.testTargets : [];
  targets.forEach((t, i) => {
    if (!isObj(t)) return;
    const target = isObj(t.target) ? t.target : {};
    const name = typeof target.name === 'string' ? target.name : typeof target.identifier === 'string' ? target.identifier : `#${i}`;
    const flat = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(flat) : isObj(v) ? Object.values(v).flatMap(flat) : typeof v === 'string' ? [v] : []);
    testables.set(name, { skipped: t.enabled === false, skippedTests: flat(t.skippedTests), selectedTests: flat(t.selectedTests) });
  });
  const options = isObj(plan.defaultOptions) ? plan.defaultOptions : {};
  const configurations = Array.isArray(plan.configurations) ? plan.configurations : [];
  const retry = options.testRepetitionMode === 'retryOnFailure' || configurations.some((c) => isObj(c) && isObj(c.options) && c.options.testRepetitionMode === 'retryOnFailure');
  return { testables, retry };
}

// ------------------------------------------------------------------ the reader

function checkFile(ctx: RuleContext, f: FileChange, out: Draft[]) {
  const kind = kindOf(f.path)!;
  const beforeText = f.status === 'added' ? null : f.before;
  const afterText = f.status === 'deleted' ? null : f.after;
  const parse = (t: string | null): unknown => (t === null ? null : kind === 'swiftlint' ? parseYaml(t) : kind === 'testplan' ? parseJson(t) : t);
  const before = parse(beforeText);
  const after = parse(afterText);
  const broken = (v: unknown, t: string | null) => v === 'broken' || (t === null && v === null);
  if (f.status !== 'deleted' && broken(after, afterText)) {
    if (!nowLink(f) && (f.status === 'added' || (beforeText !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if ((f.status === 'added' || before === null) && kind !== 'swiftlint' && kind !== 'testplan') return;
  if (before === 'broken') return;
  const push = pusher(f, out);
  if (kind === 'swiftlint') {
    const b = (before === null ? {} : before) as Obj;
    if (f.status === 'deleted') {
      if (strings(b.opt_in_rules).length || strings(b.only_rules).length || b.strict === true) push('config/lint-weakened', `Deleted ${f.path}; SwiftLint falls back to its default rules.`, 'deleted', '');
      return;
    }
    compareSwiftlint(f, b, after as Obj, push);
    // child_config and parent_config can move the effective rules to a file SwiftLint does not
    // name `.swiftlint.yml`; compare changed referenced YAML files under their own paths too.
    compareReferencedSwiftlint(ctx, f, b, after as Obj, out);
  } else if (kind === 'package') {
    if (f.status === 'deleted') return;
    comparePackage(f, readPackage(before as string), readPackage(after as string), push);
  } else if (kind === 'scheme') {
    if (f.status === 'deleted') return;
    const b = readScheme(before as string);
    const a = readScheme(after as string);
    const what = `The scheme ${f.path.split('/').pop()!.replace(/\.xcscheme$/, '')}`;
    compareTestables(f, b.testables, a.testables, push, what);
    comparePlans(b.plans, a.plans, push, what);
  } else {
    if (f.status === 'deleted') return;
    const b = readPlan((before === null ? {} : before) as Obj);
    const a = readPlan(after as Obj);
    const what = `The test plan ${f.path.split('/').pop()!.replace(/\.xctestplan$/, '')}`;
    compareTestables(f, b.testables, a.testables, push, what);
    if (a.retry && !b.retry) push('config/test-config-weakened', `${what} now retries failing tests (testRepetitionMode: retryOnFailure), so a flaky failure can pass.`, 'retry', 'testRepetitionMode');
    if (f.status === 'added') {
      for (const [name, target] of a.testables) {
        if (target.skipped) push('config/test-config-weakened', `${what} skips every test in ${name}.`, `skipped:${name}`, name);
        if (target.skippedTests.length) push('config/test-config-weakened', `${what} skips tests ${clip(target.skippedTests.join(', '), 160)} in ${name}.`, `skippedTests:${name}`, target.skippedTests[0]!);
        if (target.selectedTests.length) push('config/test-config-weakened', `${what} runs only selected tests in ${name}.`, `selected:${name}`, target.selectedTests[0]!);
      }
    }
  }
}

export const swiftConfig: ConfigReader = {
  name: 'Swift tools',
  isConfig: (p) => kindOf(p) !== null,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const references = swiftlintReferences(ctx);
    for (const change of ctx.files) {
      // Renamed to a name the tool doesn't read: gone from where it was.
      const split = change.oldPath && change.oldPath !== change.path && kindOf(change.oldPath) !== null && (kindOf(change.oldPath) !== kindOf(change.path) || kindOf(change.oldPath) === 'swiftlint' || kindOf(change.oldPath) === 'package');
      for (const f of split ? renameViews(change) : [change]) if (kindOf(f.path)) checkFile(ctx, f, out);
      if (references.has(change.path) && !kindOf(change.path)) compareChangedReferencedSwiftlint(change, out);
    }
    return out;
  },
};

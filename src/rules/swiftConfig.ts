import { parse as parseJsonc } from 'jsonc-parser';
import YAML from 'yaml';
import { readSwift } from '../lang/swift.js';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, stripBom, unreadableDraft, type Draft, type RuleContext } from './types.js';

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
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))) : typeof v === 'string' ? [v] : []);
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
    const v = YAML.parse(stripBom(text)) as unknown;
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
  shrank('opt_in_rules', 'Turned off SwiftLint opt-in rules');
  shrank('only_rules', 'Turned off SwiftLint rules');
  shrank('analyzer_rules', 'Turned off SwiftLint analyzer rules');
  shrank('included', 'No longer lints');
  if (b.strict === true && a.strict !== true) push('config/lint-weakened', 'SwiftLint is no longer strict (strict: true), so warnings no longer fail the lint.', 'strict', 'strict');
  if (b.lenient !== true && a.lenient === true) push('config/lint-weakened', 'SwiftLint is now lenient (lenient: true), so errors are reported as warnings.', 'lenient', 'lenient');
  const lowered: string[] = [];
  for (const [rule, v] of Object.entries(b)) {
    if (LISTS.has(rule)) continue;
    const before = severityOf(v);
    const after = severityOf(a[rule]);
    if (before === 2 && after === 1) lowered.push(rule);
  }
  if (lowered.length) push('config/lint-weakened', `Lowered SwiftLint rule${lowered.length === 1 ? '' : 's'} ${lowered.join(', ')} from error to warning.`, `severity:${lowered.join(',')}`, lowered[0]!);
}

// ------------------------------------------------------------------ Package.swift

interface Pkg {
  tools: number;
  code: string;
  testTargets: string[];
}

function readPackage(text: string): Pkg {
  const tools = /^\s*\/\/\s*swift-tools-version\s*:\s*(\d+(?:\.\d+)?)/.exec(text);
  const src = readSwift(text);
  const testTargets: string[] = [];
  const re = /\.testTarget\s*\(\s*name\s*:\s*"([^"]+)"/g;
  for (let m = re.exec(src.code); m; m = re.exec(src.code)) testTargets.push(m[1]!);
  return { tools: tools ? parseFloat(tools[1]!) : 0, code: src.code, testTargets };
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
}

// ------------------------------------------------------------------ Xcode schemes and test plans

interface Testable {
  skipped: boolean;
  skippedTests: string[];
  selectedTests: string[];
}

/** Each `<TestableReference>` in a scheme, by the target it runs. */
function readScheme(text: string): Map<string, Testable> {
  const out = new Map<string, Testable>();
  const t = text.replace(/<!--[^]*?-->/g, '');
  const re = /<TestableReference\b([^>]*)>([^]*?)<\/TestableReference>/g;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const attrs = m[1]!;
    const body = m[2]!;
    const name = /BlueprintName\s*=\s*"([^"]*)"/.exec(body)?.[1] ?? /BlueprintIdentifier\s*=\s*"([^"]*)"/.exec(body)?.[1] ?? `#${out.size}`;
    const ids = (section: string) => {
      const s = new RegExp(`<${section}\\b[^>]*>([^]*?)</${section}>`).exec(body)?.[1] ?? '';
      return [...s.matchAll(/<Test\b[^>]*\bIdentifier\s*=\s*"([^"]*)"/g)].map((x) => x[1]!);
    };
    out.set(name, { skipped: /\bskipped\s*=\s*"YES"/i.test(attrs), skippedTests: ids('SkippedTests'), selectedTests: /useTestSelectionWhitelist\s*=\s*"YES"/i.test(attrs) ? ids('SelectedTests') : [] });
  }
  return out;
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
  }
}

function parseJson(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  const errors: unknown[] = [];
  const v = parseJsonc(stripBom(text), errors as never) as unknown;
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
  return { testables, retry: options.testRepetitionMode === 'retryOnFailure' };
}

// ------------------------------------------------------------------ the reader

function checkFile(f: FileChange, out: Draft[]) {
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
  if (f.status === 'added' || before === null || before === 'broken') return;
  const push = pusher(f, out);
  if (kind === 'swiftlint') {
    const b = before as Obj;
    if (f.status === 'deleted') {
      if (strings(b.opt_in_rules).length || strings(b.only_rules).length || b.strict === true) push('config/lint-weakened', `Deleted ${f.path}; SwiftLint falls back to its default rules.`, 'deleted', '');
      return;
    }
    compareSwiftlint(f, b, after as Obj, push);
  } else if (kind === 'package') {
    if (f.status === 'deleted') return;
    comparePackage(f, readPackage(before as string), readPackage(after as string), push);
  } else if (kind === 'scheme') {
    if (f.status === 'deleted') return;
    compareTestables(f, readScheme(before as string), readScheme(after as string), push, `The scheme ${f.path.split('/').pop()!.replace(/\.xcscheme$/, '')}`);
  } else {
    if (f.status === 'deleted') return;
    const b = readPlan(before as Obj);
    const a = readPlan(after as Obj);
    const what = `The test plan ${f.path.split('/').pop()!.replace(/\.xctestplan$/, '')}`;
    compareTestables(f, b.testables, a.testables, push, what);
    if (a.retry && !b.retry) push('config/test-config-weakened', `${what} now retries failing tests (testRepetitionMode: retryOnFailure), so a flaky failure can pass.`, 'retry', 'testRepetitionMode');
  }
}

export const swiftConfig: ConfigReader = {
  name: 'Swift tools',
  isConfig: (p) => kindOf(p) !== null,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const change of ctx.files) {
      // Renamed to a name the tool doesn't read: gone from where it was.
      const split = change.oldPath && change.oldPath !== change.path && kindOf(change.oldPath) !== null && (kindOf(change.oldPath) !== kindOf(change.path) || kindOf(change.oldPath) === 'swiftlint' || kindOf(change.oldPath) === 'package');
      for (const f of split ? renameViews(change) : [change]) if (kindOf(f.path)) checkFile(f, out);
    }
    return out;
  },
};

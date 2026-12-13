import { backtick, importStars, templated } from '../lang/jvm.js';
import { matching, quoted, raw, readSource, sliceEx, type Ex, type Lit, type Stmt, type Syntax } from '../lang/source.js';
import type { FileChange } from '../types.js';
import { compareFacts, noFacts, pushFact, type Facts, type Side } from './buildFacts.js';
import type { ConfigReader } from './langConfig.js';
import { BUILD_FIXTURE } from './mavenConfig.js';
import { clip, type Draft, nowLink, parseYaml as readYaml, renameViews, type RuleContext, stripBom, unreadableDraft } from './types.js';

/**
 * Gradle build scripts (Groovy and Kotlin), read as text: tests or check tasks turned off or no
 * longer failing the build, new test, lint and coverage exclusions, coverage minimums lowered,
 * warnings no longer errors. Also detekt's YAML config and ktlint's settings in .editorconfig.
 */

type Rule = Draft['rule'];

const GRADLE = /(^|\/)[\w.-]*\.gradle(\.kts)?$/;
const DETEKT = /(^|\/)(?:[\w.-]*detekt[\w.-]*|detekt\/[\w.-]+)\.ya?ml$/i;
const EDITORCONFIG = /(^|\/)\.editorconfig$/;

const isGradle = (p: string) => GRADLE.test(p) || DETEKT.test(p) || EDITORCONFIG.test(p);

// ------------------------------------------------------------------ reading Gradle scripts

function gradleLiteral(src: string, i: number): Lit | null {
  const c = src[i];
  if (c === '"') {
    const triple = src.startsWith('"""', i);
    return templated(src, i, triple ? '"""' : '"', { escapes: !triple, templates: true, inner: gradleLiteral });
  }
  if (c === "'") return src.startsWith("'''", i) ? raw(src, i + 3, "'''") : quoted(src, i, "'");
  if (c === '`') return backtick(src, i);
  return null;
}

const GRADLE_SYNTAX: Syntax = { lineComments: ['//'], blockComments: true, newlineEnds: true, literal: gradleLiteral };

/** Keep one unusually large script from making the structural walk unbounded. */
export const MAX_GRADLE_STATEMENTS = 4096;

const words = (code: string): string[] => code.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? [];

const lineOf = (text: string | null, needle: string): number => {
  if (!text) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
};

/** String literals in a piece of code. */
const strings = (code: string): string[] => [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)].map((m) => m[1] ?? m[2] ?? '');

/** Words that only pass a block on: `tasks.withType<Test>().configureEach { }`. */
const NOISE = new Set(['configureEach', 'all', 'configure', 'get', 'each', 'forEach', 'it', 'this', 'apply', 'run', 'also', 'with', 'matching', 'project', 'tasks', 'named', 'getByName', 'findByName', 'withType', 'register', 'create', 'getting', 'existing', 'by', 'val', 'def', 'class', 'java', 'type', 'task', 'maybeCreate', 'invoke']);

type Kind = 'test' | 'lint' | 'coverage';

const LINT_WORD = /^(?:checkstyle\w*|pmd\w*|cpd\w*|spotbugs\w*|findbugs\w*|detekt\w*|ktlint\w*|kotlinter\w*|lint|lint\w*Options|lint(?:Debug|Release|Kotlin|Vital)\w*|codenarc\w*|spotless\w*|errorprone|scalastyle\w*|scalafix\w*|SpotBugsTask|KtLintCheckTask|LintTask)$/i;
const COVERAGE_WORD = /^(?:jacoco\w*|Jacoco\w*|kover\w*|Kover\w*|scoverage\w*|coverage\w*)$/;
const TEST_WORD = /^(?:test|Test|check|testOptions|unitTests|testTask|AbstractTestTask|connectedCheck|\w+Test|\w+Tests)$/;

const kindOf = (w: string): Kind | null => (LINT_WORD.test(w) ? 'lint' : COVERAGE_WORD.test(w) ? 'coverage' : TEST_WORD.test(w) ? 'test' : null);

/** The innermost word that says what a setting belongs to: a test task, a lint tool, coverage. */
function owner(ctx: string[]): { kind: Kind; word: string } | null {
  for (let k = ctx.length - 1; k >= 0; k--) {
    const kind = kindOf(ctx[k]!);
    if (kind) return { kind, word: ctx[k]! };
  }
  return null;
}

/** The task a setting is on directly: `test { enabled = false }`, `tasks.test.enabled = false`. */
function directOwner(ctx: string[]): { kind: Kind; word: string } | null {
  let k = ctx.length - 1;
  while (k >= 0 && NOISE.has(ctx[k]!)) k--;
  if (k < 0) return null;
  const kind = kindOf(ctx[k]!);
  return kind ? { kind, word: ctx[k]! } : null;
}

interface Asg {
  lhs: string;
  value: string;
}

/** `a.b = v`, `a.b += v`, `a.b << v`, `a.b(v)`, `a.b.set(v)` or Groovy's `a.b v`. */
function assignment(e: Ex): Asg | null {
  const m = e.mask;
  let depth = 0;
  for (let k = 0; k < m.length; k++) {
    const c = m[k]!;
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (depth === 0) {
      if (m.startsWith('+=', k) || m.startsWith('<<', k)) return { lhs: e.code.slice(0, k), value: e.code.slice(k + 2) };
      if (c === '=' && m[k + 1] !== '=' && !'!<>=+-*/'.includes(m[k - 1] ?? '')) return { lhs: e.code.slice(0, k), value: e.code.slice(k + 1) };
    }
  }
  const call = /^[\w$.?]+\s*\(/.exec(m);
  if (call) {
    const close = matching(m, call[0].length - 1);
    if (close > 0) return { lhs: e.code.slice(0, call[0].length - 1), value: e.code.slice(call[0].length, close) };
  }
  const cmd = /^([\w$.]+)\s+(?=[\w"'[(!\-.\d])/.exec(m);
  if (cmd && !/^(?:val|var|def|if|else|return|import|apply|id|throw|for|while)$/.test(cmd[1]!)) return { lhs: e.code.slice(0, cmd[1]!.length), value: e.code.slice(cmd[0].length) };
  return null;
}

const ACCESSORS = new Set(['set', 'add', 'addAll', 'convention', 'value', 'assign', 'plusAssign', 'setFrom', 'from']);

const isTrue = (v: string) => /^\(?\s*true\s*\)?$/.test(v.trim());
const isFalse = (v: string) => /^\(?\s*false\s*\)?$/.test(v.trim());
const number = (v: string): number | null => {
  const m = /(?<![\w.])(\d+(?:\.\d+)?)/.exec(v);
  return m ? parseFloat(m[1]!) : null;
};

const EXCLUDE_PROP = /^(?:exclude|excludes|excludeTestsMatching|excludeTags|excludeTag|excludeCategories|excludeEngines|excludeGroups|excludePatterns|excludeClasses|excludeFilter|targetExclude|setExcludes)$/;
const INCLUDE_PROP = /^(?:include|includes|includeTestsMatching|includeTags|includeTag|includeCategories|includeEngines|includeGroups|setIncludes|filter)$/;
const WERROR = /(?<![\w-])(?:-Werror|-Xfatal-warnings|-Xwarnings-as-errors|-Wconf:any:error)(?![\w-])/g;

/** Tool names as their projects write them. */
const TOOLS: Array<[RegExp, string]> = [
  [/^lint/i, 'Android lint'], [/^checkstyle/i, 'Checkstyle'], [/^(pmd|cpd)/i, 'PMD'], [/^(spotbugs|findbugs)/i, 'SpotBugs'], [/^detekt/i, 'detekt'],
  [/^(ktlint|kotlinter)/i, 'ktlint'], [/^codenarc/i, 'CodeNarc'], [/^spotless/i, 'Spotless'], [/^errorprone/i, 'Error Prone'], [/^scalastyle/i, 'Scalastyle'],
  [/^scalafix/i, 'Scalafix'], [/^jacoco/i, 'JaCoCo'], [/^kover/i, 'Kover'], [/^scoverage/i, 'scoverage'],
];
const tool = (word: string) => TOOLS.find(([re]) => re.test(word))?.[1] ?? word;
const label = (o: { kind: Kind; word: string }) => (o.kind === 'test' ? `the ${o.word} task` : tool(o.word));
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

interface Scan {
  facts: Facts;
  /** Patterns a test task includes, so an exclusion that moves tests to another task isn't new. */
  includes: Set<string>;
  /** Include patterns grouped by their owning test task. */
  includeByOwner: Map<string, Set<string>>;
  /** Test task names present in this script, including tasks with no include filter. */
  testOwners: Set<string>;
}

interface VisitBudget {
  seen: number;
  truncated: boolean;
}

function* visit(stmts: Stmt[], path: string[], budget?: VisitBudget): Generator<{ s: Stmt; path: string[]; siblings: Stmt[] }> {
  for (const s of stmts) {
    if (budget && budget.seen >= MAX_GRADLE_STATEMENTS) {
      budget.truncated = true;
      return;
    }
    if (budget) budget.seen++;
    yield { s, path, siblings: stmts };
    for (const b of s.blocks) yield* visit(b.body, [...path, ...words(b.headCode)], budget);
  }
}

/** The counter and value a JaCoCo limit sits next to, or Kover's bound type. */
const limitLabels = new WeakMap<Stmt[], string[]>();

function limitLabel(siblings: Stmt[], args: string): string {
  let base = limitLabels.get(siblings);
  if (!base) {
    base = [];
    for (const x of siblings) {
      const m = /^(counter|value|metric|aggregation|coverageUnits|aggregationForGroup)\b\s*=?\s*(.*)$/.exec(x.code.trim());
      if (m) base.push(words(m[2]!).pop() ?? '');
    }
    limitLabels.set(siblings, base);
  }
  const parts = [...base];
  for (const w of words(args)) if (/^(LINE|BRANCH|INSTRUCTION|COMPLEXITY|METHOD|CLASS|COVEREDRATIO|MISSEDRATIO|COVERED_PERCENTAGE|MISSED_PERCENTAGE)$/.test(w)) parts.push(w);
  return parts.filter(Boolean).join(' ') || 'coverage';
}

function scanGradle(text: string): Scan | null {
  const src = readSource(importStars(stripBom(text)), GRADLE_SYNTAX);
  if (!src.ok) return null;
  const facts = noFacts();
  const includes = new Set<string>();
  const includeByOwner = new Map<string, Set<string>>();
  const testOwners = new Set<string>();
  const coverageFile = /jacoco|kover|scoverage/i.test(src.code);
  const weak = (key: string, rule: Rule, line: number, message: string, hint: string, severity?: Draft['severity']) => pushFact(facts, facts.weak, { key, rule, line, message, hint, severity });
  const strong = (key: string, rule: Rule, line: number, message: string, hint: string) => pushFact(facts, facts.strong, { key, rule, line, message, hint });
  const limit = (value: Facts['limits'][number]) => pushFact(facts, facts.limits, value);
  const ruleFor = (k: Kind): Rule => (k === 'lint' ? 'config/lint-weakened' : 'config/test-config-weakened');

  const budget: VisitBudget = { seen: 0, truncated: false };
  for (const { s, path, siblings } of visit(src.body, [], budget)) {
    const pathOwner = owner(path);
    if (pathOwner?.kind === 'test') testOwners.add(pathOwner.word);
    const headEnd = s.blocks[0] ? s.blocks[0].open - s.start : s.mask.length;
    const e = sliceEx({ code: s.code, mask: s.mask }, 0, headEnd);
    // onlyIf { false }
    if (/^onlyIf\s*(?:\(\s*\)\s*)?$/.test(e.mask) && s.blocks.length === 1 && /^\s*false\s*$/.test(s.code.slice(s.blocks[0]!.open - s.start + 1, s.blocks[0]!.close - s.start))) {
      const o = directOwner(path);
      if (o) weak(`disabled|${o.word}`, ruleFor(o.kind), s.line, `${cap(label(o))} never runs now (onlyIf { false }).`, 'Remove the condition and make the checks pass.');
      continue;
    }
    const a = assignment(e);
    if (!a) continue;
    // `val excludes: List<String> = ...`: the name, without the declaration or its type.
    const lhs = words(a.lhs.replace(/^\s*(?:(?:private|internal|public|final|static|lateinit)\s+)*(?:val|var|def)\s+/, '').replace(/:[^]*$/, ''));
    while (lhs.length > 1 && ACCESSORS.has(lhs.at(-1)!)) lhs.pop();
    const prop = lhs.pop();
    if (!prop) continue;
    const ctx = [...path, ...lhs];
    const o = owner(ctx);
    if (o?.kind === 'test') testOwners.add(o.word);
    const value = a.value.trim();

    if ((prop === 'ignoreFailures' || prop === 'isIgnoreFailures') && isTrue(value) && o) {
      weak(`ignoreFailures|${o.kind === 'test' ? o.word : tool(o.word)}`, ruleFor(o.kind), s.line, o.kind === 'test' ? `Failing tests no longer fail the build: ignoreFailures is now true for ${label(o)}.` : `${cap(tool(o.word))} findings no longer fail the build: ignoreFailures is now true.`, 'Remove the setting and fix the failures.');
    } else if ((prop === 'enabled' || prop === 'isEnabled') && isFalse(value)) {
      const d = directOwner(ctx);
      if (d && !ctx.some((w) => /^(reports?|html|xml|csv|sarif|txt|junitXml|outputs?)$/.test(w))) weak(`disabled|${d.word}`, ruleFor(d.kind), s.line, `${cap(label(d))} is now disabled (enabled = false).`, 'Turn it back on and make it pass.');
      else if (o?.kind === 'coverage' && ctx.includes('rule')) weak(`coverageRuleDisabled|${o.word}`, 'config/test-config-weakened', s.line, `${cap(tool(o.word))} coverage verification rule is now disabled (enabled = false).`, 'Keep the coverage rule enabled and add tests to meet it.');
    } else if (prop === 'failOnViolation' && isFalse(value) && o?.kind === 'coverage') {
      weak(`coverageFailOnViolation|${o.word}`, 'config/test-config-weakened', s.line, `${cap(tool(o.word))} coverage violations no longer fail the build (failOnViolation = false).`, 'Keep coverage violations failing the build and add tests to meet the minimum.');
    } else if (prop === 'warningInsteadOfFailure' && isTrue(value) && o?.kind === 'coverage') {
      weak(`coverageWarningInsteadOfFailure|${o.word}`, 'config/test-config-weakened', s.line, `${cap(tool(o.word))} coverage violations are now warnings instead of failures.`, 'Keep coverage violations failing the build and add tests to meet the minimum.');
    } else if (prop === 'onCheck' && isFalse(value) && o?.kind === 'coverage') {
      // Kover uses `onCheck = false` to keep verification out of the check lifecycle.
      weak(`coverageOnCheck|${o.word}`, 'config/test-config-weakened', s.line, `${cap(tool(o.word))} coverage verification no longer runs during the check (onCheck = false).`, 'Keep coverage verification on the check task.');
    } else if (prop === 'disabled' && isTrue(value) && o?.kind === 'coverage') {
      weak(`coverageDisabled|${o.word}`, 'config/test-config-weakened', s.line, `${cap(tool(o.word))} coverage verification is disabled.`, 'Keep coverage verification enabled and add tests to meet the minimum.');
    } else if (prop === 'excludedTaskNames' || (prop === 'exclude' && ctx.includes('startParameter'))) {
      for (const t of strings(value)) {
        const k = kindOf(t.replace(/^:/, '').split(':').pop() ?? t);
        if (k) weak(`excludedTask|${t}`, ruleFor(k), s.line, `The ${t} task is now left out of every build (excludedTaskNames).`, 'Remove the exclusion and make the task pass.');
      }
    } else if ((prop === 'abortOnError' || prop === 'isAbortOnError') && isFalse(value) && o?.kind === 'lint') {
      weak('abortOnError', 'config/lint-weakened', s.line, 'Android lint errors no longer fail the build (abortOnError = false).', 'Set it back to true and fix the lint errors.');
    } else if ((prop === 'ignoreWarnings' || prop === 'isIgnoreWarnings') && isTrue(value) && o?.kind === 'lint') {
      weak('ignoreWarnings', 'config/lint-weakened', s.line, 'Android lint now ignores warnings (ignoreWarnings = true).', 'Remove the setting and fix the warnings.');
    } else if ((prop === 'checkReleaseBuilds' || prop === 'isCheckReleaseBuilds') && isFalse(value) && o?.kind === 'lint') {
      weak('checkReleaseBuilds', 'config/lint-weakened', s.line, 'Android lint no longer checks release builds (checkReleaseBuilds = false).', 'Set it back to true.', 'warning');
    } else if ((prop === 'disable' || prop === 'disableAllChecks') && o?.kind === 'lint') {
      if (prop === 'disableAllChecks' && isTrue(value)) weak('disableAllChecks', 'config/lint-weakened', s.line, 'Error Prone checks are all turned off (disableAllChecks = true).', 'Remove the setting.');
      else for (const id of strings(value)) weak(`disable|${tool(o.word)}|${id}`, 'config/lint-weakened', s.line, `Turned off the ${tool(o.word)} check ${id}.`, 'Turn the check back on and fix what it reports.');
    } else if (prop === 'check' && /\bOFF\b/.test(value) && o?.kind === 'lint') {
      const id = strings(value)[0];
      if (id) weak(`disable|${tool(o.word)}|${id}`, 'config/lint-weakened', s.line, `Turned off the Error Prone check ${id}.`, 'Turn the check back on and fix what it reports.');
    } else if (prop === 'baseline' && o?.kind === 'lint') {
      weak(`baseline|${tool(o.word)}`, 'config/lint-weakened', s.line, `${cap(tool(o.word))} now reads a baseline file, so the issues listed in it no longer fail the build.`, 'Fix the issues instead of baselining them.', 'warning');
    } else if ((prop === 'suppressWarnings' && isTrue(value)) || ((prop === 'warnings' || prop === 'isWarnings') && isFalse(value) && ctx.includes('options'))) {
      weak('suppressWarnings', 'config/typecheck-loosened', s.line, 'Compiler warnings are now hidden.', 'Remove the setting and fix the warnings.');
    }

    // Exclusions
    // Kover: `excludes { classes("...") }`
    const excluding = EXCLUDE_PROP.test(prop) || ctx.includes('excludes');
    if (o && excluding && !ctx.includes('startParameter')) {
      for (const pattern of strings(value).filter(Boolean)) {
        weak(
          `exclude|${o.kind}|${pattern}`,
          ruleFor(o.kind),
          s.line,
          o.kind === 'test' ? `Added "${clip(pattern, 80)}" to what ${label(o)} leaves out.` : o.kind === 'coverage' ? `Added "${clip(pattern, 80)}" to the code left out of ${tool(o.word)} coverage.` : `Added "${clip(pattern, 80)}" to what ${tool(o.word)} leaves out.`,
          o.kind === 'coverage' ? 'Test the code instead of hiding it from coverage.' : 'Remove the exclusion and fix what it hides.',
          o.kind === 'coverage' ? 'warning' : undefined,
        );
      }
    } else if (o?.kind === 'test' && INCLUDE_PROP.test(prop)) {
      const ownerKey = o.word;
      const owned = includeByOwner.get(ownerKey) ?? new Set<string>();
      for (const pattern of strings(value)) {
        includes.add(pattern);
        owned.add(pattern);
      }
      includeByOwner.set(ownerKey, owned);
    }
    // Groovy's fileTree(dir: d, excludes: [...]) and lists of exclusions kept in a variable for coverage.
    for (const m of s.mask.matchAll(/\bexcludes?\s*:\s*/g)) {
      const at = m.index + m[0].length;
      const end = s.mask[at] === '[' ? matching(s.mask, at) + 1 : (/^[^,)]*/.exec(s.mask.slice(at))?.[0].length ?? 0) + at;
      const ownerHere = owner([...path, ...words(s.code.slice(0, m.index))]);
      if (ownerHere?.kind === 'coverage') for (const pattern of strings(s.code.slice(at, end))) weak(`exclude|coverage|${pattern}`, 'config/test-config-weakened', s.line, `Added "${clip(pattern, 80)}" to the code left out of coverage.`, 'Test the code instead of hiding it from coverage.', 'warning');
    }
    if (!o && coverageFile && /exclu|fileFilter/i.test(prop) && path.length === 0) {
      for (const pattern of strings(value)) weak(`exclude|coverage|${pattern}`, 'config/test-config-weakened', s.line, `Added "${clip(pattern, 80)}" to the code left out of coverage.`, 'Test the code instead of hiding it from coverage.', 'warning');
    }

    // Numbers that bound a check
    const n = number(value);
    if (n !== null && o?.kind === 'coverage' && /^(?:minimum|minValue|minBound|minimumRate|minimumCoverage)$/.test(prop)) {
      const lbl = limitLabel(siblings, value);
      limit({ key: `coverage|${o.word.replace(/^(jacoco|kover|scoverage).*$/i, '$1').toLowerCase()}|${lbl}`, what: `the ${/kover/i.test(o.word) ? 'Kover' : /scoverage/i.test(o.word) ? 'scoverage' : 'JaCoCo'} minimum for ${lbl}`, value: n > 1 ? n / 100 : n, line: s.line, dir: 'min', rule: 'config/test-config-weakened', hint: 'Restore the minimum and add tests to meet it.' });
    } else if (n !== null && o?.kind === 'lint' && /^(?:maxErrors|maxWarnings|maxIssues|maxViolations)$/.test(prop)) {
      limit({ key: `${prop}|${tool(o.word)}`, what: `the ${prop} allowed by ${tool(o.word)}`, value: n, line: s.line, dir: 'max', dflt: prop === 'maxWarnings' ? undefined : 0, rule: 'config/lint-weakened', hint: 'Restore the limit and fix the issues.' });
    } else if (n !== null && /^(?:maxRetries|maxFailures)$/.test(prop) && ctx.some((w) => /^(retry|testRetry|flakyTestRetry)$/.test(w))) {
      if (prop === 'maxRetries') limit({ key: 'retries', what: 'the number of times a failing test is retried', value: n, line: s.line, dir: 'max', dflt: 0, rule: 'config/test-config-weakened', severity: 'warning', hint: 'Fix the flaky tests instead of retrying them.' });
    }

    // Warnings as errors
    if ((prop === 'allWarningsAsErrors' || prop === 'warningsAsErrors' || prop === 'isWarningsAsErrors') && isTrue(value)) {
      const lint = o?.kind === 'lint';
      strong(lint ? 'lintWarningsAsErrors' : 'werror', lint ? 'config/lint-weakened' : 'config/typecheck-loosened', s.line, lint ? 'Lint warnings no longer fail the build: warningsAsErrors was removed.' : 'Compiler warnings no longer fail the build: allWarningsAsErrors was removed.', 'Restore it and fix the warnings.');
    }
  }
  if (budget.truncated) facts.incomplete = true;
  const flagBudget: VisitBudget = { seen: 0, truncated: false };
  for (const s of visit(src.body, [], flagBudget)) {
    for (const lit of strings(s.s.blocks[0] ? s.s.code.slice(0, s.s.blocks[0].open - s.s.start) : s.s.code)) {
      for (const flag of lit.match(WERROR) ?? []) strong('werror', 'config/typecheck-loosened', s.s.line, `Compiler warnings no longer fail the build: ${flag} was removed.`, 'Restore it and fix the warnings.');
    }
  }
  if (flagBudget.truncated) facts.incomplete = true;
  return { facts, includes, includeByOwner, testOwners };
}

// ------------------------------------------------------------------ detekt and .editorconfig

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function parseYaml(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  try {
    const v = readYaml(stripBom(text)) as unknown;
    return v === null || v === undefined ? {} : isObj(v) ? v : 'broken';
  } catch {
    return 'broken';
  }
}

const THRESHOLD = /^(?:threshold|maxLineLength|max[A-Z]\w*|allowed[A-Z]\w*(?:Count|Length|Depth|Lines|Statements))$/;

function compareDetekt(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const file = f.path;
  const line = (needle: string) => {
    const i = f.after?.indexOf(needle) ?? -1;
    return i < 0 ? 1 : f.after!.slice(0, i).split('\n').length;
  };
  const push = (message: string, key: string, at: number, hint = 'Undo the change and fix what detekt reports.') => out.push({ rule: 'config/lint-weakened', file, line: at, message, hint, key });
  const maxB = Number((before.build as Obj | undefined)?.maxIssues ?? 0);
  const maxA = Number((after.build as Obj | undefined)?.maxIssues ?? 0);
  if (Number.isFinite(maxA) && Number.isFinite(maxB) && maxA > maxB) push(`detekt now allows ${maxA} issues before failing (maxIssues was ${maxB}).`, 'maxIssues', line('maxIssues'));
  if ((before.config as Obj | undefined)?.warningsAsErrors === true && (after.config as Obj | undefined)?.warningsAsErrors !== true) push('detekt warnings no longer fail the build: warningsAsErrors was removed.', 'warningsAsErrors', line('config:'));
  for (const [set, rulesA] of Object.entries(after)) {
    if (!isObj(rulesA) || set === 'build' || set === 'config' || set === 'processors' || set === 'console-reports' || set === 'output-reports') continue;
    const rulesB = isObj(before[set]) ? (before[set] as Obj) : undefined;
    if (rulesA.active === false && rulesB?.active !== false) push(`Turned off the detekt rule set ${set}.`, `set:${set}`, line(`${set}:`));
    const excludedB = new Set(Array.isArray(rulesB?.excludes) ? (rulesB!.excludes as unknown[]).map(String) : []);
    for (const x of Array.isArray(rulesA.excludes) ? (rulesA.excludes as unknown[]).map(String) : []) if (!excludedB.has(x)) push(`Added "${clip(x, 80)}" to the files detekt's ${set} rules leave out.`, `exclude:${set}:${x}`, line(x));
    for (const [rule, cfgA] of Object.entries(rulesA)) {
      if (!isObj(cfgA)) continue;
      const cfgB = isObj(rulesB?.[rule]) ? (rulesB![rule] as Obj) : undefined;
      if (cfgA.active === false && cfgB?.active !== false) push(`Turned off the detekt rule ${set}.${rule}.`, `rule:${set}.${rule}`, line(`${rule}:`));
      const exB = new Set(Array.isArray(cfgB?.excludes) ? (cfgB!.excludes as unknown[]).map(String) : []);
      for (const x of Array.isArray(cfgA.excludes) ? (cfgA.excludes as unknown[]).map(String) : []) if (!exB.has(x)) push(`Added "${clip(x, 80)}" to the files detekt's ${rule} rule leaves out.`, `exclude:${set}.${rule}:${x}`, line(x));
      for (const [k, v] of Object.entries(cfgA)) {
        const was = cfgB?.[k];
        if (THRESHOLD.test(k) && typeof v === 'number' && typeof was === 'number' && v > was) push(`Raised detekt's ${set}.${rule}.${k} from ${was} to ${v}.`, `threshold:${set}.${rule}.${k}`, line(`${k}:`));
      }
    }
  }
}

/** ktlint rules turned off in .editorconfig: `ktlint_standard_x = disabled`, `ktlint_standard = disabled`, the old `disabled_rules`. */
function ktlintOff(text: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!text) return out;
  text.split('\n').forEach((l, i) => {
    const m = /^\s*(ktlint_[\w-]+)\s*=\s*disabled\s*$/.exec(l);
    if (m) out.set(m[1]!, i + 1);
    const old = /^\s*(?:ktlint_)?disabled_rules\s*=\s*(.*)$/.exec(l);
    if (old) for (const r of old[1]!.split(',').map((x) => x.trim()).filter(Boolean)) out.set(r, i + 1);
  });
  return out;
}

// ------------------------------------------------------------------ the reader

export const gradleConfig: ConfigReader = {
  name: 'Gradle, detekt and ktlint',
  isConfig: isGradle,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const sides: Side[] = [];
    const includes = new Set<string>();
    for (const change of ctx.files) {
      const views = change.oldPath && isGradle(change.oldPath) && !isGradle(change.path) ? renameViews(change) : [change];
      for (const f of views) {
        if (!isGradle(f.path) || BUILD_FIXTURE.test(f.path)) continue;
        if (EDITORCONFIG.test(f.path)) {
          if (f.status === 'deleted') continue;
          const before = ktlintOff(f.status === 'added' ? null : f.before);
          for (const [r, line] of ktlintOff(f.after)) if (!before.has(r)) out.push({ rule: 'config/lint-weakened', file: f.path, line, message: `Turned off the ktlint rule ${r.replace(/^ktlint_/, '')} in ${f.path}.`, hint: 'Turn the rule back on and fix what it reports.', key: `ktlint:${r}` });
          continue;
        }
        if (DETEKT.test(f.path)) {
          const before = f.status === 'added' ? null : parseYaml(f.before);
          const after = f.status === 'deleted' ? null : parseYaml(f.after);
          if (after === 'broken') {
            if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
            continue;
          }
          if (before && before !== 'broken' && after) compareDetekt(f, before, after, out);
          continue;
        }
        const before = f.status === 'added' || f.before === null ? null : scanGradle(f.before);
        const after = f.status === 'deleted' || f.after === null ? null : scanGradle(f.after);
        if (!before && !after) continue;
        for (const p of after?.includes ?? []) includes.add(p);
        // A newly added include narrows an existing test task. A new task's initial include is
        // intentional selection, so only compare a task that existed on the old side.
        if (before && after && f.status !== 'added') {
          for (const [ownerName, patterns] of after.includeByOwner) {
            const escapedOwner = ownerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const declaredBefore = before.testOwners.has(ownerName) || new RegExp(`(?:tasks\\.)?${escapedOwner}\\s*\\{`).test(f.before ?? '');
            if (!declaredBefore || (before.includeByOwner.get(ownerName)?.size ?? 0) !== 0) continue;
            for (const pattern of patterns) {
              pushFact(after.facts, after.facts.weak, {
                key: `include|${ownerName}|${pattern}`,
                rule: 'config/test-config-weakened',
                line: lineOf(f.after, pattern),
                message: `Added an include filter "${clip(pattern, 80)}" to the ${ownerName} task, so other tests no longer run.`,
                hint: 'Remove the include filter and make every test run.',
              });
            }
          }
        }
        sides.push({ f, before: before?.facts ?? null, after: after?.facts ?? null });
      }
    }
    // An exclusion whose pattern another test task now includes moved those tests there.
    for (const s of sides) if (s.after) s.after.weak = s.after.weak.filter((x) => !(x.key.startsWith('exclude|test|') && includes.has(x.key.slice('exclude|test|'.length))));
    out.push(...compareFacts(sides));
    return out;
  },
};

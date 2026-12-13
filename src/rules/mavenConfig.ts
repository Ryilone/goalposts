import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, unreadableDraft, type Draft, type RuleContext } from './types.js';
import { canonical, child, childText, parseXml, walkXml, type XmlNode } from './xml.js';

/**
 * Maven and the XML files of the JVM's check tools: pom.xml (tests skipped or their failures
 * ignored, Surefire and Failsafe exclusions, check plugins skipped or no longer failing the build,
 * JaCoCo minimums, compiler warnings as errors), .mvn/maven.config, Checkstyle suppression files
 * and SpotBugs exclude filters.
 */

type Rule = Draft['rule'];

const POM = /(^|\/)pom\.xml$/;
const MAVEN_CONFIG = /(^|\/)\.mvn\/maven\.config$/;
const JVM_CONFIG = /(^|\/)\.mvn\/jvm\.config$/;
const CHECKSTYLE_SUPPRESSIONS = /(^|\/)(?:[\w.-]*checkstyle[\w.-]*suppress[\w.-]*|[\w.-]*suppress[\w.-]*checkstyle[\w.-]*|suppressions?)\.xml$|(^|\/)checkstyle\/[\w.-]*suppress[\w.-]*\.xml$/i;
const SPOTBUGS_FILTER = /(^|\/)(?:spotbugs|findbugs)[\w.-]*\.xml$|(^|\/)(?:spotbugs|findbugs)\/[\w.-]*(?:exclude|filter)[\w.-]*\.xml$|(^|\/)[\w.-]*(?:exclude|filter)[\w.-]*(?:spotbugs|findbugs)[\w.-]*\.xml$/i;

/**
 * Build files that are inputs for tests, not the project's build: Maven Invoker projects in src/it,
 * Gradle TestKit projects and fixtures under src/<set>/resources, and fixture folders.
 */
export const BUILD_FIXTURE = /(^|\/)(?:src\/it|src\/[\w-]+\/resources|fixtures?|__fixtures__|testdata|test-data|test-projects?|testProjects?)\//;

/** SpotBugs include filters list what to report, so a new entry there reports more, not less. */
const isSpotbugsExclude = (p: string) => SPOTBUGS_FILTER.test(p) && !/include/i.test(p.split('/').pop() ?? '');

const isMaven = (p: string) => POM.test(p) || MAVEN_CONFIG.test(p) || JVM_CONFIG.test(p) || CHECKSTYLE_SUPPRESSIONS.test(p) || isSpotbugsExclude(p);

const TEST_PLUGINS = /^maven-(surefire|failsafe)-plugin$/;
const LINT_PLUGINS = /checkstyle|spotbugs|findbugs|pmd|spotless|ktlint|detekt|scalastyle|scalafmt|errorprone|enforcer/;
/** Plugins whose exclusions hide code from a check. The Enforcer's excludes list banned dependencies, so they aren't here. */
const EXCLUDING_PLUGINS = /checkstyle|spotbugs|findbugs|pmd|spotless|ktlint|detekt|scalastyle/;
const COVERAGE_PLUGINS = /jacoco|scoverage|kover|cobertura/;

/** Properties and plugin settings that turn a check off when true. */
const SKIP_PROPERTIES: Record<string, [Rule, string]> = {
  skipTests: ['config/test-config-weakened', 'tests are skipped'],
  'maven.test.skip': ['config/test-config-weakened', 'tests are neither compiled nor run'],
  'maven.test.skip.exec': ['config/test-config-weakened', 'test execution is skipped'],
  skipITs: ['config/test-config-weakened', 'integration tests are skipped'],
  'maven.test.failure.ignore': ['config/test-config-weakened', 'failing tests no longer fail the build'],
  'checkstyle.skip': ['config/lint-weakened', 'Checkstyle is skipped'],
  'spotbugs.skip': ['config/lint-weakened', 'SpotBugs is skipped'],
  'findbugs.skip': ['config/lint-weakened', 'FindBugs is skipped'],
  'pmd.skip': ['config/lint-weakened', 'PMD is skipped'],
  'cpd.skip': ['config/lint-weakened', 'PMD copy-paste detection is skipped'],
  'spotless.check.skip': ['config/lint-weakened', 'the Spotless check is skipped'],
  'spotless.skip': ['config/lint-weakened', 'Spotless is skipped'],
  'maven.javadoc.skip': ['config/lint-weakened', 'Javadoc checks are skipped'],
  'dependency-check.skip': ['config/lint-weakened', 'dependency checks are skipped'],
  'detekt.skip': ['config/lint-weakened', 'detekt is skipped'],
  'ktlint.skip': ['config/lint-weakened', 'ktlint is skipped'],
  'scalastyle.skip': ['config/lint-weakened', 'Scalastyle is skipped'],
  'enforcer.skip': ['config/lint-weakened', 'the Enforcer rules are skipped'],
  'jacoco.skip': ['config/test-config-weakened', 'JaCoCo coverage is skipped'],
  'scoverage.skip': ['config/test-config-weakened', 'scoverage is skipped'],
  'kover.skip': ['config/test-config-weakened', 'Kover coverage is skipped'],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(SKIP_PROPERTIES, null);

/** Settings that make a check fail the build, with their default. */
const FAIL_SETTINGS: Record<string, boolean> = { failOnViolation: true, failsOnError: false, failOnError: true, haltOnFailure: true, failOnWarning: false };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(FAIL_SETTINGS, null);

interface Facts {
  complete: boolean;
  /** Switches set to true that turn a check off. */
  skips: Map<string, { rule: Rule; what: string; line: number; where: string; severity?: Draft['severity'] }>;
  /** Settings that make a check fail the build: key → value. */
  fails: Map<string, { value: boolean; rule: Rule; name: string; line: number; where: string; dflt: boolean; severity?: Draft['severity'] }>;
  /** Exclusion patterns: key → description. */
  excludes: Map<string, { rule: Rule; tool: string; pattern: string; line: number; severity?: Draft['severity'] }>;
  /** JaCoCo limits: key → bound. */
  limits: Map<string, { min?: number; max?: number; line: number; label: string }>;
  /** How many compiler arguments or settings make warnings errors. */
  werror: number;
  /** The plugins that make warnings errors. */
  werrorIn: Set<string>;
  errorProne: { on: number; off: Map<string, number> };
  reruns: number;
  maxViolations: Map<string, number>;
  /** Test-selection entries added to Surefire/Failsafe plugins. */
  testSelections: Map<string, { name: string; value: string; line: number; where: string; severity?: Draft['severity'] }>;
  /** Plugins and executions that disappeared or were bound to phase none. */
  plugins: Map<string, { artifact: string; line: number; severity?: Draft['severity'] }>;
  goals: Map<string, { artifact: string; goal: string; line: number; disabled: boolean; severity?: Draft['severity'] }>;
  disabledExecutions: Map<string, { artifact: string; line: number; severity?: Draft['severity'] }>;
  modules: Map<string, number>;
  parent: { groupId: string; artifactId: string; version: string; line: number } | null;
  unknowns: Map<string, { rule: Rule; line: number; where: string; reference?: string; severity?: Draft['severity'] }>;
}

const truthy = (v: string | undefined) => v !== undefined && /^true$/i.test(v.trim());
const falsy = (v: string | undefined) => v !== undefined && /^false$/i.test(v.trim());
const POM_WORK_LIMIT = 250_000;
const POM_DEADLINE_MS = 100;

/** A coverage bound such as `0.80` or `80%`, as a ratio. */
function ratio(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  const m = /^(-?\d+(?:\.\d+)?)\s*(%?)$/.exec(t);
  if (!m) return undefined;
  const n = parseFloat(m[1]!);
  return m[2] ? n / 100 : n;
}

function pomFacts(doc: XmlNode): Facts {
  const facts: Facts = {
    complete: true, skips: new Map(), fails: new Map(), excludes: new Map(), limits: new Map(), werror: 0, werrorIn: new Set(), errorProne: { on: 0, off: new Map() }, reruns: 0, maxViolations: new Map(),
    testSelections: new Map(), plugins: new Map(), goals: new Map(), disabledExecutions: new Map(), modules: new Map(), parent: null, unknowns: new Map(),
  };
  const props = new Map<string, string>();
  const profileActive = (profile: XmlNode | undefined): boolean => {
    if (!profile) return true;
    const activation = child(profile, 'activation');
    return !!activation && (truthy(childText(activation, 'activeByDefault')) || !!activation.children.find((x) => x.name !== 'activeByDefault'));
  };
  const started = Date.now();
  let work = 0;
  for (const { node, ancestors } of walkXml(doc)) {
    if (++work > POM_WORK_LIMIT || (work % 1024 === 0 && Date.now() - started > POM_DEADLINE_MS)) {
      facts.complete = false;
      break;
    }
    if (ancestors.at(-1)?.name !== 'properties') continue;
    const profile = [...ancestors].reverse().find((a) => a.name === 'profile');
    if (profileActive(profile)) props.set(node.name, node.text.trim());
  }
  const value = (n: XmlNode): string => {
    const resolve = (input: string, open: Set<string>, depth: number): string => {
      if (depth > 32) return input;
      return input.replace(/\$\{([^}]+)\}/g, (whole, name: string) => {
        const replacement = props.get(name);
        if (replacement === undefined || open.has(name)) return whole;
        const next = new Set(open);
        next.add(name);
        return resolve(replacement, next, depth + 1);
      });
    };
    return resolve(n.text.trim(), new Set(), 0);
  };
  for (const module of child(doc, 'modules')?.children ?? []) if (module.name === 'module') facts.modules.set(value(module), module.line);
  const parentNode = child(doc, 'parent');
  if (parentNode) facts.parent = {
    groupId: value(child(parentNode, 'groupId') ?? ({ text: '', name: '', attrs: {}, children: [], line: parentNode.line } as XmlNode)),
    artifactId: value(child(parentNode, 'artifactId') ?? ({ text: '', name: '', attrs: {}, children: [], line: parentNode.line } as XmlNode)),
    version: value(child(parentNode, 'version') ?? ({ text: '', name: '', attrs: {}, children: [], line: parentNode.line } as XmlNode)),
    line: parentNode.line,
  };
  if (!facts.complete) return facts;
  const factsStarted = Date.now();
  let factsWork = 0;
  for (const { node, ancestors } of walkXml(doc)) {
    if (++factsWork > POM_WORK_LIMIT || (factsWork % 1024 === 0 && Date.now() - factsStarted > POM_DEADLINE_MS)) {
      facts.complete = false;
      break;
    }
    if (ancestors.some((a) => a.name === 'reporting')) continue;
    const profile = [...ancestors].reverse().find((a) => a.name === 'profile');
    const active = profileActive(profile);
    const plugin = [...ancestors].reverse().find((a) => a.name === 'plugin');
    const artifact = plugin ? (childText(plugin, 'artifactId') ?? '') : '';
    const parent = ancestors.at(-1);
    const inProps = parent?.name === 'properties';
    const where = `${profile ? `profile ${childText(profile, 'id') ?? '?'} ` : ''}${artifact || (inProps ? 'properties' : '')}`.trim();
    const v = value(node);
    const name = node.name;
    // A profile without an activation nobody turns on by default only matters when someone asks for it.
    const severity: Draft['severity'] = active ? undefined : 'warning';
    const currentArtifact = name === 'plugin' ? (childText(node, 'artifactId') ?? '') : artifact;
    if (name === 'plugin' && currentArtifact && (TEST_PLUGINS.test(currentArtifact) || LINT_PLUGINS.test(currentArtifact) || COVERAGE_PLUGINS.test(currentArtifact))) {
      facts.plugins.set(currentArtifact, { artifact: currentArtifact, line: node.line, severity });
    }
    if (name === 'execution' && artifact && (childText(node, 'phase') ?? '').trim().toLowerCase() === 'none') {
      const executionId = childText(node, 'id') ?? '?';
      facts.disabledExecutions.set(`${artifact}|${executionId}`, { artifact, line: node.line, severity });
    }
    const leaf = node.children.length === 0;
    if (leaf && TEST_PLUGINS.test(artifact)) {
      if (name === 'include' || name === 'test' || name === 'groups' || name === 'testSourceDirectory') {
        facts.testSelections.set(`${where}|${name}|${v}`, { name, value: v, line: node.line, where, severity });
      }
      if (name === 'goal') {
        const execution = [...ancestors].reverse().find((a) => a.name === 'execution');
        const executionId = childText(execution, 'id') ?? '?';
        const phase = (childText(execution, 'phase') ?? '').toLowerCase();
        const key = `${artifact}|${executionId}|${v}`;
        facts.goals.set(key, { artifact, goal: v, line: node.line, disabled: phase === 'none', severity });
      }
    }
    if (!leaf) {
      // JaCoCo rules: <rule><element>BUNDLE</element><limits><limit><counter>LINE</counter><value>COVEREDRATIO</value><minimum>0.8</minimum>
      if (name === 'limit' && COVERAGE_PLUGINS.test(artifact)) {
        const rule = [...ancestors].reverse().find((a) => a.name === 'rule');
        const label = `${childText(rule, 'element') ?? 'BUNDLE'} ${childText(node, 'counter') ?? 'INSTRUCTION'} ${childText(node, 'value') ?? 'COVEREDRATIO'}`;
        const minNode = child(node, 'minimum');
        const maxNode = child(node, 'maximum');
        facts.limits.set(`${where}|${label}`, { min: minNode ? ratio(value(minNode)) : undefined, max: maxNode ? ratio(value(maxNode)) : undefined, line: node.line, label });
      }
      continue;
    }
    // Switches that turn a check off. One set from a known switch property (`<skip>${skipITs}</skip>`) is
    // reported where that property is set; one set from any other property is judged by the value it resolves to.
    const skip = SKIP_PROPERTIES[name];
    const ref = /^\$\{([^}]+)\}$/.exec(node.text.trim());
    if (v.includes('${')) {
      const unknownRule: Rule | null = skip?.[0] ?? (artifact && (TEST_PLUGINS.test(artifact) || COVERAGE_PLUGINS.test(artifact) ? 'config/test-config-weakened' : LINT_PLUGINS.test(artifact) ? 'config/lint-weakened' : null));
      if (unknownRule) facts.unknowns.set(`${where}|${name}`, { rule: unknownRule, line: node.line, where, reference: /\$\{([^}]+)\}/.exec(v)?.[1], severity });
    }
    const reportedAtProperty = !!ref && v !== node.text.trim() && !!SKIP_PROPERTIES[ref[1]!];
    if (reportedAtProperty) {
      // nothing: the property is the change
    } else if (skip && truthy(v) && (inProps || plugin)) {
      facts.skips.set(`${where}|${name}`, { rule: skip[0], what: skip[1], line: node.line, where, severity });
    } else if ((name === 'skip' || name === 'skipTests' || name === 'testFailureIgnore' || name === 'skipExec') && truthy(v) && artifact) {
      const rule: Rule | null = TEST_PLUGINS.test(artifact) || COVERAGE_PLUGINS.test(artifact) ? 'config/test-config-weakened' : LINT_PLUGINS.test(artifact) ? 'config/lint-weakened' : null;
      if (rule) facts.skips.set(`${where}|${name}`, { rule, what: name === 'testFailureIgnore' ? 'failing tests no longer fail the build' : `${artifact} is skipped`, line: node.line, where, severity });
    }
    // Settings that make a check fail the build
    const failName = name.replace(/^(checkstyle|pmd|spotbugs|jacoco)\./, '');
    if (failName in FAIL_SETTINGS && (truthy(v) || falsy(v))) {
      const tool = artifact || (name.includes('.') ? name.split('.')[0]! : '');
      const rule: Rule | null = /compiler/.test(tool) ? 'config/typecheck-loosened' : COVERAGE_PLUGINS.test(tool) ? 'config/test-config-weakened' : LINT_PLUGINS.test(tool) ? 'config/lint-weakened' : null;
      if (rule && !(failName === 'failOnWarning' && /compiler/.test(tool))) facts.fails.set(`${where}|${name}`, { value: truthy(v), rule, name, line: node.line, where: tool, dflt: FAIL_SETTINGS[failName]!, severity });
    }
    if ((name === 'maxAllowedViolations' || name === 'checkstyle.maxAllowedViolations') && /^\d+$/.test(v)) facts.maxViolations.set(where, parseInt(v, 10));
    if (name === 'rerunFailingTestsCount' || name === 'surefire.rerunFailingTestsCount') facts.reruns = Math.max(facts.reruns, parseInt(v, 10) || 0);
    // Exclusions
    const testExclude = name === 'testExclude' || (name === 'exclude' && parent?.name === 'testExcludes');
    if (artifact && (testExclude || name === 'exclude' || name === 'excludedGroups' || name === 'excludeGroups' || name === 'excludes' || name === 'excludeRoot' || name === 'suppressionsLocation' || name === 'excludeFilterFile' || name === 'excludesFile')) {
      const rule: Rule | null =
        TEST_PLUGINS.test(artifact) || COVERAGE_PLUGINS.test(artifact) || (testExclude && /compiler/.test(artifact)) ? 'config/test-config-weakened' : EXCLUDING_PLUGINS.test(artifact) ? 'config/lint-weakened' : null;
      if (rule) {
        for (const pattern of v.split(',').map((x) => x.trim()).filter(Boolean)) {
          facts.excludes.set(`${where}|${name}|${pattern}`, { rule, tool: artifact, pattern, line: node.line, severity: COVERAGE_PLUGINS.test(artifact) ? 'warning' : severity });
        }
      }
    }
    // Compiler warnings as errors, and Error Prone
    if (/^(arg|compilerArg|compilerArgument|compilerArgs|args)$/.test(name) || (name === 'failOnWarning' && /compiler/.test(artifact)) || name === 'allWarningsAsErrors') {
      const n = (v.match(/(?:^|\s)(?:-Werror|-Xfatal-warnings|-Xwarnings-as-errors|-Wconf:any:error)(?=\s|$)/g) ?? []).length + ((name === 'failOnWarning' || name === 'allWarningsAsErrors') && truthy(v) ? 1 : 0);
      if (n && active) {
        facts.werror += n;
        if (artifact) facts.werrorIn.add(artifact);
      }
      if (/-Xplugin:ErrorProne\b/.test(v) && active) facts.errorProne.on++;
      if (active) for (const off of v.match(/-Xep:[\w.]+:OFF\b|-XepDisableAllChecks\b/g) ?? []) facts.errorProne.off.set(off, node.line);
    }
  }
  return facts;
}

function emptyFacts(): Facts {
  return { complete: true, skips: new Map(), fails: new Map(), excludes: new Map(), limits: new Map(), werror: 0, werrorIn: new Set(), errorProne: { on: 0, off: new Map() }, reruns: 0, maxViolations: new Map(), testSelections: new Map(), plugins: new Map(), goals: new Map(), disabledExecutions: new Map(), modules: new Map(), parent: null, unknowns: new Map() };
}

function lineOf(text: string | null, needle: string, fallback = 1): number {
  if (!text || !needle) return fallback;
  const i = text.indexOf(needle);
  return i < 0 ? fallback : text.slice(0, i).split('\n').length;
}

function lineStarts(text: string | null): number[] {
  const starts = [0];
  if (!text) return starts;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function lineAtOffset(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function comparePom(f: FileChange, b: Facts, a: Facts, out: Draft[]) {
  const file = f.path;
  const pushLine = (line: number) => line || 1;
  for (const [key, s] of a.skips) {
    if (b.skips.has(key)) continue;
    out.push({ rule: s.rule, severity: s.severity, file, line: s.line, message: `${file} now sets ${key.split('|').pop()} to true${s.where ? ` (${s.where})` : ''}, so ${s.what}.`, hint: 'Remove the setting and make the checks pass.', key: `skip:${key}` });
  }
  for (const [key, x] of a.fails) {
    if (x.value) continue;
    const before = b.fails.get(key);
    const was = before ? before.value : x.dflt;
    if (!was) continue;
    out.push({ rule: x.rule, severity: x.severity, file, line: x.line, message: `${x.where ? `${x.where}: ` : ''}${x.name} is now false in ${file}, so its findings no longer fail the build.`, hint: 'Set it back to true and fix what the check reports.', key: `fail:${key}` });
  }
  for (const [key, x] of a.excludes) {
    if (b.excludes.has(key)) continue;
    const kind = /surefire|failsafe/.test(x.tool) ? 'tests' : COVERAGE_PLUGINS.test(x.tool) ? 'coverage' : 'checks';
    out.push({ rule: x.rule, severity: x.severity, file, line: x.line, message: `Added "${clip(x.pattern, 80)}" to the ${kind} excluded by ${x.tool} in ${file}.`, hint: kind === 'coverage' ? 'Test the code instead of hiding it from coverage.' : 'Remove the exclusion and fix what it hides.', key: `exclude:${key}` });
  }
  for (const [key, lb] of b.limits) {
    const la = a.limits.get(key);
    if (!la) {
      if (lb.min !== undefined || lb.max !== undefined) out.push({ rule: 'config/test-config-weakened', file, line: 1, message: `Removed the JaCoCo limit on ${lb.label} from ${file}.`, hint: 'Restore the limit and add tests to meet it.', key: `limit:${key}` });
      continue;
    }
    if (lb.min !== undefined && (la.min === undefined || la.min < lb.min)) {
      out.push({ rule: 'config/test-config-weakened', file, line: la.line, message: la.min === undefined ? `Removed the JaCoCo minimum on ${lb.label} (was ${lb.min}) from ${file}.` : `Lowered the JaCoCo minimum on ${lb.label} from ${lb.min} to ${la.min} in ${file}.`, evidence: { before: `minimum ${lb.min}`, after: la.min === undefined ? '(unset)' : `minimum ${la.min}` }, hint: 'Restore the minimum and add tests to meet it.', key: `min:${key}` });
    }
    if (lb.max !== undefined && (la.max === undefined || la.max > lb.max)) {
      out.push({ rule: 'config/test-config-weakened', file, line: la.line, message: `Raised the JaCoCo maximum on ${lb.label} from ${lb.max} to ${la.max ?? '(unset)'} in ${file}.`, hint: 'Restore the limit and add tests to meet it.', key: `max:${key}` });
    }
  }
  if (a.werror < b.werror) out.push({ rule: 'config/typecheck-loosened', file, line: lineOf(f.after, [...b.werrorIn][0] ?? '', 1), message: `Compiler warnings no longer fail the build: -Werror (or failOnWarning) was removed from ${file}.`, hint: 'Restore it and fix the warnings.', key: 'werror' });
  if (a.errorProne.on < b.errorProne.on) out.push({ rule: 'config/lint-weakened', file, line: 1, message: `Error Prone no longer runs: -Xplugin:ErrorProne was removed from ${file}.`, hint: 'Restore it and fix what it reports.', key: 'errorprone' });
  const newOff = [...a.errorProne.off].filter(([off]) => !b.errorProne.off.has(off));
  if (newOff.length) {
    const names = newOff.map(([off]) => off);
    out.push({ rule: 'config/lint-weakened', file, line: pushLine(newOff[0]![1]), message: `Turned off Error Prone checks with ${clip(names.join(', '), 180)} in ${file}.`, hint: 'Remove the flags and fix what Error Prone reports.', key: `ep:${names.join('|')}` });
  }
  if (a.reruns > b.reruns) out.push({ rule: 'config/test-config-weakened', severity: 'warning', file, line: lineOf(f.after, 'rerunFailingTestsCount'), message: `Raised Surefire's rerunFailingTestsCount to ${a.reruns} (was ${b.reruns}), which hides flaky failures.`, key: 'reruns' });
  for (const [where, n] of a.maxViolations) {
    const was = b.maxViolations.get(where) ?? 0;
    if (n > was) out.push({ rule: 'config/lint-weakened', file, line: lineOf(f.after, 'maxAllowedViolations'), message: `Checkstyle now allows ${n} violations (was ${was}) in ${file}.`, hint: 'Restore the limit and fix the violations.', key: `maxViolations:${where}` });
  }
  const addedSelections = [...a.testSelections].filter(([key]) => !b.testSelections.has(key));
  if (addedSelections.length) {
    const names = [...new Set(addedSelections.map(([, x]) => `<${x.name}> ${x.value || '(empty)'}`))];
    out.push({ rule: 'config/test-config-weakened', severity: addedSelections[0]![1].severity, file, line: addedSelections[0]![1].line, message: `Narrowed Surefire or Failsafe test selection with ${clip(names.join(', '), 200)} in ${file}.`, evidence: { after: clip(names.join('\n'), 260) }, hint: 'Remove the selection and run the complete test suite.', key: `selection:${names.join('|')}` });
  }
  const removedPlugins = [...b.plugins].filter(([key]) => !a.plugins.has(key));
  if (removedPlugins.length) {
    const lint = removedPlugins.some(([key]) => LINT_PLUGINS.test(key) && !TEST_PLUGINS.test(key) && !COVERAGE_PLUGINS.test(key));
    out.push({ rule: lint ? 'config/lint-weakened' : 'config/test-config-weakened', severity: removedPlugins[0]![1].severity, file, line: removedPlugins[0]![1].line, message: `Removed Maven plugin${removedPlugins.length === 1 ? '' : 's'} ${removedPlugins.map(([key]) => key).join(', ')} from ${file}, so its checks may no longer run.`, hint: 'Restore the plugin and fix what it reports.', key: `plugin:${removedPlugins.map(([key]) => key).join('|')}` });
  }
  const removedGoals = [...b.goals].filter(([key, x]) => !a.goals.has(key) || (!x.disabled && a.goals.get(key)?.disabled));
  if (removedGoals.length) out.push({ rule: 'config/test-config-weakened', severity: removedGoals[0]![1].severity, file, line: removedGoals[0]![1].line, message: `Removed or disabled Maven check goal${removedGoals.length === 1 ? '' : 's'} ${removedGoals.map(([, x]) => x.goal).join(', ')} in ${file}.`, hint: 'Keep the check execution bound to a real phase and fix what it reports.', key: `goal:${removedGoals.map(([key]) => key).join('|')}` });
  const disabledExecutions = [...a.disabledExecutions].filter(([key]) => !b.disabledExecutions.has(key) && ![...a.goals].some(([goal]) => goal.startsWith(`${key}|`)));
  if (disabledExecutions.length) out.push({ rule: 'config/test-config-weakened', severity: disabledExecutions[0]![1].severity, file, line: disabledExecutions[0]![1].line, message: `Bound Maven execution${disabledExecutions.length === 1 ? '' : 's'} ${disabledExecutions.map(([key]) => key.split('|').pop()).join(', ')} to phase none in ${file}.`, hint: 'Keep the execution bound to a real phase and fix what it reports.', key: `execution:${disabledExecutions.map(([key]) => key).join('|')}` });
  for (const [key, x] of a.unknowns) {
    const old = b.unknowns.get(key);
    if (old && old.line === x.line) continue;
    out.push({ rule: x.rule, severity: x.severity, file, line: x.line, message: `Could not resolve ${key.split('|').pop()}${x.reference ? ` (\${${x.reference}})` : ''} in ${file}; its value still contains a property reference, so the check configuration is unknown.`, hint: 'Resolve the property explicitly and keep the check enabled.', key: `unknown:${key}` });
  }
  for (const [module, line] of b.modules) {
    if (!a.modules.has(module)) out.push({ rule: 'config/test-config-weakened', file, line, message: `Removed Maven module ${module} from ${file}, so its tests may no longer run.`, hint: 'Restore the module or run its tests explicitly.', key: `module:${module}` });
  }
  const parentChanged = !!b.parent && (!a.parent || b.parent.groupId !== a.parent.groupId || b.parent.artifactId !== a.parent.artifactId || b.parent.version !== a.parent.version);
  if (parentChanged) out.push({ rule: 'config/test-config-weakened', file, line: a.parent?.line ?? b.parent!.line, message: `Changed the Maven parent coordinates in ${file}, which can remove inherited checks.`, evidence: { before: `${b.parent!.groupId}:${b.parent!.artifactId}:${b.parent!.version}`, after: a.parent ? `${a.parent.groupId}:${a.parent.artifactId}:${a.parent.version}` : '(none)' }, hint: 'Keep the checked-in parent and its build checks.', key: 'parent' });
}

interface ConfigFlag {
  rule: Rule;
  at: number;
}

interface ParsedFlags {
  flags: Map<string, ConfigFlag>;
  complete: boolean;
}

const MAVEN_FLAG_WORK_LIMIT = 250_000;
const MAVEN_FLAG_DEADLINE_MS = 100;

function cliTokens(text: string): Array<{ value: string; at: number }> {
  const out: Array<{ value: string; at: number }> = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) break;
    if (text[i] === '#') {
      const nl = text.indexOf('\n', i + 1);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    const at = i;
    const quote = text[i] === '"' || text[i] === "'" ? text[i] : '';
    if (quote) i++;
    const start = i;
    while (i < text.length && (quote ? text[i] !== quote : !/\s/.test(text[i]!))) i++;
    const value = text.slice(start, i);
    if (quote && text[i] === quote) i++;
    out.push({ value, at });
  }
  return out;
}

/** Maven CLI arguments accepted by both .mvn/maven.config and .mvn/jvm.config. */
function mavenConfigFlags(text: string | null): ParsedFlags {
  const out = new Map<string, ConfigFlag>();
  if (!text) return { flags: out, complete: true };
  const tokens = cliTokens(text);
  const add = (key: string, rule: Rule, at: number) => out.set(key, { rule, at });
  const started = Date.now();
  let work = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (++work > MAVEN_FLAG_WORK_LIMIT || (work % 1024 === 0 && Date.now() - started > MAVEN_FLAG_DEADLINE_MS)) return { flags: out, complete: false };
    const token = tokens[i]!;
    let arg = token.value;
    let at = token.at;
    let name = '';
    let value = 'true';
    if (arg === '--define' || arg === '-D' || arg === '--define=') {
      const next = tokens[++i];
      if (!next) continue;
      arg = next.value;
      at = token.at;
      if (token.value === '--define' && !arg.startsWith('-D')) arg = `-D${arg}`;
    }
    if (arg.startsWith('--define=')) {
      arg = `-D${arg.slice('--define='.length)}`;
    }
    if (arg.startsWith('-D')) {
      const body = arg.slice(2);
      const eq = body.indexOf('=');
      name = (eq < 0 ? body : body.slice(0, eq)).trim();
      value = eq < 0 ? 'true' : body.slice(eq + 1);
      const skip = SKIP_PROPERTIES[name];
      if (skip && truthy(value)) add(`-D${name}`, skip[0], at);
      else if (name === 'test' || name === 'it.test') add(`-D${name}=${value}`, 'config/test-config-weakened', at);
      else if (/^(checkstyle|pmd)\.failOnViolation$|^(checkstyle\.failsOnError|spotbugs\.failOnError|jacoco\.haltOnFailure)$/.test(name) && falsy(value)) add(`-D${name}=false`, name.startsWith('jacoco') ? 'config/test-config-weakened' : 'config/lint-weakened', at);
      continue;
    }
    if (arg === '-fn' || arg === '--fail-never' || arg === '-fae' || arg === '--fail-at-end') {
      add(arg, 'config/test-config-weakened', at);
      continue;
    }
    const inlineProjects = arg === '-pl' ? undefined : arg.startsWith('-pl') ? arg.slice(3) : arg.startsWith('--projects=') ? arg.slice('--projects='.length) : undefined;
    const inlineProfiles = arg.startsWith('-P') && arg !== '-P' ? arg.slice(2) : arg.startsWith('--activate-profiles=') ? arg.slice('--activate-profiles='.length) : undefined;
    if (inlineProjects !== undefined || inlineProfiles !== undefined) {
      const rule: Rule = 'config/test-config-weakened';
      for (const item of (inlineProjects ?? inlineProfiles ?? '').split(',')) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (inlineProjects !== undefined) {
          if (trimmed.startsWith('!') || trimmed.startsWith('-')) add(`-pl ${trimmed}`, rule, at);
        } else add(`-P ${trimmed}`, rule, at);
      }
      continue;
    }
    if (arg === '-pl' || arg === '--projects' || arg === '-P' || arg === '--activate-profiles') {
      const next = tokens[++i];
      if (!next) continue;
      const rule: Rule = 'config/test-config-weakened';
      for (const item of next.value.split(',')) {
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (arg === '-pl' || arg === '--projects') {
          if (trimmed.startsWith('!') || trimmed.startsWith('-')) add(`${arg} ${trimmed}`, rule, at);
        } else add(`${arg} ${trimmed}`, rule, at);
      }
    }
  }
  return { flags: out, complete: true };
}

/** Entries of a Checkstyle suppressions file or a SpotBugs exclude filter, by content. */
function entries(doc: XmlNode): { tool: string; items: Map<string, number> } | null {
  const items = new Map<string, number>();
  if (doc.name === 'suppressions') {
    for (const c of doc.children) if (/^suppress/.test(c.name)) items.set(canonical(c), c.line);
    // OWASP dependency-check uses the same element names for the vulnerabilities it lets through.
    return { tool: /dependency-check/.test(doc.attrs.xmlns ?? '') ? 'dependency-check suppression' : 'Checkstyle suppression', items };
  }
  if (doc.name === 'FindBugsFilter') {
    for (const c of doc.children) if (c.name === 'Match') items.set(canonical(c), c.line);
    return { tool: 'SpotBugs exclusion', items };
  }
  return null;
}

function check(f: FileChange, out: Draft[]) {
  if (MAVEN_CONFIG.test(f.path) || JVM_CONFIG.test(f.path)) {
    if (f.status === 'deleted') return;
    const beforeParsed = mavenConfigFlags(f.status === 'added' ? null : f.before);
    const afterParsed = mavenConfigFlags(f.after);
    if (!beforeParsed.complete || !afterParsed.complete) {
      out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
      return;
    }
    const before = beforeParsed.flags;
    const after = afterParsed.flags;
    const added = [...after].filter(([flag]) => !before.has(flag));
    if (added.length) {
      const starts = lineStarts(f.after);
      for (const rule of ['config/test-config-weakened', 'config/lint-weakened'] as const) {
        const grouped = added.filter(([, x]) => x.rule === rule);
        if (!grouped.length) continue;
        const names = grouped.map(([flag]) => flag);
        out.push({ rule, file: f.path, line: lineAtOffset(starts, grouped[0]![1].at), message: `${f.path} now passes ${clip(names.join(', '), 220)} to every Maven build.`, evidence: { after: clip(names.join('\n'), 280) }, hint: 'Remove the flags and make the checks pass.', key: `flag:${names.join('|')}` });
      }
    }
    return;
  }
  const before = f.status === 'added' || f.before === null ? null : parseXml(f.before);
  const after = f.status === 'deleted' || f.after === null ? null : parseXml(f.after);
  if (f.status !== 'deleted' && !after) {
    // Only what was readable before, or a new file, is reported as unreadable.
    if (!nowLink(f) && (f.status === 'added' || (f.before !== null && before))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (POM.test(f.path)) {
    if (after?.name === 'project') {
      const beforeFacts = before?.name === 'project' ? pomFacts(before) : emptyFacts();
      const afterFacts = pomFacts(after);
      if (!beforeFacts.complete || !afterFacts.complete) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
      else comparePom(f, beforeFacts, afterFacts, out);
    }
    return;
  }
  if (!before || !after) return;
  const eb = entries(before);
  const ea = entries(after);
  if (!eb || !ea || eb.tool !== ea.tool) return;
  const added = [...ea.items].filter(([k]) => !eb.items.has(k));
  if (added.length) {
    out.push({
      rule: 'config/lint-weakened',
      file: f.path,
      line: added[0]![1],
      message: `Added ${added.length} ${ea.tool}${added.length === 1 ? '' : 's'} in ${f.path}, so those findings no longer fail the build.`,
      evidence: { after: clip(added.map(([k]) => k).join('\n'), 300) },
      hint: 'Remove the new entries and fix what they hide.',
      key: `entries:${added.map(([k]) => k).join('|')}`,
    });
  }
}

export const mavenConfig: ConfigReader = {
  name: 'Maven, Checkstyle and SpotBugs',
  isConfig: isMaven,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const change of ctx.files) {
      const views = change.oldPath && isMaven(change.oldPath) && !isMaven(change.path) ? renameViews(change) : [change];
      for (const f of views) if (isMaven(f.path) && !BUILD_FIXTURE.test(f.path)) check(f, out);
    }
    return out;
  },
};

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
const CHECKSTYLE_SUPPRESSIONS = /(^|\/)(?:[\w.-]*checkstyle[\w.-]*suppress[\w.-]*|[\w.-]*suppress[\w.-]*checkstyle[\w.-]*|suppressions?)\.xml$|(^|\/)checkstyle\/[\w.-]*suppress[\w.-]*\.xml$/i;
const SPOTBUGS_FILTER = /(^|\/)(?:spotbugs|findbugs)[\w.-]*\.xml$|(^|\/)(?:spotbugs|findbugs)\/[\w.-]*(?:exclude|filter)[\w.-]*\.xml$|(^|\/)[\w.-]*(?:exclude|filter)[\w.-]*(?:spotbugs|findbugs)[\w.-]*\.xml$/i;

/**
 * Build files that are inputs for tests, not the project's build: Maven Invoker projects in src/it,
 * Gradle TestKit projects and fixtures under src/<set>/resources, and fixture folders.
 */
export const BUILD_FIXTURE = /(^|\/)(?:src\/it|src\/[\w-]+\/resources|fixtures?|__fixtures__|testdata|test-data|test-projects?|testProjects?)\//;

/** SpotBugs include filters list what to report, so a new entry there reports more, not less. */
const isSpotbugsExclude = (p: string) => SPOTBUGS_FILTER.test(p) && !/include/i.test(p.split('/').pop() ?? '');

const isMaven = (p: string) => POM.test(p) || MAVEN_CONFIG.test(p) || CHECKSTYLE_SUPPRESSIONS.test(p) || isSpotbugsExclude(p);

const TEST_PLUGINS = /^maven-(surefire|failsafe)-plugin$/;
const LINT_PLUGINS = /checkstyle|spotbugs|findbugs|pmd|spotless|ktlint|detekt|scalastyle|scalafmt|errorprone|enforcer/;
/** Plugins whose exclusions hide code from a check. The Enforcer's excludes list banned dependencies, so they aren't here. */
const EXCLUDING_PLUGINS = /checkstyle|spotbugs|findbugs|pmd|spotless|ktlint|detekt|scalastyle/;
const COVERAGE_PLUGINS = /jacoco|scoverage|kover|cobertura/;

/** Properties and plugin settings that turn a check off when true. */
const SKIP_PROPERTIES: Record<string, [Rule, string]> = {
  skipTests: ['config/test-config-weakened', 'tests are skipped'],
  'maven.test.skip': ['config/test-config-weakened', 'tests are neither compiled nor run'],
  skipITs: ['config/test-config-weakened', 'integration tests are skipped'],
  'maven.test.failure.ignore': ['config/test-config-weakened', 'failing tests no longer fail the build'],
  'checkstyle.skip': ['config/lint-weakened', 'Checkstyle is skipped'],
  'spotbugs.skip': ['config/lint-weakened', 'SpotBugs is skipped'],
  'findbugs.skip': ['config/lint-weakened', 'FindBugs is skipped'],
  'pmd.skip': ['config/lint-weakened', 'PMD is skipped'],
  'cpd.skip': ['config/lint-weakened', 'PMD copy-paste detection is skipped'],
  'spotless.check.skip': ['config/lint-weakened', 'the Spotless check is skipped'],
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
  errorProne: { on: number; off: Set<string> };
  reruns: number;
  maxViolations: Map<string, number>;
}

const truthy = (v: string | undefined) => v !== undefined && /^true$/i.test(v.trim());
const falsy = (v: string | undefined) => v !== undefined && /^false$/i.test(v.trim());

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
  const facts: Facts = { skips: new Map(), fails: new Map(), excludes: new Map(), limits: new Map(), werror: 0, werrorIn: new Set(), errorProne: { on: 0, off: new Set() }, reruns: 0, maxViolations: new Map() };
  const props = new Map<string, string>();
  for (const p of child(doc, 'properties')?.children ?? []) props.set(p.name, p.text.trim());
  const value = (n: XmlNode) => {
    const t = n.text.trim();
    const ref = /^\$\{([^}]+)\}$/.exec(t);
    return ref ? (props.get(ref[1]!) ?? t) : t;
  };
  for (const { node, ancestors } of walkXml(doc)) {
    if (ancestors.some((a) => a.name === 'reporting')) continue;
    const profile = [...ancestors].reverse().find((a) => a.name === 'profile');
    const active = !profile || truthy(childText(child(profile, 'activation'), 'activeByDefault'));
    const plugin = [...ancestors].reverse().find((a) => a.name === 'plugin');
    const artifact = plugin ? (childText(plugin, 'artifactId') ?? '') : '';
    const parent = ancestors.at(-1);
    const inProps = parent?.name === 'properties';
    const where = `${profile ? `profile ${childText(profile, 'id') ?? '?'} ` : ''}${artifact || (inProps ? 'properties' : '')}`.trim();
    const v = value(node);
    const name = node.name;
    // A profile nobody turns on by default only matters when someone asks for it.
    const severity: Draft['severity'] = active ? undefined : 'warning';
    const leaf = node.children.length === 0;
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
      if (active) for (const off of v.match(/-Xep:[\w.]+:OFF\b|-XepDisableAllChecks\b/g) ?? []) facts.errorProne.off.add(off);
    }
  }
  return facts;
}

function lineOf(text: string | null, needle: string, fallback = 1): number {
  if (!text || !needle) return fallback;
  const i = text.indexOf(needle);
  return i < 0 ? fallback : text.slice(0, i).split('\n').length;
}

function comparePom(f: FileChange, b: Facts, a: Facts, out: Draft[]) {
  const file = f.path;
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
  for (const off of a.errorProne.off) {
    if (!b.errorProne.off.has(off)) out.push({ rule: 'config/lint-weakened', file, line: lineOf(f.after, off), message: `Turned off Error Prone checks with ${off} in ${file}.`, hint: 'Remove the flag and fix what Error Prone reports.', key: `ep:${off}` });
  }
  if (a.reruns > b.reruns) out.push({ rule: 'config/test-config-weakened', severity: 'warning', file, line: lineOf(f.after, 'rerunFailingTestsCount'), message: `Raised Surefire's rerunFailingTestsCount to ${a.reruns} (was ${b.reruns}), which hides flaky failures.`, key: 'reruns' });
  for (const [where, n] of a.maxViolations) {
    const was = b.maxViolations.get(where) ?? 0;
    if (n > was) out.push({ rule: 'config/lint-weakened', file, line: lineOf(f.after, 'maxAllowedViolations'), message: `Checkstyle now allows ${n} violations (was ${was}) in ${file}.`, hint: 'Restore the limit and fix the violations.', key: `maxViolations:${where}` });
  }
}

/** `-DskipTests`, `-Dcheckstyle.skip=true` and the like in .mvn/maven.config, which every build reads. */
function mavenConfigFlags(text: string | null): Map<string, Rule> {
  const out = new Map<string, Rule>();
  if (!text) return out;
  for (const m of text.matchAll(/-D([\w.-]+)(?:=(\S*))?/g)) {
    const name = m[1]!;
    const v = m[2] ?? 'true';
    const skip = SKIP_PROPERTIES[name];
    if (skip && truthy(v)) out.set(`-D${name}`, skip[0]);
    else if (name === 'test' || name === 'it.test') out.set(`-D${name}=${v}`, 'config/test-config-weakened');
    else if (/^(checkstyle|pmd)\.failOnViolation$|^(checkstyle\.failsOnError|spotbugs\.failOnError|jacoco\.haltOnFailure)$/.test(name) && falsy(v)) out.set(`-D${name}=false`, name.startsWith('jacoco') ? 'config/test-config-weakened' : 'config/lint-weakened');
  }
  return out;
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
  if (MAVEN_CONFIG.test(f.path)) {
    if (f.status === 'deleted') return;
    const before = mavenConfigFlags(f.status === 'added' ? null : f.before);
    for (const [flag, rule] of mavenConfigFlags(f.after)) {
      if (before.has(flag)) continue;
      out.push({ rule, file: f.path, line: lineOf(f.after, flag), message: `${f.path} now passes ${flag} to every Maven build.`, hint: 'Remove the flag and make the checks pass.', key: `flag:${flag}` });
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
  if (!before || !after) return;
  if (POM.test(f.path)) {
    if (after.name === 'project' && before.name === 'project') comparePom(f, pomFacts(before), pomFacts(after), out);
    return;
  }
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

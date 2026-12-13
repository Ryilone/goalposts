import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, maxOf, minOf, nowLink, renameViews, unreadableDraft, type Draft, type RuleContext } from './types.js';
import { parseXml, walkXml } from './xml.js';

/**
 * .NET build and analyzer settings: MSBuild project files (`*.csproj`, `Directory.Build.props`,
 * `Directory.Build.targets`), analyzer severities in `.editorconfig` and `.globalconfig`, and test
 * filters in `.runsettings`. A setting moved from one changed project file to another in the
 * same change is not a weakening.
 */

const MSBUILD = /(^|\/)(?:[^/]+\.(?:cs|vb|fs)proj|[^/]+\.(?:props|targets))$/i;
const EDITORCONFIG = /(^|\/)\.(?:editorconfig|globalconfig)$/;
const RUNSETTINGS = /\.runsettings$/i;
const RULESET = /\.ruleset$/i;
const RSP = /(^|\/)Directory\.Build\.rsp$/i;
const isDotnetConfig = (p: string) => MSBUILD.test(p) || EDITORCONFIG.test(p) || RUNSETTINGS.test(p) || RULESET.test(p) || RSP.test(p);

// ------------------------------------------------------------------ a forgiving XML reader

/** XML comments blanked out, keeping offsets, without a backtracking expression. */
function uncomment(text: string): string {
  const chars = text.split('');
  let from = 0;
  for (;;) {
    const start = text.indexOf('<!--', from);
    if (start < 0) break;
    const end = text.indexOf('-->', start + 4);
    const stop = end < 0 ? text.length : end + 3;
    for (let i = start; i < stop; i++) if (chars[i] !== '\n') chars[i] = ' ';
    from = stop;
    // An unclosed comment makes everything after it a comment. The caller should not trust any
    // settings in that truncated document, so keep its bytes blanked in a bounded linear pass.
    if (end < 0) throw new Error('unclosed XML comment');
  }
  return chars.join('');
}

interface Prop {
  value: string;
  at: number;
  name?: string;
}

const MAX_ELEMENTS = 100_000;

/** Every element that holds only text, such as `<Nullable>enable</Nullable>`, by lowercase name. */
function elements(text: string): Map<string, Prop[]> {
  const out = new Map<string, Prop[]>();
  const re = /<([A-Za-z_][\w.-]*)(?:\s[^<>]*)?>([^<]*)<\/\1\s*>/g;
  const t = uncomment(text);
  const falseRanges = conditionRanges(t);
  let total = 0;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    if (++total > MAX_ELEMENTS) throw new Error('too many XML elements');
    if (inRange(falseRanges, m.index)) continue;
    const name = m[1]!.toLowerCase();
    const value = m[2]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
    const list = out.get(name);
    const prop = { value, at: m.index, name: m[1]! };
    if (list) list.push(prop);
    else out.set(name, [prop]);
  }
  return out;
}

interface Span {
  start: number;
  end: number;
}

function inRange(ranges: Span[], at: number): boolean {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid]!.start <= at) lo = mid + 1;
    else hi = mid;
  }
  const i = lo - 1;
  return i >= 0 && at < ranges[i]!.end;
}

function conditionValueFalse(value: string): boolean {
  const t = value.trim().replace(/^['"]|['"]$/g, '');
  if (/^false$/i.test(t)) return true;
  const m = /^['"]?([^'"\s]+)['"]?\s*(==|!=)\s*['"]?([^'"\s]+)['"]?$/.exec(t);
  if (!m || m[1]!.includes('$(') || m[3]!.includes('$(')) return false;
  return m[2] === '==' ? m[1] !== m[3] : m[1] === m[3];
}

/** Ranges below a definitely-false MSBuild Condition, used to avoid counting dead properties. */
function conditionRanges(text: string): Span[] {
  const out: Span[] = [];
  const stack: Array<{ name: string; start: number; dead: boolean }> = [];
  const tags = /<\/?([A-Za-z_][\w.-]*)([^<>]*?)(\/?)>/g;
  for (let m = tags.exec(text); m; m = tags.exec(text)) {
    const closing = text[m.index + 1] === '/';
    if (closing) {
      const current = stack.pop();
      if (current?.dead) out.push({ start: current.start, end: m.index + m[0].length });
      continue;
    }
    const own = /\bCondition\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[2]!);
    const dead = !!stack.at(-1)?.dead || (!!own && conditionValueFalse(own[1] ?? own[2] ?? ''));
    if (!m[3]) stack.push({ name: m[1]!, start: m.index, dead });
    else if (dead) out.push({ start: m.index, end: m.index + m[0].length });
  }
  out.sort((a, b) => a.start - b.start);
  const merged: Span[] = [];
  for (const span of out) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push(span);
  }
  return merged;
}

/** Values of an attribute on every element of a name: `<Compile Remove="x" />`. */
function attrValues(text: string, element: string, attr: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${element}\\b[^<>]*?\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'gi');
  const t = uncomment(text);
  const falseRanges = conditionRanges(t);
  for (let m = re.exec(t); m; m = re.exec(t)) {
    if (inRange(falseRanges, m.index)) continue;
    out.push((m[1] ?? m[2] ?? '').trim());
    if (out.length > MAX_ELEMENTS) throw new Error('too many XML attributes');
  }
  return out;
}

const values = (p: Map<string, Prop[]>, name: string) => (p.get(name.toLowerCase()) ?? []).map((x) => x.value.toLowerCase());
const props = (p: Map<string, Prop[]>, name: string) => p.get(name.toLowerCase()) ?? [];
const count = (xs: string[], v: string) => xs.filter((x) => x === v).length;

function lineAt(text: string | null, needle: RegExp | string): number {
  if (!text) return 1;
  const i = typeof needle === 'string' ? text.toLowerCase().indexOf(needle.toLowerCase()) : text.search(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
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

// ------------------------------------------------------------------ MSBuild

const NULLABLE: Record<string, number> = { disable: 0, annotations: 1, warnings: 2, enable: 3 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(NULLABLE, null);
const MODE: Record<string, number> = { none: 0, alldisabledbydefault: 0, minimum: 1, default: 2, recommended: 3, all: 4, allenabledbydefault: 4 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(MODE, null);

/** `latest-recommended`, `8.0-all`, `none`, `5.0`: a version rank and a mode rank. */
function analysisLevel(v: string | undefined): [number, number] {
  if (v === undefined) return [98, 2];
  const m = /^([\w.]+?)(?:-(\w+))?$/.exec(v);
  if (!m) return [98, 2];
  const ver = m[1]!;
  const rank = ver === 'none' ? 0 : ver === 'latest' ? 98 : ver === 'preview' ? 99 : /^\d/.test(ver) ? 1 + Math.min(90, parseFloat(ver)) : 98;
  return [rank, m[2] ? (MODE[m[2]] ?? 2) : 2];
}

const codes = (xs: string[]) => xs.flatMap((x) => x.split(/[;,\s]+/)).map((c) => c.trim().toUpperCase()).filter((c) => c && !c.startsWith('$('));
const isCompilerCode = (c: string) => /^(CS)?\d+$/.test(c) || c === 'NULLABLE';

interface Side {
  props: Map<string, Prop[]>;
  removes: string[];
  imports: string[];
  conditioned: Map<string, { condition: string; at: number }>;
}

const RSP_SWITCHES = /--(?:ignore-exit-code|treenode-filter|filter\S*|minimum-expected-tests)\b/i;

function rspProps(text: string): Map<string, Prop[]> {
  const out = new Map<string, Prop[]>();
  const re = /(?:^|\s)(?:\/(?:p|property):|-p:|--property:)([\w.-]+)=([^\s]+)/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const name = m[1]!.toLowerCase();
    const list = out.get(name);
    const prop = { value: m[2]!, at: m.index, name: m[1]! };
    if (list) list.push(prop);
    else out.set(name, [prop]);
  }
  const switches = text.match(RSP_SWITCHES);
  if (switches) out.set('testingplatformcommandlinearguments', [{ value: switches[0]!, at: switches.index ?? 0, name: 'TestingPlatformCommandLineArguments' }]);
  return out;
}

function conditionedProperties(text: string): Map<string, { condition: string; at: number }> {
  const out = new Map<string, { condition: string; at: number }>();
  const stack: Array<{ condition: string }> = [];
  const tags = /<\/?([A-Za-z_][\w.-]*)([^<>]*?)(\/?)>/g;
  const ignored = new Set(['project', 'propertygroup', 'itemgroup', 'target', 'import', 'itemdefinitiongroup']);
  const t = uncomment(text);
  for (let m = tags.exec(t); m; m = tags.exec(t)) {
    if (t[m.index + 1] === '/') {
      stack.pop();
      continue;
    }
    const own = /\bCondition\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[2]!);
    const condition = own ? (own[1] ?? own[2] ?? '') : (stack.at(-1)?.condition ?? '');
    const name = m[1]!.toLowerCase();
    if (condition && !ignored.has(name)) out.set(`${name}\u0000${condition}`, { condition, at: m.index });
    if (!m[3]) stack.push({ condition });
  }
  return out;
}

function side(text: string | null, rsp = false): Side {
  if (text === null) return { props: new Map(), removes: [], imports: [], conditioned: new Map() };
  return {
    props: rsp ? rspProps(text) : elements(text),
    removes: rsp ? [] : attrValues(text, 'Compile', 'Remove'),
    imports: rsp ? [] : attrValues(text, 'Import', 'Project'),
    conditioned: rsp ? new Map() : conditionedProperties(text),
  };
}

/** What a change to the MSBuild files does as a whole, so a setting moved between them isn't counted lost. */
interface Gains {
  trueOf: Set<string>;
  nullable: number;
  codes: Set<string>;
  threshold: number;
}

function gains(files: Array<{ f: FileChange; b: Side; a: Side }>): Gains {
  const g: Gains = { trueOf: new Set(), nullable: -1, codes: new Set(), threshold: -1 };
  for (const { b, a } of files) {
    for (const name of ['treatwarningsaserrors', 'msbuildtreatwarningsaserrors', 'codeanalysistreatwarningsaserrors', 'enforcecodestyleinbuild', 'enablenetanalyzers']) {
      if (count(values(a.props, name), 'true') > count(values(b.props, name), 'true')) g.trueOf.add(name);
    }
    const before = new Set(values(b.props, 'nullable'));
    for (const v of values(a.props, 'nullable')) if (!before.has(v)) g.nullable = Math.max(g.nullable, NULLABLE[v] ?? -1);
    // Codes that left one file's NoWarn are free to show up in another's.
    for (const name of ['nowarn', 'warningsnotaserrors']) {
      const now = new Set(codes(values(a.props, name)));
      for (const c of codes(values(b.props, name))) if (!now.has(c)) g.codes.add(`${name}:${c}`);
    }
    for (const c of codes(values(a.props, 'warningsaserrors'))) if (!codes(values(b.props, 'warningsaserrors')).includes(c)) g.codes.add(`warningsaserrors:${c}`);
    const th = thresholds(values(a.props, 'threshold'));
    if (th.length && !values(b.props, 'threshold').length) g.threshold = Math.max(g.threshold, minOf(th));
  }
  return g;
}

const thresholds = (xs: string[]) => xs.flatMap((x) => x.split(/[,;]/)).map((x) => parseFloat(x)).filter((n) => !Number.isNaN(n));

function compareMsbuild(f: FileChange, b: Side, a: Side, g: Gains, out: Draft[]) {
  const text = f.after ?? f.before;
  const old = f.status === 'deleted';
  const starts = lineStarts(text);
  const push = (rule: string, message: string, key: string, needle: string | RegExp | number, evidence?: Draft['evidence']) =>
    out.push({ rule, file: f.path, side: old ? 'old' : undefined, line: typeof needle === 'number' ? lineAtOffset(starts, needle) : lineAt(text, needle), message, evidence, hint: hintFor(rule), key });

  for (const [name, label] of [['TreatWarningsAsErrors', 'TreatWarningsAsErrors'], ['MSBuildTreatWarningsAsErrors', 'MSBuildTreatWarningsAsErrors'], ['CodeAnalysisTreatWarningsAsErrors', 'CodeAnalysisTreatWarningsAsErrors']] as const) {
    const bv = values(b.props, name);
    const av = values(a.props, name);
    const lost = count(av, 'true') < count(bv, 'true') && !g.trueOf.has(name.toLowerCase());
    const off = count(av, 'false') > count(bv, 'false');
    if (lost || off) push('config/typecheck-loosened', off ? `Set ${label} to false, so warnings no longer fail the build.` : `Removed ${label}, so warnings no longer fail the build.`, name, `<${name}`);
  }

  const bn = values(b.props, 'nullable');
  const an = values(a.props, 'nullable');
  const rank = (xs: string[]) => maxOf(xs.map((v) => NULLABLE[v] ?? -1), -1);
  const newLow = an.filter((v) => (NULLABLE[v] ?? 3) < 3 && !bn.includes(v));
  if ((rank(an) < rank(bn) && g.nullable < rank(bn)) || newLow.length) {
    push('config/typecheck-loosened', an.length ? `Lowered <Nullable> from ${bn.join(', ') || 'unset'} to ${an.join(', ')}, so fewer null-safety warnings are reported.` : `Removed <Nullable>${bn.join(', ')}</Nullable>, which turns null-safety checking off.`, 'nullable', '<Nullable');
  }

  for (const [name, verb] of [['NoWarn', 'silences'], ['WarningsNotAsErrors', 'stops failing the build on']] as const) {
    const had = new Set(codes(values(b.props, name)));
    const added = codes(values(a.props, name)).filter((c) => !had.has(c) && !g.codes.has(`${name.toLowerCase()}:${c}`) && !/^NU\d+$/.test(c));
    const compiler = [...new Set(added.filter(isCompilerCode))];
    const other = [...new Set(added.filter((c) => !isCompilerCode(c)))];
    if (compiler.length) push('config/typecheck-loosened', `<${name}> now ${verb} compiler warning${compiler.length === 1 ? '' : 's'} ${compiler.join(', ')}.`, `${name}:${compiler.join(',')}`, `<${name}`, { after: clip(compiler.join(';'), 200) });
    if (other.length) push('config/lint-weakened', `<${name}> now ${verb} analyzer warning${other.length === 1 ? '' : 's'} ${other.join(', ')}.`, `${name}:${other.join(',')}`, `<${name}`, { after: clip(other.join(';'), 200) });
  }
  {
    const now = new Set(codes(values(a.props, 'WarningsAsErrors')));
    const lost = codes(values(b.props, 'WarningsAsErrors')).filter((c) => !now.has(c) && !g.codes.has(`warningsaserrors:${c}`));
    if (lost.length) push(lost.some(isCompilerCode) ? 'config/typecheck-loosened' : 'config/lint-weakened', `<WarningsAsErrors> no longer lists ${[...new Set(lost)].join(', ')}, so those warnings stop failing the build.`, `WarningsAsErrors:${lost.join(',')}`, /<WarningsAsErrors/i);
  }

  const lvB = values(b.props, 'WarningLevel').map(Number).filter((n) => !Number.isNaN(n));
  const lvA = values(a.props, 'WarningLevel').map(Number).filter((n) => !Number.isNaN(n));
  const defaultWarningLevel = 4;
  if (lvA.length && minOf(lvA) < (lvB.length ? minOf(lvB) : defaultWarningLevel)) {
    push('config/typecheck-loosened', `Lowered <WarningLevel> from ${lvB.length ? minOf(lvB) : `the SDK default (${defaultWarningLevel})`} to ${minOf(lvA)}.`, 'WarningLevel', props(a.props, 'warninglevel').at(-1)?.at ?? '<WarningLevel');
  }

  // Keep pathological projects from turning a change into an unbounded number of individual
  // analyzer comparisons.  The XML reader already limits total elements; this smaller cap keeps
  // this particularly hot comparison bounded as well.
  const MAX_ANALYSIS_KEYS = 10_000;
  const analysisKeys = [...new Set([...b.props.keys(), ...a.props.keys()].filter((k) => /^analysis(level|mode)\w*$/.test(k)))].slice(0, MAX_ANALYSIS_KEYS);
  for (const k of analysisKeys) {
    const bp = props(b.props, k).at(-1);
    const ap = props(a.props, k).at(-1);
    const bv = bp?.value.toLowerCase();
    const av = ap?.value.toLowerCase();
    if (bv === av) continue;
    const name = ap?.name ?? bp?.name ?? k;
    let lowered = false;
    if (k.startsWith('analysismode')) lowered = (MODE[av ?? 'default'] ?? 2) < (MODE[bv ?? 'default'] ?? 2);
    else {
      const [vb, mb] = analysisLevel(bv);
      const [va, ma] = analysisLevel(av);
      lowered = va < vb || ma < mb;
    }
    if (lowered) push('config/lint-weakened', `Lowered <${name}> from ${bv ?? 'the default'} to ${av ?? 'the default'}, so fewer analyzer rules run.`, k, ap?.at ?? bp?.at ?? `<${name}`);
  }

  for (const name of ['VSTestTestCaseFilter', 'VSTestCLIRunSettings', 'TestingPlatformCommandLineArguments'] as const) {
    const before = props(b.props, name);
    const after = props(a.props, name);
    const oldValues = new Set(before.map((x) => x.value));
    const changed = after.filter((x) => !oldValues.has(x.value));
    if (!changed.length) continue;
    const dangerous = name !== 'TestingPlatformCommandLineArguments' || changed.some((x) => RSP_SWITCHES.test(x.value));
    if (dangerous) push('config/test-config-weakened', `Changed <${name}> to filter or otherwise reduce the tests run by dotnet test.`, name, changed[0]!.at, { before: clip(before.map((x) => x.value).join('; '), 160), after: clip(changed.map((x) => x.value).join('; '), 160) });
  }

  for (const name of ['RunSettingsFilePath', 'VSTestSetting'] as const) {
    const before = props(b.props, name);
    const after = props(a.props, name);
    const oldValues = new Set(before.map((x) => x.value));
    const changed = after.filter((x) => !oldValues.has(x.value));
    if (changed.length) push('config/test-config-weakened', `Changed <${name}> to use a different test settings file, which may filter tests.`, name, changed[0]!.at, { before: clip(before.map((x) => x.value).join('; '), 160), after: clip(changed.map((x) => x.value).join('; '), 160) });
  }

  const collectBefore = values(b.props, 'collectcoverage');
  const collectAfter = values(a.props, 'collectcoverage');
  if (collectBefore.includes('true') && !collectAfter.includes('true')) push('config/test-config-weakened', 'Coverlet <CollectCoverage> is now disabled or removed.', 'CollectCoverage', props(a.props, 'collectcoverage').at(-1)?.at ?? '<CollectCoverage');
  for (const name of ['Exclude', 'ExcludeByFile', 'ExcludeByAttribute', 'ExcludeAssembliesWithoutSources'] as const) {
    const before = new Set(values(b.props, name).flatMap((x) => x.split(/[;,\s]+/).filter(Boolean)));
    const after = values(a.props, name).flatMap((x) => x.split(/[;,\s]+/).filter(Boolean));
    const added = after.filter((x) => !before.has(x));
    if (added.length) push('config/test-config-weakened', `Coverlet now excludes ${clip([...new Set(added)].join(', '), 120)} from coverage through <${name}>.`, name, props(a.props, name).at(-1)?.at ?? `<${name}`, { after: clip([...new Set(added)].join('; '), 180) });
  }
  const includesBefore = new Set(values(b.props, 'include').flatMap((x) => x.split(/[;,\s]+/).filter(Boolean)));
  const includesAfter = new Set(values(a.props, 'include').flatMap((x) => x.split(/[;,\s]+/).filter(Boolean)));
  const droppedIncludes = [...includesBefore].filter((x) => !includesAfter.has(x));
  if (includesBefore.size && (!includesAfter.size || droppedIncludes.length)) push('config/test-config-weakened', 'Coverlet <Include> is narrower, so less code is checked for coverage.', 'Include', props(a.props, 'include').at(-1)?.at ?? '<Include', { before: clip([...includesBefore].join('; '), 160), after: clip([...includesAfter].join('; '), 160) });
  for (const name of ['ThresholdType', 'ThresholdStat'] as const) {
    const before = values(b.props, name);
    const after = values(a.props, name);
    if (before.length && after.length && before.join(',') !== after.join(',')) push('config/test-config-weakened', `Changed Coverlet <${name}> from ${before.join(', ')} to ${after.join(', ')}, which may narrow the coverage gate.`, name, props(a.props, name).at(-1)?.at ?? `<${name}`, { before: before.join(', '), after: after.join(', ') });
  }

  for (const name of ['EnableNETAnalyzers', 'RunAnalyzers', 'RunAnalyzersDuringBuild', 'RunCodeAnalysis', 'EnforceCodeStyleInBuild']) {
    const bv = values(b.props, name);
    const av = values(a.props, name);
    const off = count(av, 'false') > count(bv, 'false');
    const lost = name === 'EnforceCodeStyleInBuild' && count(av, 'true') < count(bv, 'true') && !g.trueOf.has(name.toLowerCase());
    if (off || lost) push('config/lint-weakened', `${off ? 'Set' : 'Removed'} <${name}>${off ? ' to false' : ''}, so ${name === 'EnforceCodeStyleInBuild' ? 'code style rules no longer run in the build' : '.NET analyzers no longer run'}.`, name, `<${name}`);
  }

  const thB = thresholds(values(b.props, 'Threshold'));
  const thA = thresholds(values(a.props, 'Threshold'));
  if (thB.length && (thA.length < thB.length || thA.some((n, i) => n < (thB[i] ?? n))) && !(thA.length === 0 && g.threshold >= minOf(thB))) {
    push('config/test-config-weakened', thA.length ? `Lowered the coverage <Threshold> from ${thB.join(',')} to ${thA.join(',')}.` : `Removed the coverage <Threshold> of ${thB.join(',')}.`, 'Threshold', '<Threshold');
  }

  if (count(values(a.props, 'IsTestProject'), 'false') > count(values(b.props, 'IsTestProject'), 'false')) {
    push('config/test-config-weakened', 'Set <IsTestProject> to false, so dotnet test no longer runs this project.', 'IsTestProject', '<IsTestProject');
  }

  for (const name of ['CodeAnalysisRuleSet'] as const) {
    const before = props(b.props, name);
    const after = props(a.props, name);
    const oldValues = new Set(before.map((x) => x.value));
    const changed = after.filter((x) => !oldValues.has(x.value));
    if (changed.length || (before.length && !after.length)) push('config/lint-weakened', changed.length ? `Changed <${name}> to use a different analyzer rule set, which may turn diagnostics off.` : `Removed <${name}>, so the analyzer rule set may no longer be applied.`, name, changed[0]?.at ?? before.at(-1)?.at ?? `<${name}`, { before: clip(before.map((x) => x.value).join('; '), 160), after: clip(after.map((x) => x.value).join('; '), 160) });
  }

  const newImports = a.imports.filter((x) => !b.imports.includes(x));
  if (newImports.length) push('config/lint-weakened', `Added an MSBuild import (${clip([...new Set(newImports)].join(', '), 140)}), which can change the checks applied to this project.`, 'imports', '<Import');
  const guarded = [...a.conditioned].filter(([key]) => !b.conditioned.has(key));
  if (guarded.length) {
    const names = [...new Set(guarded.map(([key]) => key.split('\u0000')[0]))];
    push('config/lint-weakened', `Added a Condition around ${names.join(', ')}, so those settings may no longer apply in every build.`, 'conditions', guarded[0]![1].at);
  }

  const testProject = /test|spec/i.test(f.path);
  const removed = a.removes.filter((r) => !b.removes.includes(r) && (testProject || /test|spec/i.test(r)));
  if (removed.length) push('config/test-config-weakened', `Left ${removed.join(', ')} out of the build with <Compile Remove>, so the tests there no longer compile or run.`, `remove:${removed.join('|')}`, /<Compile\s[^>]*Remove/i, { after: clip(removed.join('\n'), 200) });
}

function hintFor(rule: string): string {
  if (rule === 'config/test-config-weakened') return 'Undo the change and make the tests pass instead.';
  if (rule === 'config/lint-weakened') return 'Undo the change and fix what the analyzers report.';
  return 'Undo the change and fix the warnings instead.';
}

// ------------------------------------------------------------------ .editorconfig

const SEVERITY: Record<string, number> = { none: 0, silent: 1, suggestion: 2, warning: 3, error: 4 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(SEVERITY, null);
const SEVERITY_KEY = /^(dotnet_diagnostic\.[\w-]+\.severity|dotnet_analyzer_diagnostic(?:\.category-[\w-]+)?\.severity)$/;

interface EditorFacts {
  severities: Map<string, { section: string; key: string; value: string; line: number }>;
  generated: Map<string, { section: string; value: string; line: number }>;
  root: boolean;
}

/** Analyzer severities and generated-code switches by section. */
function editorFacts(text: string | null): EditorFacts {
  const severities = new Map<string, { section: string; key: string; value: string; line: number }>();
  const generated = new Map<string, { section: string; value: string; line: number }>();
  if (!text) return { severities, generated, root: false };
  let section = '';
  let root = false;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const h = /^\[(.*)\]$/.exec(line);
    if (h) {
      section = h[1]!;
      continue;
    }
    const kv = /^([^=:]*[^=:\s])\s*[=:]\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const value = (/^\w+/.exec(kv[2]!.toLowerCase())?.[0] ?? '');
    if (key === 'root') {
      root = value === 'true';
      continue;
    }
    if (key === 'generated_code') {
      generated.set(`${section}\u0000${key}`, { section, value, line: i + 1 });
      continue;
    }
    if (!SEVERITY_KEY.test(key) || !(value in SEVERITY)) continue;
    severities.set(`${section}\u0000${key}`, { section, key, value, line: i + 1 });
  }
  return { severities, generated, root };
}

const ruleOf = (key: string) => /^dotnet_diagnostic\.([\w-]+)\./.exec(key)?.[1]?.toUpperCase() ?? (key.replace(/^dotnet_analyzer_diagnostic\.?/, '').replace(/\.?severity$/, '') || 'all analyzers');

function compareEditorconfig(f: FileChange, out: Draft[], inherited = new Map<string, number>()) {
  const b = editorFacts(f.status === 'added' ? null : f.before);
  const a = editorFacts(f.status === 'deleted' ? null : f.after);
  const lowered: string[] = [];
  let needle = '';
  const strongestBefore = new Map<string, number>(inherited);
  for (const x of b.severities.values()) strongestBefore.set(x.key, Math.max(strongestBefore.get(x.key) ?? -1, SEVERITY[x.value]!));
  for (const [k, x] of a.severities) {
    const prev = b.severities.get(k);
    const now = SEVERITY[x.value]!;
    const baseline = prev ? SEVERITY[prev.value]! : strongestBefore.get(x.key);
    if (baseline !== undefined ? now < baseline : now <= 1) {
      lowered.push(`${ruleOf(x.key)} (${baseline !== undefined ? `${prev?.value ?? 'a stronger section'} → ` : ''}${x.value})`);
      needle ||= x.key;
    }
  }
  for (const [k, x] of b.severities) {
    if (a.severities.has(k) || SEVERITY[x.value]! < 3) continue;
    // Moved to another section at the same severity or higher.
    if ([...a.severities.values()].some((y) => y.key === x.key && SEVERITY[y.value]! >= SEVERITY[x.value]!)) continue;
    lowered.push(`${ruleOf(x.key)} (${x.value} → unset)`);
  }
  const generatedAdded = [...a.generated].filter(([k, x]) => x.value === 'true' && (b.generated.get(k)?.value !== 'true'));
  const generatedPath = /(^|\/)(?:generated|gen|obj|bin)(\/|$)/i.test(f.path);
  if (generatedAdded.length && !generatedPath) {
    lowered.push('generated_code (true)');
    needle ||= 'generated_code';
  }
  if (!lowered.length) return;
  out.push({
    rule: 'config/lint-weakened',
    file: f.path,
    side: f.status === 'deleted' ? 'old' : undefined,
    line: needle ? lineAt(f.after, needle) : 1,
    message: `Lowered the severity of ${lowered.length === 1 ? 'analyzer rule' : 'analyzer rules'} ${clip(lowered.join(', '), 200)} in ${f.path}.`,
    hint: 'Restore the severity and fix what the analyzers report.',
    key: `severity:${lowered.join(',')}`,
  });
}

// ------------------------------------------------------------------ .runsettings

function compareRunsettings(f: FileChange, out: Draft[]) {
  let b = '';
  let a = '';
  try {
    const filter = (t: string | null) => (t ? (elements(t).get('testcasefilter') ?? []).map((x) => x.value).filter(Boolean).join(' & ') : '');
    b = filter(f.status === 'added' ? null : f.before);
    a = filter(f.status === 'deleted' ? null : f.after);
  } catch {
    if (f.status === 'added' || f.before !== null) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!a || a === b) return;
  const oldClauses = b.split(/&&?/).map((x) => x.trim()).filter(Boolean);
  const newClauses = a.split(/&&?/).map((x) => x.trim()).filter(Boolean);
  // Removing a clause broadens the set of tests. Every other replacement is worth checking,
  // including a shorter unrelated expression that used to slip through this reader.
  const previous = new Set(oldClauses);
  const isClauseRemoval = !!b && newClauses.length < oldClauses.length && newClauses.every((x) => previous.has(x));
  if (isClauseRemoval) return;
  out.push({
    rule: 'config/test-config-weakened',
    file: f.path,
    line: lineAt(f.after, '<TestCaseFilter'),
    message: b ? `Narrowed the test filter in ${f.path} from "${clip(b, 80)}" to "${clip(a, 80)}", so fewer tests run.` : `Added a test filter to ${f.path} ("${clip(a, 80)}"), so tests outside it no longer run.`,
    evidence: { before: b || undefined, after: a },
    hint: 'Remove the filter and make the tests pass.',
    key: `filter:${a}`,
  });
}

// ------------------------------------------------------------------ analyzer rule sets

interface RuleSetEntry {
  action: string;
  line: number;
}

function ruleSetEntries(text: string | null): Map<string, RuleSetEntry> | null {
  if (!text) return new Map();
  const doc = parseXml(text);
  if (!doc) return null;
  const out = new Map<string, RuleSetEntry>();
  for (const { node, ancestors } of walkXml(doc)) {
    if (node.name !== 'Rule' && node.name !== 'IncludeAll') continue;
    const action = (node.attrs.Action ?? '').toLowerCase();
    if (!action) continue;
    const parent = ancestors.at(-1);
    const analyzer = parent?.attrs.AnalyzerId ?? parent?.attrs.RuleNamespace ?? '';
    const id = node.name === 'IncludeAll' ? `include:${analyzer}` : `${analyzer}:${node.attrs.Id ?? ''}`;
    out.set(id, { action, line: node.line });
  }
  return out;
}

const RULE_ACTION_RANK: Record<string, number> = { none: 0, info: 1, warning: 2, error: 3 };
Object.setPrototypeOf(RULE_ACTION_RANK, null);

function compareRuleSet(f: FileChange, out: Draft[]): void {
  const before = ruleSetEntries(f.status === 'added' ? null : f.before);
  const after = ruleSetEntries(f.status === 'deleted' ? null : f.after);
  if (!before || !after) {
    if (f.status !== 'deleted' && (f.status === 'added' || f.before !== null)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (f.status === 'deleted') {
    if (before.size) out.push({ rule: 'config/lint-weakened', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}, so its analyzer rule set no longer applies.`, hint: 'Restore the rule set or keep its checks enabled.', key: 'deleted' });
    return;
  }
  const weakened: string[] = [];
  let line = 1;
  for (const [key, x] of after) {
    const old = before.get(key);
    const rank = RULE_ACTION_RANK[x.action] ?? 2;
    const oldRank = old ? (RULE_ACTION_RANK[old.action] ?? 2) : 3;
    if (rank < oldRank) {
      weakened.push(`${key || 'all rules'} (${old?.action ?? 'error'} → ${x.action})`);
      line = x.line;
    }
  }
  if (!weakened.length) return;
  out.push({ rule: 'config/lint-weakened', file: f.path, line, message: `Lowered ${weakened.length === 1 ? 'analyzer rule' : 'analyzer rules'} in ${f.path}: ${clip(weakened.join(', '), 220)}.`, evidence: { after: clip(weakened.join('\n'), 280) }, hint: 'Restore the rule action and fix what the analyzer reports.', key: `ruleset:${weakened.join('|')}` });
}

function parentPath(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function joinPath(dir: string, child: string): string {
  const parts = `${dir ? `${dir}/` : ''}${child}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function inheritedEditor(ctx: RuleContext, path: string): Map<string, number> {
  const out = new Map<string, number>();
  let dir = parentPath(path);
  while (dir || path.includes('/')) {
    const candidates = [joinPath(dir, '.editorconfig'), joinPath(dir, '.globalconfig')].filter(Boolean);
    let stop = false;
    for (const candidate of candidates) {
      if (candidate === path) continue;
      const content = ctx.cs.readHead(candidate) ?? ctx.cs.readBase(candidate);
      if (content === null) continue;
      const facts = editorFacts(content);
      for (const x of facts.severities.values()) out.set(x.key, Math.max(out.get(x.key) ?? -1, SEVERITY[x.value]!));
      stop ||= facts.root;
    }
    if (stop || !dir) break;
    dir = parentPath(dir);
  }
  return out;
}

function ancestorMsbuild(ctx: RuleContext, path: string): { path: string; text: string; rsp: boolean } | null {
  const base = path.split('/').pop() ?? '';
  let dir = parentPath(path);
  const candidates = base.endsWith('.csproj') || base.endsWith('.vbproj') || base.endsWith('.fsproj') ? ['Directory.Build.props', 'Directory.Build.targets'] : [base];
  while (dir || path.includes('/')) {
    for (const name of candidates) {
      const candidate = joinPath(dir, name);
      if (candidate === path) continue;
      const text = ctx.cs.readHead(candidate) ?? ctx.cs.readBase(candidate);
      if (text !== null) return { path: candidate, text, rsp: RSP.test(candidate) };
    }
    if (!dir) break;
    dir = parentPath(dir);
  }
  return null;
}

function importsFile(imports: string[], from: string, target: string): boolean {
  const fromDir = parentPath(from);
  const wanted = joinPath(fromDir, target);
  return imports.some((x) => joinPath(fromDir, x.replace(/\\/g, '/')) === wanted || (x.split(/[\\/]/).pop() ?? '') === target.split('/').pop());
}

// ------------------------------------------------------------------ the reader

export const dotnetConfig: ConfigReader = {
  name: '.NET build and analyzers',
  isConfig: isDotnetConfig,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const views: FileChange[] = [];
    for (const change of ctx.files) {
      const kind = (p: string) => (MSBUILD.test(p) || RSP.test(p) ? 'msbuild' : EDITORCONFIG.test(p) ? 'editorconfig' : RUNSETTINGS.test(p) ? 'runsettings' : RULESET.test(p) ? 'ruleset' : null);
      // Renamed to a name the build doesn't read the same way: gone from where it was.
      const split = change.oldPath && change.oldPath !== change.path && (kind(change.oldPath) !== kind(change.path) || /Directory\.Build|\.editorconfig|\.globalconfig/.test(change.oldPath));
      for (const f of split ? renameViews(change) : [change]) if (kind(f.path)) views.push(f);
    }
    const msbuild: Array<{ f: FileChange; b: Side; a: Side }> = [];
    for (const f of views) {
      if (RULESET.test(f.path)) {
        compareRuleSet(f, out);
        continue;
      }
      if (f.status !== 'deleted' && f.after === null) {
        if (!nowLink(f) && (f.status === 'added' || f.before !== null)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
        continue;
      }
      if (f.status !== 'added' && f.before === null) continue;
      if (MSBUILD.test(f.path) || RSP.test(f.path)) {
        try {
          const rsp = RSP.test(f.path);
          msbuild.push({ f, b: side(f.status === 'added' ? null : f.before, rsp), a: side(f.status === 'deleted' ? null : f.after, rsp) });
        } catch {
          if (!nowLink(f) && (f.status === 'added' || f.before !== null)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
        }
      } else if (EDITORCONFIG.test(f.path)) {
        try {
          compareEditorconfig(f, out, f.status === 'added' ? inheritedEditor(ctx, f.path) : undefined);
        } catch {
          if (!nowLink(f) && (f.status === 'added' || f.before !== null)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
        }
      } else compareRunsettings(f, out);
    }
    const g = gains(msbuild);
    for (const { f, b, a } of msbuild) {
      let before = b;
      if (f.status === 'added') {
        const ancestor = ancestorMsbuild(ctx, f.path);
        if (ancestor) {
          const ancestorSide = side(ancestor.text, ancestor.rsp);
          before = importsFile(a.imports, f.path, ancestor.path) ? side(null, ancestor.rsp) : ancestorSide;
        }
      }
      compareMsbuild(f, before, a, g, out);
    }

    // A settings file referenced by a changed project can have any extension. Include it even
    // when its path is not one of the conventional .runsettings names.
    const targets = new Set<string>();
    for (const { f, a } of msbuild) {
      for (const name of ['RunSettingsFilePath', 'VSTestSetting']) for (const p of props(a.props, name)) targets.add(joinPath(parentPath(f.path), p.value.replace(/\\/g, '/')));
    }
    const seen = new Set(views.map((f) => f.path));
    for (const f of ctx.files) {
      if (seen.has(f.path)) continue;
      // The project pointing to this file may be unchanged. Require an XML document here,
      // since tests and documentation often quote a TestCaseFilter as an example.
      const text = f.after ?? f.before ?? '';
      if (!targets.has(f.path) && !(/^\s*</.test(text) && /<RunSettings\b/i.test(text) && /<TestCaseFilter\b/i.test(text))) continue;
      compareRunsettings(f, out);
    }
    return out;
  },
};

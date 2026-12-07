import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, unreadableDraft, type Draft, type RuleContext } from './types.js';

/**
 * .NET build and analyzer settings: MSBuild project files (`*.csproj`, `Directory.Build.props`,
 * `Directory.Build.targets`), analyzer severities in `.editorconfig` and `.globalconfig`, and test
 * filters in `.runsettings`. A setting moved from one changed project file to another in the
 * same change is not a weakening.
 */

const MSBUILD = /(^|\/)(?:[^/]+\.(?:cs|vb|fs)proj|Directory\.Build\.(?:props|targets))$/i;
const EDITORCONFIG = /(^|\/)\.(?:editorconfig|globalconfig)$/;
const RUNSETTINGS = /\.runsettings$/i;
const isDotnetConfig = (p: string) => MSBUILD.test(p) || EDITORCONFIG.test(p) || RUNSETTINGS.test(p);

// ------------------------------------------------------------------ a forgiving XML reader

/** XML comments blanked out, keeping offsets. */
const uncomment = (text: string) => text.replace(/<!--[^]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));

interface Prop {
  value: string;
  at: number;
}

/** Every element that holds only text, such as `<Nullable>enable</Nullable>`, by lowercase name. */
function elements(text: string): Map<string, Prop[]> {
  const out = new Map<string, Prop[]>();
  const re = /<([A-Za-z_][\w.-]*)(?:\s[^<>]*)?>([^<]*)<\/\1\s*>/g;
  const t = uncomment(text);
  for (let m = re.exec(t); m; m = re.exec(t)) {
    const name = m[1]!.toLowerCase();
    const value = m[2]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
    out.set(name, [...(out.get(name) ?? []), { value, at: m.index }]);
  }
  return out;
}

/** Values of an attribute on every element of a name: `<Compile Remove="x" />`. */
function attrValues(text: string, element: string, attr: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${element}\\b[^<>]*?\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'gi');
  const t = uncomment(text);
  for (let m = re.exec(t); m; m = re.exec(t)) out.push((m[1] ?? m[2] ?? '').trim());
  return out;
}

const values = (p: Map<string, Prop[]>, name: string) => (p.get(name.toLowerCase()) ?? []).map((x) => x.value.toLowerCase());
const count = (xs: string[], v: string) => xs.filter((x) => x === v).length;

function lineAt(text: string | null, needle: RegExp | string): number {
  if (!text) return 1;
  const i = typeof needle === 'string' ? text.toLowerCase().indexOf(needle.toLowerCase()) : text.search(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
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
}

function side(text: string | null): Side {
  return text === null ? { props: new Map(), removes: [] } : { props: elements(text), removes: attrValues(text, 'Compile', 'Remove') };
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
    if (th.length && !values(b.props, 'threshold').length) g.threshold = Math.max(g.threshold, Math.min(...th));
  }
  return g;
}

const thresholds = (xs: string[]) => xs.flatMap((x) => x.split(/[,;]/)).map((x) => parseFloat(x)).filter((n) => !Number.isNaN(n));

function compareMsbuild(f: FileChange, b: Side, a: Side, g: Gains, out: Draft[]) {
  const text = f.after ?? f.before;
  const old = f.status === 'deleted';
  const push = (rule: string, message: string, key: string, needle: string | RegExp, evidence?: Draft['evidence']) =>
    out.push({ rule, file: f.path, side: old ? 'old' : undefined, line: lineAt(text, needle), message, evidence, hint: hintFor(rule), key });

  for (const [name, label] of [['TreatWarningsAsErrors', 'TreatWarningsAsErrors'], ['MSBuildTreatWarningsAsErrors', 'MSBuildTreatWarningsAsErrors'], ['CodeAnalysisTreatWarningsAsErrors', 'CodeAnalysisTreatWarningsAsErrors']] as const) {
    const bv = values(b.props, name);
    const av = values(a.props, name);
    const lost = count(av, 'true') < count(bv, 'true') && !g.trueOf.has(name.toLowerCase());
    const off = count(av, 'false') > count(bv, 'false');
    if (lost || off) push('config/typecheck-loosened', off ? `Set ${label} to false, so warnings no longer fail the build.` : `Removed ${label}, so warnings no longer fail the build.`, name, `<${name}`);
  }

  const bn = values(b.props, 'nullable');
  const an = values(a.props, 'nullable');
  const rank = (xs: string[]) => Math.max(-1, ...xs.map((v) => NULLABLE[v] ?? -1));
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
  if (lvB.length && lvA.length && Math.min(...lvA) < Math.min(...lvB)) push('config/typecheck-loosened', `Lowered <WarningLevel> from ${Math.min(...lvB)} to ${Math.min(...lvA)}.`, 'WarningLevel', '<WarningLevel');

  const analysisKeys = new Set([...b.props.keys(), ...a.props.keys()].filter((k) => /^analysis(level|mode)\w*$/.test(k)));
  for (const k of analysisKeys) {
    const bv = values(b.props, k).at(-1);
    const av = values(a.props, k).at(-1);
    if (bv === av) continue;
    const name = text?.match(new RegExp(`<(${k})\\b`, 'i'))?.[1] ?? k;
    let lowered = false;
    if (k.startsWith('analysismode')) lowered = (MODE[av ?? 'default'] ?? 2) < (MODE[bv ?? 'default'] ?? 2);
    else {
      const [vb, mb] = analysisLevel(bv);
      const [va, ma] = analysisLevel(av);
      lowered = va < vb || ma < mb;
    }
    if (lowered) push('config/lint-weakened', `Lowered <${name}> from ${bv ?? 'the default'} to ${av ?? 'the default'}, so fewer analyzer rules run.`, k, `<${name}`);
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
  if (thB.length && (thA.length < thB.length || thA.some((n, i) => n < (thB[i] ?? n))) && !(thA.length === 0 && g.threshold >= Math.min(...thB))) {
    push('config/test-config-weakened', thA.length ? `Lowered the coverage <Threshold> from ${thB.join(',')} to ${thA.join(',')}.` : `Removed the coverage <Threshold> of ${thB.join(',')}.`, 'Threshold', '<Threshold');
  }

  if (count(values(a.props, 'IsTestProject'), 'false') > count(values(b.props, 'IsTestProject'), 'false')) {
    push('config/test-config-weakened', 'Set <IsTestProject> to false, so dotnet test no longer runs this project.', 'IsTestProject', '<IsTestProject');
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

/** Analyzer severities by section and key. */
function severities(text: string | null): Map<string, { section: string; key: string; value: string }> {
  const out = new Map<string, { section: string; key: string; value: string }>();
  if (!text) return out;
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const h = /^\[(.*)\]$/.exec(line);
    if (h) {
      section = h[1]!;
      continue;
    }
    const kv = /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    if (!SEVERITY_KEY.test(key)) continue;
    const value = (/^\w+/.exec(kv[2]!.toLowerCase())?.[0] ?? '');
    if (!(value in SEVERITY)) continue;
    out.set(`${section}\u0000${key}`, { section, key, value });
  }
  return out;
}

const ruleOf = (key: string) => /^dotnet_diagnostic\.([\w-]+)\./.exec(key)?.[1]?.toUpperCase() ?? (key.replace(/^dotnet_analyzer_diagnostic\.?/, '').replace(/\.?severity$/, '') || 'all analyzers');

function compareEditorconfig(f: FileChange, out: Draft[]) {
  const b = severities(f.status === 'added' ? null : f.before);
  const a = severities(f.status === 'deleted' ? null : f.after);
  const lowered: string[] = [];
  let needle = '';
  for (const [k, x] of a) {
    const prev = b.get(k);
    const now = SEVERITY[x.value]!;
    if (prev ? now < SEVERITY[prev.value]! : now <= 1) {
      lowered.push(`${ruleOf(x.key)} (${prev ? `${prev.value} → ` : ''}${x.value})`);
      needle ||= x.key;
    }
  }
  for (const [k, x] of b) {
    if (a.has(k) || SEVERITY[x.value]! < 3) continue;
    // Moved to another section at the same severity or higher.
    if ([...a.values()].some((y) => y.key === x.key && SEVERITY[y.value]! >= SEVERITY[x.value]!)) continue;
    lowered.push(`${ruleOf(x.key)} (${x.value} → unset)`);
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
  const filter = (t: string | null) => (t ? (elements(t).get('testcasefilter') ?? []).map((x) => x.value).filter(Boolean).join(' & ') : '');
  const b = filter(f.status === 'added' ? null : f.before);
  const a = filter(f.status === 'deleted' ? null : f.after);
  if (!a || a === b || (b && !a.includes(b) && a.length <= b.length)) return;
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

// ------------------------------------------------------------------ the reader

export const dotnetConfig: ConfigReader = {
  name: '.NET build and analyzers',
  isConfig: isDotnetConfig,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const views: FileChange[] = [];
    for (const change of ctx.files) {
      const kind = (p: string) => (MSBUILD.test(p) ? 'msbuild' : EDITORCONFIG.test(p) ? 'editorconfig' : RUNSETTINGS.test(p) ? 'runsettings' : null);
      // Renamed to a name the build doesn't read the same way: gone from where it was.
      const split = change.oldPath && change.oldPath !== change.path && (kind(change.oldPath) !== kind(change.path) || /Directory\.Build|\.editorconfig|\.globalconfig/.test(change.oldPath));
      for (const f of split ? renameViews(change) : [change]) if (kind(f.path)) views.push(f);
    }
    const msbuild: Array<{ f: FileChange; b: Side; a: Side }> = [];
    for (const f of views) {
      if (f.status !== 'deleted' && f.after === null) {
        if (!nowLink(f) && (f.status === 'added' || f.before !== null)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
        continue;
      }
      if (f.status !== 'added' && f.before === null) continue;
      if (MSBUILD.test(f.path)) msbuild.push({ f, b: side(f.status === 'added' ? null : f.before), a: side(f.status === 'deleted' ? null : f.after) });
      else if (f.status === 'added') continue;
      else if (EDITORCONFIG.test(f.path)) compareEditorconfig(f, out);
      else compareRunsettings(f, out);
    }
    const g = gains(msbuild);
    for (const { f, b, a } of msbuild) if (f.status !== 'added') compareMsbuild(f, b, a, g, out);
    return out;
  },
};

import { readEndSource } from '../lang/endSource.js';
import type { FileChange } from '../types.js';
import { lineOf, lineStarts } from './configLines.js';
import type { ConfigReader } from './langConfig.js';
import { clip, type Draft, nowLink, parseYaml as readYaml, renameViews, type RuleContext, stripBom, unreadableDraft } from './types.js';

/**
 * Ruby tool configs: RuboCop (`.rubocop.yml` and its todo file), SimpleCov thresholds and filters
 * (`.simplecov` and the spec and test helpers), RSpec's filters in the helpers, and `.rspec`.
 */

const RUBOCOP = /(^|\/)\.rubocop\.ya?ml$/;
const TODO = /(^|\/)\.rubocop_todo\.ya?ml$/;
const HELPER = /(^|\/)(\.simplecov|spec_helper\.rb|rails_helper\.rb|test_helper\.rb)$/;
const RSPEC = /(^|\/)\.rspec(?:-local)?$/;
const ANY = [RUBOCOP, TODO, HELPER, RSPEC];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The parsed YAML, null for no file, 'broken' for one that doesn't parse, 'erb' for one RuboCop runs through ERB first. */
function parseYaml(text: string | null): Obj | null | 'broken' | 'erb' {
  if (text === null) return null;
  if (text.includes('<%')) return 'erb';
  try {
    // RuboCop uses Psych's YAML 1.1 booleans (`off`, `no`, `on`, `yes`) and resolves merge
    // keys. YAML 1.2 would turn those values into strings and miss a disabled cop.
    const v = readYaml(stripBom(text), { version: '1.1', merge: true, logLevel: 'error' }) as unknown;
    return v === null || v === undefined ? {} : isObj(v) ? v : 'broken';
  } catch {
    return 'broken';
  }
}

/** Paths that are never the project's own code, so excluding them from a check hides nothing. */
const BENIGN_ROOT = /^(vendor|node_modules|tmp|log|coverage|\.git|\.bundle|bin)$/;
function benignPath(value: string): boolean {
  let path = value.trim().replace(/^(?:\.\/)+/, '');
  // A wildcard before the benign folder can also match project code (`**/vendor/../app`).
  if (path.startsWith('**/')) return false;
  path = path.replace(/\/$/, '');
  let core = path;
  while (/\/\*{1,2}$/.test(core)) core = core.replace(/\/\*{1,2}$/, '');
  if (core.includes('..') || /[{}\[\]()|+?^$\\]/.test(core)) return false;
  const segments = core.split('/');
  if (segments.some((s) => !s || s === '..' || /[*?{}\[\]()|+^$\\]/.test(s))) return false;
  if (BENIGN_ROOT.test(segments[0] ?? '')) return true;
  return /^db\/(?:schema\.rb|\w+_schema\.rb|structure\.sql)$/.test(core);
}

/** RuboCop's defaults for the limits agents most often raise. */
const DEFAULT_MAX: Record<string, number> = {
  'Metrics/AbcSize': 17,
  'Metrics/BlockLength': 25,
  'Metrics/BlockNesting': 3,
  'Metrics/ClassLength': 100,
  'Metrics/CyclomaticComplexity': 7,
  'Metrics/MethodLength': 10,
  'Metrics/ModuleLength': 100,
  'Metrics/ParameterLists': 5,
  'Metrics/PerceivedComplexity': 8,
  'Layout/LineLength': 120,
  'RSpec/ExampleLength': 5,
  'RSpec/MultipleExpectations': 1,
  'RSpec/MultipleMemoizedHelpers': 5,
  'RSpec/NestedGroups': 3,
};
const SEVERITY_RANK: Record<string, number> = { info: 1, refactor: 2, convention: 3, warning: 4, error: 5, fatal: 6 };
Object.setPrototypeOf(SEVERITY_RANK, null);
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(DEFAULT_MAX, null);

/** Top-level keys that configure a cop or a department (`Style/StringLiterals`, `Metrics`). */
const isCopKey = (k: string) => /^[A-Z]\w*(\/[A-Z]\w*)*$/.test(k) && k !== 'AllCops';

/** `- rubocop-rspec` or `- rubocop-rspec: { plugin_class_name: ... }`. */
const names = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => (isObj(x) ? Object.keys(x) : [String(x)])) : list(v));
const plugins = (c: Obj) => [...names(c.require), ...names(c.plugins)].filter((p) => /^rubocop-/.test(p));

// ------------------------------------------------------------------ .rubocop.yml

function compareRubocop(f: FileChange, b: Obj, a: Obj, out: Draft[]) {
  const starts = lineStarts(f.after);
  const fileStart = out.length;
  const push = (message: string, needle: string, key: string, severity?: Draft['severity'], evidence?: Draft['evidence']) =>
    out.length - fileStart >= 256
      ? undefined
      : out.push({ rule: 'config/lint-weakened', severity, file: f.path, line: lineOf(f.after, needle, starts), message, evidence, hint: 'Undo the change and fix what RuboCop reports.', key });
  const cop = (c: Obj, k: string): Obj => (isObj(c[k]) ? (c[k] as Obj) : {});

  const off = Object.keys(a).filter((k) => isCopKey(k) && cop(a, k).Enabled === false && cop(b, k).Enabled !== false);
  if (off.length) push(`Turned off RuboCop ${off.length === 1 ? 'cop' : 'cops'} ${off.join(', ')}.`, `${off[0]}:`, `off:${off.join(',')}`);

  const invalidEnabled = Object.keys(a).filter((k) => isCopKey(k) && 'Enabled' in cop(a, k) && typeof cop(a, k).Enabled !== 'boolean' && cop(a, k).Enabled !== undefined);
  if (invalidEnabled.length) push(`RuboCop ${invalidEnabled.length === 1 ? 'cop has' : 'cops have'} a non-boolean Enabled value (${invalidEnabled.join(', ')}), so its effective setting is not checked safely.`, `${invalidEnabled[0]}:`, `enabled-value:${invalidEnabled.join(',')}`, 'warning');

  if (cop(a, 'AllCops').DisabledByDefault === true && cop(b, 'AllCops').DisabledByDefault !== true) push('RuboCop now starts with every cop turned off (AllCops: DisabledByDefault: true).', 'DisabledByDefault', 'disabled-by-default');

  const lostPlugins = plugins(b).filter((p) => !plugins(a).includes(p));
  if (lostPlugins.length) push(`RuboCop no longer loads ${lostPlugins.join(', ')}, so ${lostPlugins.length === 1 ? 'its' : 'their'} cops are off.`, 'require', `plugins:${lostPlugins.join(',')}`);

  const todo = (c: Obj) => list(c.inherit_from).some((p) => TODO.test(p) || /todo/i.test(p));
  if (todo(a) && !todo(b)) push('RuboCop now inherits a todo file, which turns off every offense it lists.', 'inherit_from', 'inherit-todo');

  const inherited = (c: Obj): string[] => {
    const files = list(c.inherit_from).map((x) => `file:${x}`);
    const gems = isObj(c.inherit_gem)
      ? Object.entries(c.inherit_gem).flatMap(([gem, value]) => list(value).map((x) => `gem:${gem}:${x}`))
      : [];
    return [...files, ...gems];
  };
  const newInherited = inherited(a).filter((x) => !inherited(b).includes(x) && !/todo/i.test(x));
  if (newInherited.length) push(`RuboCop now inherits ${newInherited.join(', ')}, whose cops and exclusions are not visible here.`, 'inherit_', `inherit-added:${newInherited.join('|')}`, 'warning');

  // An explicit `Enabled: true` is a gain only when the cop was actually disabled before. A
  // missing entry inherits RuboCop's defaults (normally enabled), so adding it must not excuse a
  // raised Max or a new Exclude.
  const wasDisabled = (k: string) => {
    const own = cop(b, k);
    if ('Enabled' in own) return own.Enabled === false;
    const department = cop(b, k.split('/')[0]!);
    if ('Enabled' in department) return department.Enabled === false;
    return cop(b, 'AllCops').DisabledByDefault === true;
  };
  const turnedOn = (k: string) => {
    const department = k.split('/')[0]!;
    // A brand-new department with no previously configured cops is the one case where the old
    // config gives us no concrete default to compare; its child settings are gains together with
    // the department. Once a cop was already configured, an explicit department flag must not
    // hide later Max or Exclude changes.
    const freshDepartment = cop(a, department).Enabled === true && !(department in b) && !(k in b);
    return freshDepartment || [k, department].some((x) => cop(a, x).Enabled === true && wasDisabled(x));
  };

  const includeNarrowed = (before: string[], after: string[]) => {
    if (!after.length || JSON.stringify(before) === JSON.stringify(after)) return false;
    if (!before.length) return true;
    return before.some((p) => !after.includes(p));
  };

  for (const k of ['AllCops', ...Object.keys(a).filter(isCopKey)]) {
    if (k !== 'AllCops' && turnedOn(k)) continue;
    const includeBefore = list(cop(b, k).Include);
    const includeAfter = list(cop(a, k).Include);
    if (includeNarrowed(includeBefore, includeAfter)) {
      push(`RuboCop now checks fewer files for ${k === 'AllCops' ? 'all cops' : `the ${k} cop`} (Include was narrowed).`, 'Include', `include:${k}`, 'warning', { after: clip(includeAfter.join('\n'), 300) });
    }
    const had = new Set(list(cop(b, k).Exclude));
    // Sorbet's `.rbi` signature files hold no code to lint.
    // Dropping an Include broadens the cop's scope; an Exclude added in the same edit does not
    // make that edit weaker (and is how a scoped cop is commonly widened safely).
    const includeBroadened = includeBefore.length > 0 && includeAfter.length === 0;
    const added = includeBroadened ? [] : list(cop(a, k).Exclude).filter((p) => !had.has(p) && !/\.rbi$/.test(p) && !(k === 'AllCops' && benignPath(p)));
    if (!added.length || cop(a, k).Enabled === false) continue;
    const what = k === 'AllCops' ? 'RuboCop no longer checks' : `RuboCop's ${k} no longer checks`;
    push(`${what} ${added.map((p) => `"${p}"`).join(', ')}.`, 'Exclude', `exclude:${k}:${added.join('|')}`, 'warning', { after: clip(added.join('\n'), 300) });
  }

  for (const k of Object.keys(a).filter(isCopKey)) {
    const after = num(cop(a, k).Max);
    if (after === undefined || turnedOn(k)) continue;
    const before = num(cop(b, k).Max) ?? DEFAULT_MAX[k];
    if (before === undefined || after <= before) continue;
    push(`Raised the limit of RuboCop's ${k} from ${before} to ${after}.`, `${k}:`, `max:${k}`, 'warning', { before: `Max: ${before}`, after: `Max: ${after}` });
  }

  for (const k of Object.keys(a).filter(isCopKey)) {
    const after = typeof cop(a, k).Severity === 'string' ? SEVERITY_RANK[String(cop(a, k).Severity).toLowerCase()] : undefined;
    if (after === undefined) continue;
    const before = typeof cop(b, k).Severity === 'string' ? SEVERITY_RANK[String(cop(b, k).Severity).toLowerCase()] ?? 3 : 3;
    if (after >= before) continue;
    push(`Lowered RuboCop's ${k} severity, so offenses at ${String(cop(a, k).Severity)} no longer fail the run.`, 'Severity', `severity:${k}`, 'warning', { before: String(cop(b, k).Severity ?? 'convention'), after: String(cop(a, k).Severity) });
  }
}

// ------------------------------------------------------------------ .rubocop_todo.yml

/** The offenses a todo file lists: RuboCop writes `# Offense count: N` above each cop. */
const offenses = (text: string) => [...text.matchAll(/^#\s*Offense count:\s*(\d+)/gm)].reduce((n, m) => n + Number(m[1]), 0);

function compareTodo(f: FileChange, b: Obj, a: Obj, out: Draft[]) {
  const before = offenses(f.before ?? '');
  const after = offenses(f.after ?? '');
  const hint = 'Fix the new offenses instead of adding them to the todo file.';
  if (before > 0 && after > 0) {
    if (after > before) out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, line: 1, message: `RuboCop's todo file now tolerates ${after} offenses, up from ${before}.`, evidence: { before: `${before} offenses`, after: `${after} offenses` }, hint, key: 'todo:count' });
    return;
  }
  const cops = Object.keys(a).filter((k) => isCopKey(k) && !(k in b));
  const excludes = Object.keys(a).filter(isCopKey).flatMap((k) => {
    const had = new Set(list(isObj(b[k]) ? (b[k] as Obj).Exclude : undefined));
    return list(isObj(a[k]) ? (a[k] as Obj).Exclude : undefined).filter((p) => !had.has(p));
  });
  if (cops.length) out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, line: lineOf(f.after, `${cops[0]}:`), message: `Added ${cops.join(', ')} to RuboCop's todo file, so ${cops.length === 1 ? 'its' : 'their'} offenses no longer fail the lint.`, hint, key: `todo:cops:${cops.join(',')}` });
  else if (excludes.length) out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, line: lineOf(f.after, excludes[0]!), message: `Added ${excludes.length} ${excludes.length === 1 ? 'file' : 'files'} to RuboCop's todo file.`, evidence: { after: clip(excludes.join('\n'), 300) }, hint, key: `todo:exclude:${excludes.join('|')}` });
}

// ------------------------------------------------------------------ SimpleCov and RSpec helpers

/** The code with comments blanked, so a commented-out threshold doesn't count. */
const code = (text: string | null) => (text === null ? '' : readEndSource(text, 'ruby').code);

/** `minimum_coverage 90`, `minimum_coverage line: 90, branch: 80`: the thresholds by kind. */
function thresholds(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of text.matchAll(/\b(minimum_coverage_by_file|minimum_coverage)\b\s*\(?\s*([^\n)]*)/g)) {
    const which = m[1] === 'minimum_coverage' ? '' : ' per file';
    const args = m[2]!;
    const plain = /^(\d+(?:\.\d+)?)/.exec(args.trim());
    if (plain) out.set(`line${which}`, Number(plain[1]));
    for (const kv of args.matchAll(/\b(line|branch):\s*(\d+(?:\.\d+)?)/g)) out.set(`${kv[1]}${which}`, Number(kv[2]));
  }
  return out;
}

/** The literal an `add_filter` takes: `"/lib/x"`, `%r{^/x}`, `/x/`. A trailing `unless ...` is not part of it. */
const FILTER_LITERAL = /^(?:%r\{[^}\n]*\}|%r\([^)\n]*\)|%r\[[^\]\n]*\]|\/(?:\\.|[^/\n])*\/|"(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*')[a-z]*/;
const filters = (text: string) =>
  [...text.matchAll(/\badd_filter\b[ \t]*\(?[ \t]*/g)].flatMap((m) => FILTER_LITERAL.exec(text.slice(m.index + m[0].length))?.[0] ?? []);
/** A filter without its delimiters or escapes, so `%r{^/build.rb$}` and `%r{^/build\.rb$}` are the same. */
const canonFilter = (filter: string) => filter.replace(/^%r[{([]|^["'/]/, '').replace(/[})\]"'/][a-z]*$/, '').replace(/\\(.)/g, '$1');
/** A filter for test code, vendored code, config or type stubs, which coverage leaves out anyway. */
const benignFilter = (filter: string) => {
  const core = canonFilter(filter).replace(/[\^$]/g, '').replace(/^\/+|\/+$/g, '');
  return /^(spec|test|features|vendor|config|db|bin|tmp|\.bundle|vendor\/bundle|sorbet|sorbet\/rbi|yard)$/.test(core);
};
const exclusions = (text: string) => [...text.matchAll(/\bfilter_run_excluding\s*\(?\s*([^\n)]*)/g)].flatMap((m) => m[1]!.split(',').map((x) => x.trim()).filter(Boolean));

interface HelperFacts {
  before: string;
  after: string;
  beforeThresholds: Map<string, number>;
  afterThresholds: Map<string, number>;
}

function helperFacts(f: FileChange): HelperFacts {
  const before = code(f.before);
  const after = code(f.after);
  return { before, after, beforeThresholds: thresholds(before), afterThresholds: thresholds(after) };
}

function coverageConfig(path: string): string {
  const parts = path.split('/');
  parts.pop();
  if (parts.at(-1) === 'spec' || parts.at(-1) === 'test') parts.pop();
  return [...parts, '.simplecov'].join('/');
}

function compareHelper(f: FileChange, facts: HelperFacts, elsewhere: Map<string, Map<string, number>>, out: Draft[]) {
  const b = facts.before;
  const a = facts.after;
  const tb = facts.beforeThresholds;
  const ta = facts.afterThresholds;
  const starts = lineStarts(f.after);
  for (const [kind, before] of tb) {
    const after = ta.get(kind);
    if (after !== undefined && after >= before) continue;
    // A threshold may move to the root `.simplecov` for this project, which SimpleCov actually
    // loads. A threshold in an unrelated changed helper is not evidence that this helper is safe.
    const root = coverageConfig(f.path);
    if (after === undefined && root !== f.path && (elsewhere.get(root)?.get(kind) ?? -1) >= before) continue;
    out.push({
      rule: 'config/test-config-weakened',
      file: f.path,
      line: lineOf(f.after, 'minimum_coverage', starts),
      message: after === undefined ? `Removed the SimpleCov ${kind} coverage threshold from ${f.path} (was ${before}%).` : `Lowered the SimpleCov ${kind} coverage threshold in ${f.path} from ${before}% to ${after}%.`,
      evidence: { before: `${kind}: ${before}`, after: after === undefined ? '(unset)' : `${kind}: ${after}` },
      hint: 'Restore the threshold and add tests to meet it.',
      key: `simplecov:${kind}`,
    });
  }
  if (/\brefuse_coverage_drop\b/.test(b) && !/\brefuse_coverage_drop\b/.test(a)) {
    out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: 1, message: `SimpleCov no longer fails when coverage drops (refuse_coverage_drop removed from ${f.path}).`, key: 'simplecov:refuse-drop' });
  }
  const hadFilters = new Set(filters(b).map(canonFilter));
  const newFilters = filters(a).filter((x) => !hadFilters.has(canonFilter(x)) && !benignFilter(x));
  if (newFilters.length) {
    out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: lineOf(f.after, newFilters[0]!, starts), message: `Coverage now skips ${newFilters.join(', ')} (add_filter in ${f.path}).`, hint: 'Test the code instead of hiding it from coverage.', key: `simplecov:filter:${newFilters.join('|')}` });
  }
  const hadEx = new Set(exclusions(b));
  const newEx = exclusions(a).filter((x) => !hadEx.has(x));
  if (newEx.length) {
    out.push({ rule: 'config/test-config-weakened', file: f.path, line: lineOf(f.after, 'filter_run_excluding', starts), message: `RSpec now skips examples tagged ${newEx.join(', ')} (filter_run_excluding in ${f.path}).`, hint: 'Remove the filter and make those examples pass.', key: `rspec:exclude:${newEx.join('|')}` });
  }
}

// ------------------------------------------------------------------ .rspec

interface Option {
  flag: string;
  value: string;
  raw: string;
}

const RSPEC_LONG_OPTIONS = ['--tag', '--exclude-pattern', '--example', '--dry-run', '--pattern', '--default-path'];
const MAX_RSPEC_OPTIONS = 256;

/** Ruby's Shellwords.split, kept small and bounded for one .rspec line. */
function shellSplit(line: string): string[] | 'broken' {
  const out: string[] = [];
  let token = '';
  let quote = '';
  let escaped = false;
  for (const c of line) {
    if (escaped) {
      token += c;
      escaped = false;
    } else if (quote === "'") {
      if (c === "'") quote = '';
      else token += c;
    } else if (c === '"') {
      quote = quote ? '' : '"';
    } else if (c === "'" && !quote) {
      quote = "'";
    } else if (c === '\\') {
      escaped = true;
    } else if (/\s/.test(c)) {
      if (token) {
        out.push(token);
        token = '';
      }
    } else {
      token += c;
    }
  }
  if (quote || escaped) return 'broken';
  if (token) out.push(token);
  return out;
}

function rspecFlag(token: string): { flag: string; attached: string | undefined } | null {
  const equals = token.indexOf('=');
  const head = equals >= 0 ? token.slice(0, equals) : token;
  const attached = equals >= 0 ? token.slice(equals + 1) : undefined;
  if (equals < 0 && head.startsWith('-t') && head.length > 2) return { flag: '--tag', attached: head.slice(2) };
  if (equals < 0 && head.startsWith('-e') && head.length > 2) return { flag: '--example', attached: head.slice(2) };
  if (equals < 0 && head.startsWith('-P') && head.length > 2) return { flag: '--pattern', attached: head.slice(2) };
  if (head === '-t') return { flag: '--tag', attached };
  if (head === '-e') return { flag: '--example', attached };
  if (head === '-P') return { flag: '--pattern', attached };
  if (!head.startsWith('--')) return null;
  const candidates = RSPEC_LONG_OPTIONS.filter((option) => option.startsWith(head));
  return candidates.length === 1 ? { flag: candidates[0]!, attached } : null;
}

/** The options in `.rspec` and `.rspec-local` that run fewer examples. */
function rspecOptions(text: string | null): Option[] | 'broken' {
  if (!text) return [];
  const out: Option[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const words = shellSplit(line);
    if (words === 'broken') return 'broken';
    for (let i = 0; i < words.length; i++) {
      const parsed = rspecFlag(words[i]!);
      if (!parsed) continue;
      const { flag, attached } = parsed;
      if (flag === '--dry-run') {
        if (out.length >= MAX_RSPEC_OPTIONS) return 'broken';
        out.push({ flag, value: '', raw: words[i]! });
        continue;
      }
      const value = attached ?? words[++i];
      if (value === undefined) return 'broken';
      if (out.length >= MAX_RSPEC_OPTIONS) return 'broken';
      out.push({ flag, value, raw: `${words[i - (attached === undefined ? 1 : 0)] ?? flag} ${value}`.trim() });
    }
  }
  return out;
}

function compareRspec(f: FileChange, out: Draft[]) {
  const key = (o: Option) => `${o.flag} ${o.value}`;
  const before = rspecOptions(f.before);
  const after = rspecOptions(f.after);
  if (before === 'broken' || after === 'broken') return;
  const starts = lineStarts(f.after);
  const had = new Set(before.map(key));
  for (const o of after.filter((x) => !had.has(key(x)))) {
    const { flag, value } = o;
    const message =
      flag === '--dry-run'
        ? `RSpec now lists the examples without running them (--dry-run in ${f.path}).`
        : flag === '--exclude-pattern'
          ? `RSpec no longer loads spec files matching ${value} (--exclude-pattern in ${f.path}).`
          : flag === '--example'
            ? `RSpec now runs only examples named ${value} (--example in ${f.path}).`
            : flag === '--pattern'
              ? `RSpec now loads only spec files matching ${value} (--pattern in ${f.path}).`
              : flag === '--default-path'
                ? `RSpec now uses ${value} as its default path, so other spec paths are not loaded (--default-path in ${f.path}).`
            : value.startsWith('~')
              ? `RSpec now skips examples tagged ${value.slice(1)} (--tag ${value} in ${f.path}).`
              : `RSpec now runs only examples tagged ${value} (--tag ${value} in ${f.path}).`;
    out.push({ rule: 'config/test-config-weakened', file: f.path, line: lineOf(f.after, o.raw.split(/[=\s]/)[0]!, starts), message, hint: 'Remove the option so every example runs.', key: `rspec:${key(o)}` });
  }
}

// ------------------------------------------------------------------ dispatch

function check(f: FileChange, elsewhere: Map<string, Map<string, number>>, out: Draft[], facts?: HelperFacts) {
  if (HELPER.test(f.path)) {
    if (f.status !== 'added') compareHelper(f, facts ?? helperFacts(f), elsewhere, out);
    return;
  }
  if (RSPEC.test(f.path)) {
    if (f.status !== 'deleted') {
      const afterOptions = f.after?.includes('<%') || f.before?.includes('<%') ? 'broken' : rspecOptions(f.after);
      if (afterOptions === 'broken' && !nowLink(f)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
      else compareRspec(f, out);
    }
    return;
  }
  const before = f.status === 'added' && RUBOCOP.test(f.path) ? {} : f.status === 'added' ? null : parseYaml(f.before);
  const after = f.status === 'deleted' ? null : parseYaml(f.after);
  if (after === 'erb') {
    if (!nowLink(f)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (before === null || before === 'broken' || before === 'erb') return;
  if (f.status === 'deleted') {
    if (!RUBOCOP.test(f.path)) return;
    const enabled = Object.keys(before).filter((k) => isCopKey(k) && isObj(before[k]) && (before[k] as Obj).Enabled === true);
    if (enabled.length || plugins(before).length) {
      out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}; RuboCop falls back to its defaults, without the cops and plugins it turned on.`, hint: 'Restore the config.', key: 'deleted' });
    }
    return;
  }
  if (!after) return;
  if (RUBOCOP.test(f.path)) compareRubocop(f, before, after, out);
  else compareTodo(f, before, after, out);
}

export const rubyConfig: ConfigReader = {
  name: 'Ruby (RuboCop, SimpleCov, RSpec)',
  isConfig: (p) => ANY.some((re) => re.test(p)),
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const named = (p: string) => ANY.some((re) => re.test(p));
    const helperChanges = ctx.files.filter((f) => HELPER.test(f.path) || (f.oldPath !== undefined && HELPER.test(f.oldPath)));
    const totalHelperBytes = helperChanges.reduce((n, f) => n + (f.before?.length ?? 0) + (f.after?.length ?? 0), 0);
    // An incomplete coverage check must be visible. RuboCop and RSpec options can
    // still be checked, even if there were too many helpers to read.
    const overLimit = helperChanges.length > 256 || totalHelperBytes > 8 * 1024 * 1024;
    if (overLimit) {
      out.push({
        rule: 'config/unreadable', file: helperChanges[0]!.path, line: 1,
        message: 'The Ruby helpers are too large to compare in one change. Their coverage settings could not be verified.',
        hint: 'Split the changes to the helpers so their coverage settings can be checked.',
        key: 'ruby-helper-budget', wholeFile: true,
      });
    }

    // Parse each changed helper once. In particular, do not re-read every helper for each other
    // helper when deciding whether a threshold moved.
    const factsByChange = new Map<FileChange, HelperFacts>();
    const afterThresholdsByPath = new Map<string, Map<string, number>>();
    for (const change of overLimit ? [] : helperChanges) {
      const facts = helperFacts(change);
      factsByChange.set(change, facts);
      if (facts.after) afterThresholdsByPath.set(change.path, facts.afterThresholds);
    }
    for (const change of ctx.files) {
      // A renamed helper/config is two tool-visible operations even when both names are known
      // configs: each path has its own load semantics and the new file has no old baseline.
      const views = change.oldPath && (named(change.oldPath) || named(change.path)) ? renameViews(change) : [change];
      for (const f of views) {
        if (!named(f.path)) continue;
        if (HELPER.test(f.path)) {
          const original = factsByChange.get(change);
          if (!original) continue;
          const facts: HelperFacts = f.status === 'deleted'
            ? { ...original, after: '', afterThresholds: new Map() }
            : f.status === 'added'
              ? { ...original, before: '', beforeThresholds: new Map() }
              : original;
          check(f, afterThresholdsByPath, out, facts);
        } else {
          check(f, afterThresholdsByPath, out);
        }
      }
    }
    return out;
  },
};

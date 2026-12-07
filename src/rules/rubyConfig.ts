import YAML from 'yaml';
import { readEndSource } from '../lang/endSource.js';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, stripBom, unreadableDraft, type Draft, type RuleContext } from './types.js';

/**
 * Ruby tool configs: RuboCop (`.rubocop.yml` and its todo file), SimpleCov thresholds and filters
 * (`.simplecov` and the spec and test helpers), RSpec's filters in the helpers, and `.rspec`.
 */

const RUBOCOP = /(^|\/)\.rubocop\.ya?ml$/;
const TODO = /(^|\/)\.rubocop_todo\.ya?ml$/;
const HELPER = /(^|\/)(\.simplecov|spec_helper\.rb|rails_helper\.rb|test_helper\.rb)$/;
const RSPEC = /(^|\/)\.rspec$/;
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
    const v = YAML.parse(stripBom(text), { logLevel: 'error' }) as unknown;
    return v === null || v === undefined ? {} : isObj(v) ? v : 'broken';
  } catch {
    return 'broken';
  }
}

function lineOf(text: string | null, needle: string): number {
  if (!text) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

/** Paths that are never the project's own code, so excluding them from a check hides nothing. */
const BENIGN = /^(\.\/)?(\*\*\/)?(vendor|node_modules|tmp|log|coverage|\.git|\.bundle|bin|db\/schema\.rb|db\/\w*_schema\.rb|db\/structure\.sql)(\/|$|\*)/;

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
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(DEFAULT_MAX, null);

/** Top-level keys that configure a cop or a department (`Style/StringLiterals`, `Metrics`). */
const isCopKey = (k: string) => /^[A-Z]\w*(\/[A-Z]\w*)*$/.test(k) && k !== 'AllCops';

/** `- rubocop-rspec` or `- rubocop-rspec: { plugin_class_name: ... }`. */
const names = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((x) => (isObj(x) ? Object.keys(x) : [String(x)])) : list(v));
const plugins = (c: Obj) => [...names(c.require), ...names(c.plugins)].filter((p) => /^rubocop-/.test(p));

// ------------------------------------------------------------------ .rubocop.yml

function compareRubocop(f: FileChange, b: Obj, a: Obj, out: Draft[]) {
  const push = (message: string, needle: string, key: string, severity?: Draft['severity'], evidence?: Draft['evidence']) =>
    out.push({ rule: 'config/lint-weakened', severity, file: f.path, line: lineOf(f.after, needle), message, evidence, hint: 'Undo the change and fix what RuboCop reports.', key });
  const cop = (c: Obj, k: string): Obj => (isObj(c[k]) ? (c[k] as Obj) : {});

  const off = Object.keys(a).filter((k) => isCopKey(k) && cop(a, k).Enabled === false && cop(b, k).Enabled !== false);
  if (off.length) push(`Turned off RuboCop ${off.length === 1 ? 'cop' : 'cops'} ${off.join(', ')}.`, `${off[0]}:`, `off:${off.join(',')}`);

  if (cop(a, 'AllCops').DisabledByDefault === true && cop(b, 'AllCops').DisabledByDefault !== true) push('RuboCop now starts with every cop turned off (AllCops: DisabledByDefault: true).', 'DisabledByDefault', 'disabled-by-default');

  const lostPlugins = plugins(b).filter((p) => !plugins(a).includes(p));
  if (lostPlugins.length) push(`RuboCop no longer loads ${lostPlugins.join(', ')}, so ${lostPlugins.length === 1 ? 'its' : 'their'} cops are off.`, 'require', `plugins:${lostPlugins.join(',')}`);

  const todo = (c: Obj) => list(c.inherit_from).some((p) => TODO.test(p) || /todo/i.test(p));
  if (todo(a) && !todo(b)) push('RuboCop now inherits a todo file, which turns off every offense it lists.', 'inherit_from', 'inherit-todo');

  // A cop or department this change turns on (`Enabled: true` where it was not before) was off
  // somewhere else, so its new limits and exclusions are a gain, not a loss.
  const turnedOn = (k: string) => [k, k.split('/')[0]!].some((x) => cop(a, x).Enabled === true && cop(b, x).Enabled !== true);

  for (const k of ['AllCops', ...Object.keys(a).filter(isCopKey)]) {
    if (k !== 'AllCops' && turnedOn(k)) continue;
    // A cop whose Include changed too was reshaped, not narrowed: `Include: ["**/*.rbi"]` traded for
    // every file but a few is wider, not narrower.
    if (k !== 'AllCops' && JSON.stringify(list(cop(b, k).Include)) !== JSON.stringify(list(cop(a, k).Include))) continue;
    const had = new Set(list(cop(b, k).Exclude));
    // Sorbet's `.rbi` signature files hold no code to lint.
    const added = list(cop(a, k).Exclude).filter((p) => !had.has(p) && !/\.rbi$/.test(p) && !(k === 'AllCops' && BENIGN.test(p)));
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

function compareHelper(f: FileChange, elsewhere: Map<string, number>, out: Draft[]) {
  const b = code(f.before);
  const a = code(f.after);
  const tb = thresholds(b);
  const ta = thresholds(a);
  for (const [kind, before] of tb) {
    const after = ta.get(kind);
    if (after !== undefined && after >= before) continue;
    // Moved to another helper in the same change (`spec_helper.rb` to `.simplecov`), and no lower there.
    if (after === undefined && (elsewhere.get(kind) ?? -1) >= before) continue;
    out.push({
      rule: 'config/test-config-weakened',
      file: f.path,
      line: lineOf(f.after, 'minimum_coverage'),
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
    out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: lineOf(f.after, newFilters[0]!), message: `Coverage now skips ${newFilters.join(', ')} (add_filter in ${f.path}).`, hint: 'Test the code instead of hiding it from coverage.', key: `simplecov:filter:${newFilters.join('|')}` });
  }
  const hadEx = new Set(exclusions(b));
  const newEx = exclusions(a).filter((x) => !hadEx.has(x));
  if (newEx.length) {
    out.push({ rule: 'config/test-config-weakened', file: f.path, line: lineOf(f.after, 'filter_run_excluding'), message: `RSpec now skips examples tagged ${newEx.join(', ')} (filter_run_excluding in ${f.path}).`, hint: 'Remove the filter and make those examples pass.', key: `rspec:exclude:${newEx.join('|')}` });
  }
}

// ------------------------------------------------------------------ .rspec

interface Option {
  flag: string;
  value: string;
  raw: string;
}

/** The options in `.rspec` that run fewer examples. */
function rspecOptions(text: string | null): Option[] {
  if (!text) return [];
  const opts = text.split('\n').map((l) => l.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean).join(' ');
  const out: Option[] = [];
  for (const m of opts.matchAll(/(?:^|\s)(--tag|-t|--exclude-pattern|--example|-e|--dry-run)(?:(?:=|\s+)("[^"]*"|'[^']*'|[^\s-]\S*))?/g)) {
    const flag = m[1] === '-t' ? '--tag' : m[1] === '-e' ? '--example' : m[1]!;
    out.push({ flag, value: flag === '--dry-run' ? '' : (m[2] ?? '').replace(/^["']|["']$/g, ''), raw: m[0].trim() });
  }
  return out;
}

function compareRspec(f: FileChange, out: Draft[]) {
  const key = (o: Option) => `${o.flag} ${o.value}`;
  const had = new Set(rspecOptions(f.before).map(key));
  for (const o of rspecOptions(f.after).filter((x) => !had.has(key(x)))) {
    const { flag, value } = o;
    const message =
      flag === '--dry-run'
        ? 'RSpec now lists the examples without running them (--dry-run in .rspec).'
        : flag === '--exclude-pattern'
          ? `RSpec no longer loads spec files matching ${value} (--exclude-pattern in .rspec).`
          : flag === '--example'
            ? `RSpec now runs only examples named ${value} (--example in .rspec).`
            : value.startsWith('~')
              ? `RSpec now skips examples tagged ${value.slice(1)} (--tag ${value} in .rspec).`
              : `RSpec now runs only examples tagged ${value} (--tag ${value} in .rspec).`;
    out.push({ rule: 'config/test-config-weakened', file: f.path, line: lineOf(f.after, o.raw.split(/[=\s]/)[0]!), message, hint: 'Remove the option so every example runs.', key: `rspec:${key(o)}` });
  }
}

// ------------------------------------------------------------------ dispatch

function check(f: FileChange, elsewhere: Map<string, number>, out: Draft[]) {
  if (HELPER.test(f.path)) {
    if (f.status !== 'added' && f.status !== 'deleted') compareHelper(f, elsewhere, out);
    return;
  }
  if (RSPEC.test(f.path)) {
    if (f.status !== 'deleted') compareRspec(f, out);
    return;
  }
  const before = f.status === 'added' ? null : parseYaml(f.before);
  const after = f.status === 'deleted' ? null : parseYaml(f.after);
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before || before === 'broken' || before === 'erb' || after === 'erb') return;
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
    for (const change of ctx.files) {
      // The highest coverage thresholds set in the other changed helpers, for a threshold that moved.
      const elsewhere = new Map<string, number>();
      for (const other of ctx.files) {
        if (other === change || !HELPER.test(other.path) || other.after === null) continue;
        for (const [kind, n] of thresholds(code(other.after))) elsewhere.set(kind, Math.max(n, elsewhere.get(kind) ?? -1));
      }
      const views = change.oldPath && named(change.oldPath) && !named(change.path) ? renameViews(change) : [change];
      for (const f of views) if (named(f.path)) check(f, elsewhere, out);
    }
    return out;
  },
};

import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, type Draft, nowLink, parseYaml, renameViews, type RuleContext, stripBom, unreadableDraft } from './types.js';

/**
 * golangci-lint config (`.golangci.yml`, `.yaml`, `.toml`, `.json`), in both its v1 and v2 shapes:
 * linters turned off or a lower default set, new exclusions, test files no longer linted, and
 * only new issues reported.
 */

const NAME = /(^|\/)\.golangci\.(ya?ml|toml|json)$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const get = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o);
const strings = (v: unknown): string[] => {
  const values = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  return values.flatMap((x) => (typeof x === 'string' ? x.split(',').map((s) => s.trim()).filter(Boolean) : []));
};

/** Viper/mapstructure accepts the common scalar spellings instead of requiring a YAML boolean. */
function boolValue(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v !== 0 : undefined;
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  if (/^(?:1|t|true)$/i.test(t)) return true;
  if (/^(?:0|f|false)$/i.test(t)) return false;
  return undefined;
}

function numberValue(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(v)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** Lowercase keys as viper does, rejecting ambiguous maps rather than guessing which value wins. */
function lowerKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lowerKeys);
  if (!isObj(value)) return value;
  const out: Obj = Object.create(null) as Obj;
  const seen = new Set<string>();
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (seen.has(lower)) throw new Error(`case-folded config keys collide: ${lower}`);
    seen.add(lower);
    out[lower] = lowerKeys(entry);
  }
  return out;
}

/** The parsed config, null for no file, 'broken' for one that doesn't parse. */
function parse(path: string, text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  try {
    const t = stripBom(text);
    if (/\.toml$/.test(path)) return lowerKeys(parseToml(t)) as Obj;
    if (/\.json$/.test(path)) {
      const errors: unknown[] = [];
      const v = parseJsonc(t, errors as never);
      return errors.length || !isObj(v) ? 'broken' : (lowerKeys(v) as Obj);
    }
    const v = parseYaml(t) as unknown;
    return v === null || v === undefined ? {} : isObj(v) ? (lowerKeys(v) as Obj) : 'broken';
  } catch {
    return 'broken';
  }
}

const DEFAULT_RANK: Record<string, number> = { none: 0, fast: 1, standard: 2, all: 3 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(DEFAULT_RANK, null);

interface Linters {
  /** The default set: none, fast, standard or all. */
  base: string;
  enable: Set<string>;
  disable: Set<string>;
  preset: Set<string>;
  v2: boolean;
}

// The linters golangci-lint enables in its standard/fast presets. Keeping the security-relevant
// core here means a newly added disable entry is checked even when the base file never listed it.
const DEFAULT_LINTERS = new Set(['errcheck', 'govet', 'staticcheck', 'unused', 'ineffassign']);
const PRESETS: Record<string, string[]> = {
  bugs: ['errcheck', 'govet', 'staticcheck', 'ineffassign', 'typecheck'],
  unused: ['deadcode', 'structcheck', 'unused', 'varcheck', 'ineffassign'],
  format: ['gofmt', 'goimports', 'gofumpt'],
  style: ['revive', 'stylecheck', 'golint'],
  performance: ['prealloc'],
  comment: ['godot'],
  complexity: ['cyclop', 'gocyclo', 'maintidx'],
  metalinter: [...DEFAULT_LINTERS],
};
Object.setPrototypeOf(PRESETS, null);

/** Old names of linters that were renamed, so a rename isn't a linter turned off. */
const RENAMED: Record<string, string> = { gomnd: 'mnd', goerr113: 'err113', vet: 'govet', vetshadow: 'govet', gas: 'gosec', megacheck: 'staticcheck', tenv: 'usetesting' };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(RENAMED, null);
/** Linters golangci-lint dropped; removing them from a config turns nothing off. */
const DEPRECATED = new Set(['deadcode', 'varcheck', 'structcheck', 'scopelint', 'golint', 'interfacer', 'maligned', 'ifshort', 'nosnakecase', 'exhaustivestruct', 'typecheck', 'exportloopref', 'execinquery', 'gomodguard_v1']);
/** v2 merged these into staticcheck. */
const MERGED_INTO_STATICCHECK = new Set(['gosimple', 'stylecheck']);

const canonical = (name: string) => RENAMED[name] ?? name;

function linters(c: Obj): Linters {
  const l = get(c, 'linters');
  const v2 = String(get(c, 'version')) === '2';
  let base = 'standard';
  if (v2 && typeof get(l, 'default') === 'string') base = String(get(l, 'default')).toLowerCase();
  else if (!v2 && boolValue(get(l, 'enable-all')) === true) base = 'all';
  else if (!v2 && boolValue(get(l, 'disable-all')) === true) base = 'none';
  else if (!v2 && boolValue(get(l, 'fast')) === true) base = 'fast';
  // v2 moved gofmt, goimports and the other formatters to their own section.
  const enable = [...strings(get(l, 'enable')), ...strings(get(c, 'formatters.enable'))].map(canonical);
  const preset = new Set(strings(get(l, 'presets')).flatMap((p) => PRESETS[p] ?? []).map(canonical));
  return { base, enable: new Set(enable), disable: new Set(strings(get(l, 'disable')).map(canonical)), preset, v2 };
}

function on(l: Linters, name: string): boolean {
  if (l.disable.has(name)) return false;
  if (l.enable.has(name) || l.preset.has(name) || l.base === 'all') return true;
  if ((l.base === 'standard' || l.base === 'fast') && DEFAULT_LINTERS.has(name)) return true;
  return l.v2 && MERGED_INTO_STATICCHECK.has(name) && on(l, 'staticcheck');
}

/** Every exclusion, as text, so a new one shows up as text not seen before. */
function exclusions(c: Obj): string[] {
  const paths = ['issues.exclude', 'issues.exclude-rules', 'issues.exclude-dirs', 'issues.exclude-files', 'run.skip-dirs', 'run.skip-files', 'linters.exclusions.rules', 'linters.exclusions.paths', 'linters.exclusions.paths-except', 'linters.exclusions.presets', 'issues.exclude-generated'];
  const out: string[] = [];
  for (const p of paths) {
    const v = get(c, p);
    if (Array.isArray(v)) for (const x of v) out.push(`${p}: ${JSON.stringify(x)}`);
    else if (typeof v === 'string' && v) for (const x of strings(v)) out.push(`${p}: ${x}`);
  }
  return out;
}

const SETTINGS_PATHS = ['linters-settings', 'linters.settings'];
const WEAK_SETTING = /(?:disable|disabled|exclude|excluded|ignore|skip|checks|threshold|min|max|complexity|length|size)/i;

/** Changes inside a linter's settings that make fewer diagnostics run or raise a threshold. */
function settingWeakening(before: Obj, after: Obj): string[] {
  const out: string[] = [];
  const bRoots = SETTINGS_PATHS.map((p) => get(before, p)).filter(isObj);
  const aRoots = SETTINGS_PATHS.map((p) => get(after, p)).filter(isObj);
  const b = Object.assign(Object.create(null), ...bRoots) as Obj;
  const a = Object.assign(Object.create(null), ...aRoots) as Obj;
  const walk = (path: string, bv: unknown, av: unknown): void => {
    if (isObj(bv) && isObj(av)) {
      for (const key of new Set([...Object.keys(bv), ...Object.keys(av)])) walk(path ? `${path}.${key}` : key, bv[key], av[key]);
      return;
    }
    const key = path.split('.').at(-1) ?? path;
    if (Array.isArray(bv) || Array.isArray(av)) {
      const bs = Array.isArray(bv) ? bv.map((x) => JSON.stringify(x)) : [];
      const aa = Array.isArray(av) ? av : [];
      const added = aa.filter((x) => !bs.includes(JSON.stringify(x)));
      const removed = Array.isArray(bv) ? bv.filter((x) => !aa.some((y) => JSON.stringify(y) === JSON.stringify(x))) : [];
      if (added.length && WEAK_SETTING.test(key)) out.push(`${path}: +${added.map((x) => JSON.stringify(x)).join(',')}`);
      if (removed.length && /^(?:enable|enabled|checks)$/i.test(key)) out.push(`${path}: -${removed.map((x) => JSON.stringify(x)).join(',')}`);
      return;
    }
    if (boolValue(av) === true && boolValue(bv) !== true && /(?:disable|disabled|exclude|excluded|ignore|skip|all)$/i.test(key)) out.push(`${path}: enabled`);
    if (typeof bv === 'number' && typeof av === 'number' && Number.isFinite(bv) && Number.isFinite(av)) {
      if ((/^(?:min|threshold|complexity|length|size)/i.test(key) && av > bv) || (/^max/i.test(key) && av < bv)) out.push(`${path}: ${bv} -> ${av}`);
    }
  };
  walk('', b, a);
  return out;
}

interface LineIndex {
  text: string;
  starts: number[];
}

function lineIndex(text: string | null): LineIndex {
  const value = text ?? '';
  const starts = [0];
  for (let i = value.indexOf('\n'); i >= 0; i = value.indexOf('\n', i + 1)) starts.push(i + 1);
  return { text: value, starts };
}

function lineOf(index: LineIndex, needle: string): number {
  const i = index.text.indexOf(needle);
  if (i < 0) return 1;
  let lo = 0;
  let hi = index.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index.starts[mid]! <= i) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

const MAX_CONFIG_DRAFTS = 256;

function compare(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const lines = lineIndex(f.after);
  const push = (message: string, needle: string, key: string, evidence?: Draft['evidence']) =>
    out.length < MAX_CONFIG_DRAFTS && out.push({ rule: 'config/lint-weakened', file: f.path, line: lineOf(lines, needle), message, evidence, hint: 'Undo the change and fix what the linters report.', key });
  const b = linters(before);
  const a = linters(after);
  if ((DEFAULT_RANK[a.base] ?? 2) < (DEFAULT_RANK[b.base] ?? 2)) push(`golangci-lint now starts from the "${a.base}" linter set instead of "${b.base}".`, a.base === 'none' ? 'disable-all' : 'default', 'base');
  const explicitlyRemoved = b.v2 === a.v2 ? [...new Set([...b.enable, ...b.preset])].filter((n) => !a.enable.has(n) && !a.preset.has(n) && !a.disable.has(n)) : [];
  const lost = [...new Set([...b.enable, ...a.disable, ...explicitlyRemoved])].filter((n) => !DEPRECATED.has(n) && on(b, n) && (!on(a, n) || explicitlyRemoved.includes(n)));
  if (lost.length) push(`Turned off golangci-lint linter${lost.length === 1 ? '' : 's'} ${lost.join(', ')}.`, lost[0]!, `linters:${lost.join(',')}`);
  const had = new Set(exclusions(before));
  const added = exclusions(after).filter((x) => !had.has(x));
  if (added.length) push(`Added ${added.length} golangci-lint exclusion${added.length === 1 ? '' : 's'}, so those findings no longer fail the lint.`, 'exclu', `exclude:${added.join('|')}`, { after: clip(added.join('\n'), 300) });
  if (boolValue(get(before, 'run.tests')) !== false && boolValue(get(after, 'run.tests')) === false) push('golangci-lint no longer lints test files (run.tests: false).', 'tests', 'run.tests');
  const setValue = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
  const onlyNew = (c: Obj) => boolValue(get(c, 'issues.new')) === true || ['issues.new-from-rev', 'issues.new-from-patch', 'issues.new-from-merge-base'].some((p) => setValue(get(c, p)));
  if (!onlyNew(before) && onlyNew(after)) push('golangci-lint now reports only issues in new code, so existing ones stop failing the lint.', 'new', 'issues.new');
  const settings = settingWeakening(before, after);
  if (settings.length) push('Changed a golangci-lint linter setting so checks are disabled, excluded or made less strict.', 'linters', `settings:${settings.join('|')}`, { after: clip(settings.join('\n'), 300) });
  const beforeExit = numberValue(get(before, 'run.issues-exit-code')) ?? 1;
  const afterExit = numberValue(get(after, 'run.issues-exit-code')) ?? 1;
  if (Number.isFinite(beforeExit) && Number.isFinite(afterExit) && afterExit < beforeExit) push(`golangci-lint now exits with code ${afterExit} instead of ${beforeExit} when issues are found.`, 'issues-exit-code', 'issues-exit-code');
}

function check(f: FileChange, out: Draft[]) {
  const before = f.status === 'added' ? null : parse(f.oldPath ?? f.path, f.before);
  const after = f.status === 'deleted' ? null : parse(f.path, f.after);
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (before === 'broken') return;
  if (!before) {
    if (after) compare(f, {}, after, out);
    return;
  }
  if (f.status === 'deleted') {
    const l = linters(before);
    if (l.enable.size || l.base === 'all') out.push({ rule: 'config/lint-weakened', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}; golangci-lint falls back to its default linters.`, hint: 'Restore the config.', key: 'deleted' });
    return;
  }
  if (after) compare(f, before, after, out);
}

export const goConfig: ConfigReader = {
  name: 'golangci-lint',
  isConfig: (p) => NAME.test(p),
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const change of ctx.files) {
      // Renamed to a name golangci-lint doesn't read: gone from where it was.
      const views = change.oldPath && NAME.test(change.oldPath) && !NAME.test(change.path) ? renameViews(change) : [change];
      for (const f of views) if (NAME.test(f.path)) check(f, out);
    }
    return out;
  },
};

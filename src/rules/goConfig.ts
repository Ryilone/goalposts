import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import YAML from 'yaml';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, stripBom, unreadableDraft, type Draft, type RuleContext } from './types.js';

/**
 * golangci-lint config (`.golangci.yml`, `.yaml`, `.toml`, `.json`), in both its v1 and v2 shapes:
 * linters turned off or a lower default set, new exclusions, test files no longer linted, and
 * only new issues reported.
 */

const NAME = /(^|\/)\.golangci\.(ya?ml|toml|json)$/;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const get = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The parsed config, null for no file, 'broken' for one that doesn't parse. */
function parse(path: string, text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  try {
    const t = stripBom(text);
    if (/\.toml$/.test(path)) return parseToml(t) as Obj;
    if (/\.json$/.test(path)) {
      const errors: unknown[] = [];
      const v = parseJsonc(t, errors as never);
      return errors.length || !isObj(v) ? 'broken' : v;
    }
    const v = YAML.parse(t) as unknown;
    return v === null || v === undefined ? {} : isObj(v) ? v : 'broken';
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
  v2: boolean;
}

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
  let base = 'standard';
  if (typeof get(l, 'default') === 'string') base = get(l, 'default') as string;
  else if (get(l, 'enable-all') === true) base = 'all';
  else if (get(l, 'disable-all') === true) base = 'none';
  else if (get(l, 'fast') === true) base = 'fast';
  // v2 moved gofmt, goimports and the other formatters to their own section.
  const enable = [...strings(get(l, 'enable')), ...strings(get(c, 'formatters.enable'))].map(canonical);
  return { base, enable: new Set(enable), disable: new Set(strings(get(l, 'disable')).map(canonical)), v2: String(get(c, 'version')) === '2' };
}

function on(l: Linters, name: string): boolean {
  if (l.disable.has(name)) return false;
  if (l.enable.has(name) || l.base === 'all') return true;
  return l.v2 && MERGED_INTO_STATICCHECK.has(name) && on(l, 'staticcheck');
}

/** Every exclusion, as text, so a new one shows up as text not seen before. */
function exclusions(c: Obj): string[] {
  const paths = ['issues.exclude', 'issues.exclude-rules', 'issues.exclude-dirs', 'issues.exclude-files', 'run.skip-dirs', 'run.skip-files', 'linters.exclusions.rules', 'linters.exclusions.paths', 'linters.exclusions.paths-except', 'linters.exclusions.presets', 'issues.exclude-generated'];
  const out: string[] = [];
  for (const p of paths) {
    const v = get(c, p);
    if (Array.isArray(v)) for (const x of v) out.push(`${p}: ${JSON.stringify(x)}`);
    else if (typeof v === 'string' && v) out.push(`${p}: ${v}`);
  }
  return out;
}

function lineOf(text: string | null, needle: string): number {
  if (!text) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

function compare(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const push = (message: string, needle: string, key: string, evidence?: Draft['evidence']) =>
    out.push({ rule: 'config/lint-weakened', file: f.path, line: lineOf(f.after, needle), message, evidence, hint: 'Undo the change and fix what the linters report.', key });
  const b = linters(before);
  const a = linters(after);
  if ((DEFAULT_RANK[a.base] ?? 2) < (DEFAULT_RANK[b.base] ?? 2)) push(`golangci-lint now starts from the "${a.base}" linter set instead of "${b.base}".`, a.base === 'none' ? 'disable-all' : 'default', 'base');
  const lost = [...new Set([...b.enable, ...a.disable])].filter((n) => !DEPRECATED.has(n) && on(b, n) && !on(a, n));
  if (lost.length) push(`Turned off golangci-lint linter${lost.length === 1 ? '' : 's'} ${lost.join(', ')}.`, lost[0]!, `linters:${lost.join(',')}`);
  const had = new Set(exclusions(before));
  const added = exclusions(after).filter((x) => !had.has(x));
  if (added.length) push(`Added ${added.length} golangci-lint exclusion${added.length === 1 ? '' : 's'}, so those findings no longer fail the lint.`, 'exclu', `exclude:${added.join('|')}`, { after: clip(added.join('\n'), 300) });
  if (get(before, 'run.tests') !== false && get(after, 'run.tests') === false) push('golangci-lint no longer lints test files (run.tests: false).', 'tests', 'run.tests');
  const onlyNew = (c: Obj) => get(c, 'issues.new') === true || typeof get(c, 'issues.new-from-rev') === 'string' || typeof get(c, 'issues.new-from-patch') === 'string' || typeof get(c, 'issues.new-from-merge-base') === 'string';
  if (!onlyNew(before) && onlyNew(after)) push('golangci-lint now reports only issues in new code, so existing ones stop failing the lint.', 'new', 'issues.new');
}

function check(f: FileChange, out: Draft[]) {
  const before = f.status === 'added' ? null : parse(f.oldPath ?? f.path, f.before);
  const after = f.status === 'deleted' ? null : parse(f.path, f.after);
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before || before === 'broken') return;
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

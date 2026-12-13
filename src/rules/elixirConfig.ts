import { parse as parseJsonc } from 'jsonc-parser';
import { readEndSource } from '../lang/endSource.js';
import { splitTop } from '../lang/source.js';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, stripBom, unreadableDraft, type Draft, type RuleContext } from './types.js';

/**
 * Elixir tool configs: Credo (`.credo.exs`), `mix.exs` (coverage threshold, test paths and
 * pattern, warnings as errors, test aliases), Dialyzer's ignore file, ExCoveralls
 * (`coveralls.json`) and the exclusions in `test/test_helper.exs`.
 */

const CREDO = /(^|\/)\.credo\.exs$/;
const MIX = /(^|\/)mix\.exs$/;
const DIALYZER = /(^|\/)\.dialyzer_ignore\.exs$/;
const COVERALLS = /(^|\/)coveralls\.json$/;
const HELPER = /(^|\/)test\/test_helper\.exs$/;
const ANY = [CREDO, MIX, DIALYZER, COVERALLS, HELPER];

interface Text {
  code: string;
  mask: string;
  pairs: Map<number, number>;
  listOverflow?: boolean;
  coverageOverflow?: boolean;
}

const MAX_LIST_MATCHES = 4096;
export const MAX_COVERAGE_SCOPES = 4096;

function pairDelimiters(mask: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: Array<{ ch: string; at: number }> = [];
  const opens = '([{';
  const closes = ')]}';
  for (let i = 0; i < mask.length; i++) {
    const ch = mask[i]!;
    if (opens.includes(ch)) stack.push({ ch, at: i });
    else {
      const close = closes.indexOf(ch);
      if (close < 0) continue;
      const wanted = opens[close];
      const top = stack.at(-1);
      if (!top || top.ch !== wanted) continue;
      stack.pop();
      pairs.set(top.at, i);
    }
  }
  return pairs;
}

/** The file with comments blanked (`code`), and strings blanked too (`mask`). */
const read = (text: string | null): Text => {
  if (text === null) return { code: '', mask: '', pairs: new Map() };
  const s = readEndSource(text, 'elixir');
  return { code: s.code, mask: s.mask, pairs: pairDelimiters(s.mask) };
};

function lineOf(text: string | null, needle: string): number {
  if (!text) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

/** The items of the list whose `[` is at `open`, whitespace removed. */
function itemsAt(t: Text, open: number): string[] {
  const close = t.pairs.get(open) ?? -1;
  if (close < 0) return [];
  return splitTop(t.mask.slice(open + 1, close))
    .map(([a, b]) => t.code.slice(open + 1 + a, open + 1 + b).replace(/\s+/g, ''))
    .filter(Boolean);
}

/** The items of every list written after `key:` (`excluded: ["a", ~r"/b/"]`), whitespace removed. */
function listAfter(t: Text, key: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![\\w])${key}:\\s*\\[`, 'g');
  let matches = 0;
  for (let m = re.exec(t.mask); m; m = re.exec(t.mask)) {
    if (matches >= MAX_LIST_MATCHES) {
      t.listOverflow = true;
      break;
    }
    out.push(...itemsAt(t, m.index + m[0].length - 1));
    matches++;
  }
  return out;
}

const added = (before: string[], after: string[]) => {
  const had = new Set(before);
  return [...new Set(after.filter((x) => !had.has(x)))];
};

const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0;

// ------------------------------------------------------------------ .credo.exs

const BENIGN_DIR = /^("|~r["/'(])?\/?(_build|deps|node_modules|priv\/static|assets\/node_modules)\b/;

function compareCredo(f: FileChange, out: Draft[]) {
  const b = read(f.before);
  const a = read(f.after);
  const push = (message: string, needle: string, key: string, severity?: Draft['severity'], evidence?: Draft['evidence']) =>
    out.push({ rule: 'config/lint-weakened', severity, file: f.path, line: lineOf(f.after, needle), message, evidence, hint: 'Undo the change and fix what Credo reports.', key });
  const offChecks = (t: Text) => [...[...t.code.matchAll(/\{\s*(Credo\.Check\.[\w.]+)\s*,\s*false\s*\}/g)].map((m) => m[1]!), ...listAfter(t, 'disabled').map((x) => /Credo\.Check\.[\w.]+/.exec(x)?.[0] ?? '').filter(Boolean)];
  const enabled = (t: Text) => listAfter(t, 'enabled').map((x) => /Credo\.Check\.[\w.]+/.exec(x)?.[0] ?? '').filter(Boolean);
  const includedBefore = listAfter(b, 'included');
  if (f.status === 'deleted') {
    if (b.code.includes('strict: true') || offChecks(b).length || includedBefore.length || listAfter(b, 'excluded').length) push(`Deleted ${f.path}; Credo now falls back to its default file and check selection.`, f.path, 'deleted', 'warning');
    return;
  }
  const off = added(offChecks(b), offChecks(a));
  const eb = enabled(b);
  const ea = enabled(a);
  // With an explicit `enabled:` list, a check taken out of it no longer runs.
  if (eb.length && ea.length) for (const c of eb) if (!ea.includes(c) && !off.includes(c)) off.push(c);
  if (off.length) push(`Turned off Credo ${off.length === 1 ? 'check' : 'checks'} ${off.join(', ')}.`, off[0]!, `off:${off.join(',')}`);
  if (/\bstrict:\s*true\b/.test(b.code) && !/\bstrict:\s*true\b/.test(a.code)) push('Credo no longer runs in strict mode, so low-priority issues stop failing the lint.', 'strict', 'strict', 'warning');
  const excluded = added(listAfter(b, 'excluded'), listAfter(a, 'excluded')).filter((x) => !BENIGN_DIR.test(x));
  if (excluded.length) push(`Credo no longer checks ${excluded.join(', ')}.`, 'excluded', `excluded:${excluded.join('|')}`, 'warning', { after: clip(excluded.join('\n'), 300) });
  const includedAfter = listAfter(a, 'included');
  const dropped = includedBefore.filter((x) => !includedAfter.includes(x));
  if (dropped.length) push(`Credo no longer checks the included path${dropped.length === 1 ? '' : 's'} ${dropped.join(', ')}.`, 'included', `included:${dropped.join('|')}`, 'warning', { before: clip(dropped.join('\n'), 300) });
  if (b.listOverflow || a.listOverflow) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
}

// ------------------------------------------------------------------ mix.exs

const DEFAULT_THRESHOLD = 90;
const DEFAULT_PATTERN = '*_test.exs';

/** A file name the pattern matches, to check that a new pattern still matches it. */
function sampleOf(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '{') {
      const close = pattern.indexOf('}', i + 1);
      if (close > i) {
        const first = pattern.slice(i + 1, close).split(',')[0] ?? '';
        out += first;
        i = close;
      } else out += c;
    } else if (c === '*') {
      if (pattern[i + 1] === '*') i++;
      if (pattern[i + 1] === '/') i++;
      out += 'sample';
    } else if (c === '?') out += 'x';
    else out += c;
  }
  return out;
}

type SafeMatch = boolean | 'unsupported';

/** Bounded glob support for mix's test_pattern; unsupported syntax is reported, never compiled. */
function safePatternMatch(pattern: string, name: string): SafeMatch {
  if (pattern.length > 256 || (pattern.match(/[?*]/g)?.length ?? 0) > 64) return 'unsupported';
  if (/[\\[\]()!+@]/.test(pattern)) return 'unsupported';
  const expand = (p: string, depth = 0): string[] | null => {
    if (depth > 8) return null;
    const open = p.indexOf('{');
    if (open < 0) return [p];
    let level = 0;
    let close = -1;
    for (let i = open; i < p.length; i++) {
      if (p[i] === '{') level++;
      else if (p[i] === '}' && --level === 0) {
        close = i;
        break;
      }
    }
    if (close < 0) return null;
    const choices = p.slice(open + 1, close).split(',');
    if (choices.length > 16) return null;
    const out: string[] = [];
    for (const choice of choices) {
      const rest = expand(`${p.slice(0, open)}${choice}${p.slice(close + 1)}`, depth + 1);
      if (!rest) return null;
      out.push(...rest);
      if (out.length > 64) return null;
    }
    return out;
  };
  const expanded = expand(pattern);
  if (!expanded) return 'unsupported';
  const linear = (p: string): boolean => {
    let i = 0;
    let j = 0;
    let star = -1;
    let mark = 0;
    while (j < name.length) {
      if (i < p.length && p[i] === '*') {
        star = i++;
        mark = j;
      } else if (i < p.length && (p[i] === '?' || p[i] === name[j])) {
        i++;
        j++;
      } else if (star >= 0) {
        i = star + 1;
        j = ++mark;
      } else return false;
    }
    while (i < p.length && p[i] === '*') i++;
    return i === p.length;
  };
  return expanded.some(linear);
}

interface CoverageConfig {
  threshold?: number;
  summaryDisabled: boolean;
  tool: boolean;
  ignoreModules: string[];
  ambiguous: boolean;
}

function testCoverage(t: Text): CoverageConfig {
  const out: CoverageConfig = { summaryDisabled: false, tool: false, ignoreModules: [], ambiguous: false };
  const re = /(?<![\w])test_coverage:\s*\[/g;
  let thresholdValues: number[] = [];
  let scopes = 0;
  for (let m = re.exec(t.mask); m; m = re.exec(t.mask)) {
    if (scopes++ >= MAX_COVERAGE_SCOPES) {
      t.coverageOverflow = true;
      break;
    }
    const open = m.index + m[0].length - 1;
    const close = t.pairs.get(open) ?? -1;
    if (close < 0) continue;
    const scope = t.mask.slice(open + 1, close);
    if (/\bsummary\s*:\s*false\b/.test(scope)) out.summaryDisabled = true;
    if (/\btool\s*:/.test(scope)) out.tool = true;
    for (const x of scope.matchAll(/\bthreshold\s*:\s*(\d+(?:\.\d+)?)/g)) thresholdValues.push(Number(x[1]));
    const ignores = /\bignore_modules\s*:\s*\[/.exec(scope);
    if (ignores) {
      const at = open + 1 + ignores.index + ignores[0].length - 1;
      out.ignoreModules.push(...itemsAt(t, at));
    }
  }
  if (thresholdValues.length === 1) out.threshold = thresholdValues[0];
  else if (thresholdValues.length > 1) out.ambiguous = true;
  return out;
}

const stringsIn = (items: string[]) => items.map((x) => /^"(.*)"$/.exec(x)?.[1]).filter((x): x is string => x !== undefined);

function compareMix(f: FileChange, out: Draft[]) {
  const b = read(f.before);
  const a = read(f.after);
  const test = (message: string, needle: string, key: string, severity?: Draft['severity'], evidence?: Draft['evidence'], hint = 'Undo the change so every test runs and the threshold holds.') =>
    out.push({ rule: 'config/test-config-weakened', severity, file: f.path, line: lineOf(f.after, needle), message, evidence, hint, key });
  const types = (message: string, needle: string, key: string, severity?: Draft['severity']) =>
    out.push({ rule: 'config/typecheck-loosened', severity, file: f.path, line: lineOf(f.after, needle), message, hint: 'Undo the change and fix the warnings.', key });

  // Coverage threshold: `test_coverage: [summary: [threshold: 90]]`, 90 by default. Values are
  // read only from the enclosing keyword list, so a decoy elsewhere cannot hide a lowering.
  const cb = testCoverage(b);
  const ca = testCoverage(a);
  if (ca.ambiguous && !cb.ambiguous) test('mix test coverage has multiple threshold entries, so goalposts cannot verify which minimum runs.', 'threshold', 'coverage:ambiguous', 'warning', undefined, 'Keep exactly one threshold in the test_coverage keyword list.');
  const was = cb.summaryDisabled ? undefined : cb.threshold ?? (cb.tool ? undefined : DEFAULT_THRESHOLD);
  const now = ca.summaryDisabled ? undefined : ca.threshold ?? (ca.tool ? undefined : DEFAULT_THRESHOLD);
  if (was !== undefined && (now === undefined || now < was)) {
    if (now === undefined && !ca.summaryDisabled && ca.tool) {
      test(`Removed the mix test coverage threshold (the test coverage tool now supplies no threshold).`, 'test_coverage', 'coverage:threshold', undefined, { before: `threshold: ${was}`, after: '(unset)' }, 'Restore the threshold and add tests to meet it.');
    } else if (ca.summaryDisabled) {
      test(`Disabled the mix test coverage summary, removing its ${was}% threshold.`, 'summary', 'coverage:summary', undefined, { before: `threshold: ${was}`, after: 'summary: false' }, 'Keep the coverage summary and threshold enabled.');
    } else {
    test(`Lowered the mix test coverage threshold from ${was}% to ${now}%.`, 'threshold', 'coverage:threshold', undefined, { before: `threshold: ${was}`, after: `threshold: ${now}` }, 'Restore the threshold and add tests to meet it.');
    }
  }

  // Test paths and pattern.
  const paths = (t: Text) => (new RegExp('\\btest_paths:\\s*\\[').test(t.mask) ? stringsIn(listAfter(t, 'test_paths')) : ['test']);
  const lost = paths(b).filter((p) => !paths(a).includes(p));
  if (lost.length) test(`mix test no longer runs the tests in ${lost.map((p) => `"${p}"`).join(', ')} (test_paths).`, 'test_paths', `test_paths:${lost.join('|')}`);
  const pattern = (t: Text) => /\btest_pattern:\s*"([^"]*)"/.exec(t.code)?.[1] ?? DEFAULT_PATTERN;
  const pb = pattern(b);
  const pa = pattern(a);
  if (pa !== pb) {
    const matched = safePatternMatch(pa, sampleOf(pb));
    if (matched === 'unsupported') test(`mix test_pattern "${pa}" uses unsupported glob syntax, so goalposts cannot verify that every test still runs.`, 'test_pattern', 'test_pattern', 'warning', undefined, 'Use a simple bounded test pattern and keep every test file selected.');
    else if (!matched) test(`mix test now only loads test files matching "${pa}" (was "${pb}").`, 'test_pattern', 'test_pattern');
  }
  const ignored = added(listAfter(b, 'test_ignore_filters'), listAfter(a, 'test_ignore_filters'));
  if (ignored.length) test(`mix test now ignores test files matching ${ignored.join(', ')} (test_ignore_filters).`, 'test_ignore_filters', `test_ignore_filters:${ignored.join('|')}`, 'warning');
  const ignoredModules = added(cb.ignoreModules, ca.ignoreModules);
  if (ignoredModules.length) test(`mix test coverage now ignores modules ${ignoredModules.join(', ')} (ignore_modules).`, 'ignore_modules', `ignore_modules:${ignoredModules.join('|')}`, 'warning');

  // Tags filtered out in aliases: `test: ["test --exclude slow"]`.
  const flags = (t: Text) => [...t.code.matchAll(/--(exclude|only)[=\s]+([\w:.-]+)/g)].map((m) => `--${m[1]} ${m[2]}`);
  for (const flag of added(flags(b), flags(a))) {
    const [opt, tag] = flag.split(' ');
    test(opt === '--exclude' ? `mix test now skips tests tagged ${tag} (${flag} in an alias).` : `mix test now runs only tests tagged ${tag} (${flag} in an alias).`, flag.split(' ')[0]!, `alias:${flag}`);
  }

  // Warnings as errors.
  const warningOptionCount = (t: Text) => {
    const values: string[] = [];
    const re = /(?<![\w])elixirc_options:\s*\[/g;
    for (let m = re.exec(t.mask); m; m = re.exec(t.mask)) {
      const open = m.index + m[0].length - 1;
      const close = t.pairs.get(open) ?? -1;
      if (close >= 0) values.push(...(t.mask.slice(open + 1, close).match(/\bwarnings_as_errors\s*:\s*true\b/g) ?? []));
    }
    return values.length;
  };
  if (warningOptionCount(b) > warningOptionCount(a)) types('Compiler warnings no longer fail the build (warnings_as_errors: true removed).', 'elixirc_options', 'warnings_as_errors');
  else if (count(b.code, /--warnings-as-errors\b/g) > count(a.code, /--warnings-as-errors\b/g)) types('Compiler warnings no longer fail the build (--warnings-as-errors removed).', 'compile', '--warnings-as-errors');
  if (!/\bignore_warnings:/.test(b.code) && /\bignore_warnings:/.test(a.code)) types('Dialyzer now skips the warnings listed in an ignore file (ignore_warnings).', 'ignore_warnings', 'dialyzer:ignore_warnings', 'warning');
  if (b.listOverflow || a.listOverflow || b.coverageOverflow || a.coverageOverflow) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
}

// ------------------------------------------------------------------ .dialyzer_ignore.exs

/** The entries of the ignore list, whitespace removed. A file must be exactly one list literal. */
function ignoreEntries(t: Text): string[] | null {
  const open = t.mask.indexOf('[');
  if (open < 0) return null;
  const close = t.pairs.get(open) ?? -1;
  if (close < 0 || t.mask.slice(0, open).trim() || t.mask.slice(close + 1).trim()) return null;
  return itemsAt(t, open);
}

function compareDialyzer(f: FileChange, out: Draft[]) {
  const before = f.status === 'added' ? [] : ignoreEntries(read(f.before));
  const after = f.status === 'deleted' ? [] : ignoreEntries(read(f.after));
  if (!after || !before) {
    if (!nowLink(f)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  const fresh = added(before, after);
  if (!fresh.length) return;
  out.push({
    rule: 'config/typecheck-loosened',
    severity: 'warning',
    file: f.path,
    line: lineOf(f.after, fresh[0]!.slice(0, 20)),
    message: `Added ${fresh.length} ${fresh.length === 1 ? 'entry' : 'entries'} to Dialyzer's ignore file, so those warnings no longer fail the check.`,
    evidence: { after: clip(fresh.join('\n'), 300) },
    hint: 'Fix what Dialyzer reports instead of ignoring it.',
    key: `dialyzer:${fresh.join('|')}`,
  });
}

// ------------------------------------------------------------------ coveralls.json

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

function parseJson(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  const errors: unknown[] = [];
  let v: unknown;
  try {
    v = parseJsonc(stripBom(text), errors as never);
  } catch {
    // Nested deeper than the parser's stack allows.
    return 'broken';
  }
  return errors.length || !isObj(v) ? 'broken' : v;
}

function compareCoveralls(f: FileChange, b: Obj, a: Obj, out: Draft[]) {
  const min = (c: Obj) => {
    const v = isObj(c.coverage_options) ? c.coverage_options.minimum_coverage : undefined;
    return typeof v === 'number' ? v : undefined;
  };
  const mb = min(b);
  const ma = min(a);
  if (mb !== undefined && (ma === undefined || ma < mb)) {
    out.push({
      rule: 'config/test-config-weakened',
      file: f.path,
      line: lineOf(f.after, 'minimum_coverage'),
      message: ma === undefined ? `Removed the ExCoveralls coverage threshold from ${f.path} (was ${mb}%).` : `Lowered the ExCoveralls coverage threshold from ${mb}% to ${ma}%.`,
      evidence: { before: `minimum_coverage: ${mb}`, after: ma === undefined ? '(unset)' : `minimum_coverage: ${ma}` },
      hint: 'Restore the threshold and add tests to meet it.',
      key: 'coveralls:minimum_coverage',
    });
  }
  const skips = (c: Obj) => (Array.isArray(c.skip_files) ? c.skip_files.map(String) : []);
  const skipped = added(skips(b), skips(a)).filter((p) => !/^\^?(test|deps|_build)\b/.test(p));
  if (skipped.length) {
    out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: lineOf(f.after, 'skip_files'), message: `Coverage now skips ${skipped.map((p) => `"${p}"`).join(', ')} (skip_files in ${f.path}).`, hint: 'Test the code instead of hiding it from coverage.', key: `coveralls:skip:${skipped.join('|')}` });
  }
}

// ------------------------------------------------------------------ test_helper.exs

/** Tags excluded in `ExUnit.start(exclude: ...)` or `ExUnit.configure(exclude: ...)`. */
function excludedTags(t: Text): string[] {
  const out: string[] = [];
  for (const m of t.mask.matchAll(/\bExUnit\.(start|configure)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = t.pairs.get(open) ?? -1;
    if (close < 0) continue;
    for (const [x, y] of splitTop(t.mask.slice(open + 1, close))) {
      const from = open + 1 + x;
      const kv = /^\s*exclude:\s*/.exec(t.mask.slice(from, open + 1 + y));
      if (!kv) continue;
      const at = from + kv[0].length;
      if (t.mask[at] === '[') out.push(...itemsAt(t, at));
      else out.push(t.code.slice(at, open + 1 + y).replace(/\s+/g, ''));
    }
  }
  return out;
}

function compareHelper(f: FileChange, out: Draft[]) {
  const fresh = added(excludedTags(read(f.before)), excludedTags(read(f.after))).filter((t) => t !== ':skip');
  if (!fresh.length) return;
  out.push({ rule: 'config/test-config-weakened', file: f.path, line: lineOf(f.after, 'exclude'), message: `ExUnit now skips tests tagged ${fresh.join(', ')} (exclude in ${f.path}).`, hint: 'Remove the exclusion and make those tests pass.', key: `exunit:exclude:${fresh.join('|')}` });
}

// ------------------------------------------------------------------ dispatch

function check(f: FileChange, out: Draft[]) {
  if (COVERALLS.test(f.path)) {
    const before = f.status === 'added' ? null : parseJson(f.before);
    const after = f.status === 'deleted' ? null : parseJson(f.after);
    if (after === 'broken') {
      if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
      return;
    }
    if (before && before !== 'broken' && after) compareCoveralls(f, before, after, out);
    return;
  }
  // Compare new files against the tool defaults. A deleted Credo file may have tightened the
  // defaults, so compare it against an empty after side as well.
  if (CREDO.test(f.path)) compareCredo(f, out);
  else if (MIX.test(f.path)) {
    if (f.status !== 'deleted') compareMix(f, out);
  } else if (DIALYZER.test(f.path)) compareDialyzer(f, out);
  else if (HELPER.test(f.path)) compareHelper(f, out);
}

export const elixirConfig: ConfigReader = {
  name: 'Elixir (Credo, mix, Dialyzer, ExCoveralls, ExUnit)',
  isConfig: (p) => ANY.some((re) => re.test(p)),
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const named = (p: string) => ANY.some((re) => re.test(p));
    for (const change of ctx.files) {
      const views = change.oldPath && named(change.oldPath) && !named(change.path) ? renameViews(change) : [change];
      for (const f of views) if (named(f.path)) check(f, out);
    }
    return out;
  },
};

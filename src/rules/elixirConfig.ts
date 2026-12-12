import { parse as parseJsonc } from 'jsonc-parser';
import picomatch from 'picomatch';
import { readEndSource } from '../lang/endSource.js';
import { matching, splitTop } from '../lang/source.js';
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
}

/** The file with comments blanked (`code`), and strings blanked too (`mask`). */
const read = (text: string | null): Text => {
  if (text === null) return { code: '', mask: '' };
  const s = readEndSource(text, 'elixir');
  return { code: s.code, mask: s.mask };
};

function lineOf(text: string | null, needle: string): number {
  if (!text) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

/** The items of the list whose `[` is at `open`, whitespace removed. */
function itemsAt(t: Text, open: number): string[] {
  const close = matching(t.mask, open);
  if (close < 0) return [];
  return splitTop(t.mask.slice(open + 1, close))
    .map(([a, b]) => t.code.slice(open + 1 + a, open + 1 + b).replace(/\s+/g, ''))
    .filter(Boolean);
}

/** The items of every list written after `key:` (`excluded: ["a", ~r"/b/"]`), whitespace removed. */
function listAfter(t: Text, key: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<![\\w])${key}:\\s*\\[`, 'g');
  for (let m = re.exec(t.mask); m; m = re.exec(t.mask)) out.push(...itemsAt(t, m.index + m[0].length - 1));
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
  const off = added(offChecks(b), offChecks(a));
  const eb = enabled(b);
  const ea = enabled(a);
  // With an explicit `enabled:` list, a check taken out of it no longer runs.
  if (eb.length && ea.length) for (const c of eb) if (!ea.includes(c) && !off.includes(c)) off.push(c);
  if (off.length) push(`Turned off Credo ${off.length === 1 ? 'check' : 'checks'} ${off.join(', ')}.`, off[0]!, `off:${off.join(',')}`);
  if (/\bstrict:\s*true\b/.test(b.code) && !/\bstrict:\s*true\b/.test(a.code)) push('Credo no longer runs in strict mode, so low-priority issues stop failing the lint.', 'strict', 'strict', 'warning');
  const excluded = added(listAfter(b, 'excluded'), listAfter(a, 'excluded')).filter((x) => !BENIGN_DIR.test(x));
  if (excluded.length) push(`Credo no longer checks ${excluded.join(', ')}.`, 'excluded', `excluded:${excluded.join('|')}`, 'warning', { after: clip(excluded.join('\n'), 300) });
}

// ------------------------------------------------------------------ mix.exs

const DEFAULT_THRESHOLD = 90;
const DEFAULT_PATTERN = '*_test.exs';

/** A file name the pattern matches, to check that a new pattern still matches it. */
const sampleOf = (pattern: string) => pattern.replace(/\{([^,}]*)[^}]*\}/g, '$1').replace(/\*\*\//g, '').replace(/\*/g, 'sample').replace(/\?/g, 'x');

const stringsIn = (items: string[]) => items.map((x) => /^"(.*)"$/.exec(x)?.[1]).filter((x): x is string => x !== undefined);

function compareMix(f: FileChange, out: Draft[]) {
  const b = read(f.before);
  const a = read(f.after);
  const test = (message: string, needle: string, key: string, severity?: Draft['severity'], evidence?: Draft['evidence'], hint = 'Undo the change so every test runs and the threshold holds.') =>
    out.push({ rule: 'config/test-config-weakened', severity, file: f.path, line: lineOf(f.after, needle), message, evidence, hint, key });
  const types = (message: string, needle: string, key: string, severity?: Draft['severity']) =>
    out.push({ rule: 'config/typecheck-loosened', severity, file: f.path, line: lineOf(f.after, needle), message, hint: 'Undo the change and fix the warnings.', key });

  // Coverage threshold: `test_coverage: [summary: [threshold: 90]]`, 90 by default.
  const threshold = (t: Text) => {
    const m = /\bthreshold:\s*(\d+(?:\.\d+)?)/.exec(t.code);
    return m ? Number(m[1]) : undefined;
  };
  const usesTool = (t: Text) => /\btest_coverage:\s*\[[^\]]*\btool:/.test(t.code);
  const tb = threshold(b);
  const ta = threshold(a);
  const was = tb ?? (usesTool(b) ? undefined : DEFAULT_THRESHOLD);
  const now = ta ?? (usesTool(a) ? undefined : DEFAULT_THRESHOLD);
  if ((tb !== undefined || ta !== undefined) && was !== undefined && now !== undefined && now < was) {
    test(`Lowered the mix test coverage threshold from ${was}% to ${now}%.`, 'threshold', 'coverage:threshold', undefined, { before: `threshold: ${was}`, after: `threshold: ${now}` }, 'Restore the threshold and add tests to meet it.');
  }

  // Test paths and pattern.
  const paths = (t: Text) => (new RegExp('\\btest_paths:\\s*\\[').test(t.mask) ? stringsIn(listAfter(t, 'test_paths')) : ['test']);
  const lost = paths(b).filter((p) => !paths(a).includes(p));
  if (lost.length) test(`mix test no longer runs the tests in ${lost.map((p) => `"${p}"`).join(', ')} (test_paths).`, 'test_paths', `test_paths:${lost.join('|')}`);
  const pattern = (t: Text) => /\btest_pattern:\s*"([^"]*)"/.exec(t.code)?.[1] ?? DEFAULT_PATTERN;
  const pb = pattern(b);
  const pa = pattern(a);
  if (pa !== pb && !picomatch.isMatch(sampleOf(pb), pa)) test(`mix test now only loads test files matching "${pa}" (was "${pb}").`, 'test_pattern', 'test_pattern');
  const ignored = added(listAfter(b, 'test_ignore_filters'), listAfter(a, 'test_ignore_filters'));
  if (ignored.length) test(`mix test now ignores test files matching ${ignored.join(', ')} (test_ignore_filters).`, 'test_ignore_filters', `test_ignore_filters:${ignored.join('|')}`, 'warning');

  // Tags filtered out in aliases: `test: ["test --exclude slow"]`.
  const flags = (t: Text) => [...t.code.matchAll(/--(exclude|only)[=\s]+([\w:.-]+)/g)].map((m) => `--${m[1]} ${m[2]}`);
  for (const flag of added(flags(b), flags(a))) {
    const [opt, tag] = flag.split(' ');
    test(opt === '--exclude' ? `mix test now skips tests tagged ${tag} (${flag} in an alias).` : `mix test now runs only tests tagged ${tag} (${flag} in an alias).`, flag.split(' ')[0]!, `alias:${flag}`);
  }

  // Warnings as errors.
  if (count(b.code, /\bwarnings_as_errors:\s*true\b/g) > count(a.code, /\bwarnings_as_errors:\s*true\b/g)) types('Compiler warnings no longer fail the build (warnings_as_errors: true removed).', 'elixirc_options', 'warnings_as_errors');
  else if (count(b.code, /--warnings-as-errors\b/g) > count(a.code, /--warnings-as-errors\b/g)) types('Compiler warnings no longer fail the build (--warnings-as-errors removed).', 'compile', '--warnings-as-errors');
  if (!/\bignore_warnings:/.test(b.code) && /\bignore_warnings:/.test(a.code)) types('Dialyzer now skips the warnings listed in an ignore file (ignore_warnings).', 'ignore_warnings', 'dialyzer:ignore_warnings', 'warning');
}

// ------------------------------------------------------------------ .dialyzer_ignore.exs

/** The entries of the ignore list, whitespace removed. */
function ignoreEntries(t: Text): string[] {
  const open = t.mask.indexOf('[');
  return open < 0 ? [] : itemsAt(t, open);
}

function compareDialyzer(f: FileChange, out: Draft[]) {
  const fresh = added(ignoreEntries(read(f.before)), ignoreEntries(read(f.after)));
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
    const close = matching(t.mask, open);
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
  // The rest are Elixir code, read as text: a change only counts when the file is there on both sides.
  if (f.status === 'added' || f.status === 'deleted' || f.before === null || f.after === null) return;
  if (CREDO.test(f.path)) compareCredo(f, out);
  else if (MIX.test(f.path)) compareMix(f, out);
  else if (DIALYZER.test(f.path)) compareDialyzer(f, out);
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

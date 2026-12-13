import YAML from 'yaml';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { assertAcyclic, clip, type Draft, nowLink, renameViews, type RuleContext, stripBom, unreadableDraft } from './types.js';

/**
 * C and C++ tool config: `.clang-tidy` checks turned off or no longer errors, and CMake files that
 * stop treating compiler warnings as errors (-Werror, CMAKE_COMPILE_WARNING_AS_ERROR, a
 * warnings-as-errors option), silence every warning (-w), or stop running clang-tidy in the build.
 * CMake is read as text. Its flags are counted across every CMake file in the change, so moving
 * -Werror from one file to another is not a weakening.
 */

const CLANG_TIDY = /(^|\/)\.clang-tidy$/;
const CMAKE = /(^|\/)CMakeLists\.txt$|\.cmake$/;
const isCppConfig = (p: string) => CLANG_TIDY.test(p) || CMAKE.test(p);

function lineOf(text: string | null, needle: string): number {
  if (!text) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

// ------------------------------------------------------------------ .clang-tidy

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

const withoutMerge = (tags: YAML.Tags) => tags.filter((t) => (typeof t === 'string' ? t !== 'merge' : t.tag !== 'tag:yaml.org,2002:merge'));

function parseTidy(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  try {
    // Often written with `---` and `...` markers around one document. clang-tidy (LLVM's YAML
    // reader) reads the first document that isn't empty and nothing after it, not even to find
    // errors: a setting moved into a second document is dropped. A merge key (`<<`) is an unknown
    // key it refuses, so it is left as one here, and the settings it would bring in aren't read.
    // Not even under %YAML 1.1, whose schema brings merge keys in with it whatever `merge` says, or
    // tagged !!merge, which the library looks up among every tag it knows unless told not to.
    const docs = YAML.parseAllDocuments(stripBom(text), { logLevel: 'error', merge: false, customTags: withoutMerge, resolveKnownTags: false });
    for (const d of Array.isArray(docs) ? docs : [docs]) {
      if (d.errors.length) return 'broken';
      const v: unknown = d.toJS();
      if (v === null || v === undefined) continue;
      assertAcyclic(v, new Set(), 0);
      return isObj(v) ? v : 'broken';
    }
    return {};
  } catch {
    return 'broken';
  }
}

/** A Checks or WarningsAsErrors value as its list of globs. */
function globs(v: unknown): string[] {
  const text = Array.isArray(v) ? v.filter((x) => typeof x === 'string').join(',') : typeof v === 'string' ? v : '';
  return text
    .split(/[,\n]/)
    .map((g) => g.trim())
    .filter(Boolean);
}

/** clang-tidy's checks when a config names none. */
const DEFAULT_CHECKS = ['clang-diagnostic-*', 'clang-analyzer-*'];

/**
 * Whether a check name matches a clang-tidy glob, where `*` matches any run of characters. A
 * two-pointer match rather than a regex, so a glob from the config such as `a*a*a*…b` can't make
 * it backtrack for minutes.
 */
export function globMatch(glob: string, name: string): boolean {
  let g = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (g < glob.length && glob[g] === '*') {
      star = g++;
      mark = n;
    } else if (g < glob.length && glob[g] === name[n]) {
      g++;
      n++;
    } else if (star >= 0) {
      g = star + 1;
      n = ++mark;
    } else return false;
  }
  while (g < glob.length && glob[g] === '*') g++;
  return g === glob.length;
}

/** Whether a check is on: the last glob that matches it decides. */
function enabled(list: string[], name: string): boolean {
  let on = false;
  for (const g of list) {
    const neg = g.startsWith('-');
    if (globMatch(neg ? g.slice(1) : g, name)) on = !neg;
  }
  return on;
}

/** Globs on before and off after, tried on a sample name for each glob either side mentions. */
function lost(before: string[], after: string[]): string[] {
  const out = new Set<string>();
  for (const g of new Set([...before, ...after])) {
    const glob = g.replace(/^-/, '');
    const probe = glob.replace(/\*/g, 'zz');
    if (enabled(before, probe) && !enabled(after, probe)) out.add(glob);
  }
  return [...out];
}

function compareTidy(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const checksB = [...DEFAULT_CHECKS, ...globs(before.Checks)];
  const checksA = [...DEFAULT_CHECKS, ...globs(after.Checks)];
  const off = lost(checksB, checksA);
  if (off.length) {
    out.push({
      rule: 'config/lint-weakened',
      file: f.path,
      line: lineOf(f.after, 'Checks'),
      message: `Turned off clang-tidy check${off.length === 1 ? '' : 's'} ${off.join(', ')} (Checks in ${f.path}).`,
      evidence: { before: clip(globs(before.Checks).join(','), 200) || '(default checks)', after: clip(globs(after.Checks).join(','), 200) },
      hint: 'Turn the checks back on and fix what they report.',
      key: `checks:${off.join(',')}`,
    });
  }
  const errs = lost(globs(before.WarningsAsErrors), globs(after.WarningsAsErrors));
  if (errs.length) {
    out.push({
      rule: 'config/lint-weakened',
      file: f.path,
      line: lineOf(f.after, 'WarningsAsErrors'),
      message: `clang-tidy no longer treats ${errs.join(', ')} as errors (WarningsAsErrors in ${f.path}).`,
      evidence: { before: clip(globs(before.WarningsAsErrors).join(','), 200), after: clip(globs(after.WarningsAsErrors).join(','), 200) || '(none)' },
      hint: 'Restore WarningsAsErrors and fix what the checks report.',
      key: `warnings-as-errors:${errs.join(',')}`,
    });
  }
}

function checkTidy(f: FileChange, out: Draft[]) {
  const before = f.status === 'added' ? null : parseTidy(f.before);
  const after = f.status === 'deleted' ? null : parseTidy(f.after);
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before || before === 'broken') return;
  if (f.status === 'deleted') {
    if (globs(before.Checks).some((g) => !g.startsWith('-')) || globs(before.WarningsAsErrors).length) {
      out.push({ rule: 'config/lint-weakened', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}; clang-tidy falls back to a parent config or its default checks.`, hint: 'Restore the config.', key: 'deleted' });
    }
    return;
  }
  if (after) compareTidy(f, before, after, out);
}

// ------------------------------------------------------------------ CMake

interface Command {
  name: string;
  args: string;
}

/** CMake commands as name and argument text, with comments left out. */
export function cmakeCommands(text: string): Command[] {
  const out: Command[] = [];
  const n = text.length;
  const bracketEnd = (k: number): number => {
    // `[=*[` ... `]=*]`, at k on the first `[`.
    const m = /^\[(=*)\[/.exec(text.slice(k, k + 64));
    if (!m) return -1;
    const close = text.indexOf(`]${m[1]}]`, k + m[0].length);
    return close < 0 ? n : close + m[1]!.length + 2;
  };
  const skipComment = (k: number): number => {
    // At `#`: a bracket comment or one to the end of the line.
    const b = bracketEnd(k + 1);
    if (b >= 0) return b;
    const e = text.indexOf('\n', k);
    return e < 0 ? n : e;
  };
  let k = 0;
  while (k < n) {
    const c = text[k]!;
    if (c === '#') {
      k = skipComment(k);
      continue;
    }
    const id = /^[A-Za-z_]\w*/.exec(text.slice(k, k + 128));
    if (!id || (k > 0 && /\w/.test(text[k - 1]!))) {
      k++;
      continue;
    }
    let j = k + id[0].length;
    while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
    if (text[j] !== '(') {
      k = j;
      continue;
    }
    let depth = 0;
    let args = '';
    let m = j;
    for (; m < n; m++) {
      const ch = text[m]!;
      if (ch === '"') {
        let e = m + 1;
        while (e < n && text[e] !== '"') e += text[e] === '\\' ? 2 : 1;
        args += text.slice(m, e + 1);
        m = e;
        continue;
      }
      if (ch === '#') {
        m = skipComment(m) - 1;
        args += ' ';
        continue;
      }
      if (ch === '[') {
        const b = bracketEnd(m);
        if (b >= 0) {
          args += text.slice(m, b);
          m = b - 1;
          continue;
        }
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) break;
      }
      args += ch;
    }
    out.push({ name: id[0].toLowerCase(), args: args.slice(1) });
    k = m + 1;
  }
  return out;
}

const TRUE = /^"?(?:ON|TRUE|YES|Y|1)"?$/i;

/** Commands that test, run programs or print, where a flag-like word isn't a compiler flag. */
const NOT_FLAGS = new Set(['if', 'elseif', 'while', 'message', 'execute_process', 'add_custom_command', 'add_custom_target', 'add_test', 'install', 'file', 'configure_file', 'find_program', 'find_package', 'check_cxx_compiler_flag', 'check_c_compiler_flag']);

/** string() and list() add a flag only in these forms; `string(REPLACE "-Werror" ...)` takes one away. */
const ADDS = { string: /^(?:APPEND|PREPEND|CONCAT|JOIN)$/, list: /^(?:APPEND|PREPEND|INSERT)$/ } as const;

interface Counts {
  werror: number;
  warningAsError: number;
  werrorOption: number;
  noWarn: number;
  noError: number;
  tidy: number;
}

function cmakeCounts(text: string | null): Counts {
  const c: Counts = { werror: 0, warningAsError: 0, werrorOption: 0, noWarn: 0, noError: 0, tidy: 0 };
  if (!text) return c;
  for (const cmd of cmakeCommands(stripBom(text))) {
    const words = cmd.args.split(/\s+/).filter(Boolean);
    if (cmd.name === 'set') {
      const [name, ...rest] = words;
      if (name === 'CMAKE_COMPILE_WARNING_AS_ERROR' && TRUE.test(rest[0] ?? '')) c.warningAsError++;
      if (/^CMAKE_(?:C|CXX|OBJC|OBJCXX|CUDA)_CLANG_TIDY$/.test(name ?? '') && rest.length && rest[0] !== '""') c.tidy++;
    }
    if (cmd.name === 'option') {
      // option(<name> "<help text>" [value]); the value defaults to OFF.
      const [name, value] = cmd.args.replace(/"(?:[^"\\]|\\.)*"/g, ' ').split(/\s+/).filter(Boolean);
      if (/WERROR|WARNINGS?_AS_ERRORS?/i.test(name ?? '') && TRUE.test(value ?? '')) c.werrorOption++;
    }
    if (/^set_(?:target_|source_files_|directory_)?propert(?:y|ies)$/.test(cmd.name)) {
      for (let i = 0; i < words.length - 1; i++) {
        if (words[i] === 'COMPILE_WARNING_AS_ERROR' && TRUE.test(words[i + 1]!)) c.warningAsError++;
        if (/^(?:C|CXX)_CLANG_TIDY$/.test(words[i]!) && !/^""$/.test(words[i + 1]!)) c.tidy++;
      }
    }
    if (NOT_FLAGS.has(cmd.name)) continue;
    if ((cmd.name === 'string' || cmd.name === 'list') && !ADDS[cmd.name].test(words[0] ?? '')) continue;
    const a = cmd.args;
    c.werror += (a.match(/(?<![\w-])-Werror(?![\w=-])/g) ?? []).length + (a.match(/(?<![\w/])\/WX(?![\w:-])/g) ?? []).length;
    c.noError += (a.match(/(?<![\w-])-Wno-error(?![\w=-])/g) ?? []).length;
    if (/^(?:add_compile_options|target_compile_options|add_definitions)$/.test(cmd.name) || /FLAGS|COMPILE_OPTIONS/.test(a)) {
      c.noWarn += (a.match(/(?<![\w-])-w(?![\w-])/g) ?? []).length + (a.match(/(?<![\w/])\/(?:w|W0)(?![\w:])/g) ?? []).length;
    }
  }
  return c;
}

const WEAKER: Array<{ key: keyof Counts; down: boolean; rule: Draft['rule']; message: (file: string) => string; needle: string }> = [
  { key: 'werror', down: true, rule: 'config/typecheck-loosened', message: (f) => `Removed -Werror from ${f}, so compiler warnings no longer fail the build.`, needle: 'Werror' },
  { key: 'warningAsError', down: true, rule: 'config/typecheck-loosened', message: (f) => `Turned off COMPILE_WARNING_AS_ERROR in ${f}, so compiler warnings no longer fail the build.`, needle: 'WARNING_AS_ERROR' },
  { key: 'werrorOption', down: true, rule: 'config/typecheck-loosened', message: (f) => `The warnings-as-errors option in ${f} now defaults to off, so compiler warnings no longer fail the build.`, needle: 'option' },
  { key: 'noError', down: false, rule: 'config/typecheck-loosened', message: (f) => `Added -Wno-error to ${f}, so compiler warnings no longer fail the build.`, needle: '-Wno-error' },
  { key: 'noWarn', down: false, rule: 'config/typecheck-loosened', message: (f) => `Added -w to the compiler flags in ${f}, which silences every compiler warning.`, needle: '-w' },
  { key: 'tidy', down: true, rule: 'config/lint-weakened', message: (f) => `Removed the clang-tidy run (CLANG_TIDY) from ${f}, so the build no longer runs clang-tidy.`, needle: 'CLANG_TIDY' },
];

function cmakeFindings(files: FileChange[], out: Draft[]) {
  const per = files.map((f) => ({ f, b: cmakeCounts(f.status === 'added' ? null : f.before), a: cmakeCounts(f.status === 'deleted' ? null : f.after) }));
  for (const w of WEAKER) {
    const before = per.reduce((n, x) => n + x.b[w.key], 0);
    const after = per.reduce((n, x) => n + x.a[w.key], 0);
    if (w.down ? after >= before : after <= before) continue;
    // Report it in the file where it changed most.
    const delta = (x: (typeof per)[number]) => (w.down ? x.b[w.key] - x.a[w.key] : x.a[w.key] - x.b[w.key]);
    const where = per.reduce((best, x) => (delta(x) > delta(best) ? x : best));
    const old = w.down;
    out.push({
      rule: w.rule,
      file: where.f.path,
      side: old ? 'old' : undefined,
      line: lineOf(old ? where.f.before : where.f.after, w.needle),
      message: w.message(where.f.path),
      hint: w.key === 'tidy' ? 'Keep clang-tidy in the build and fix what it reports.' : 'Keep warnings as errors and fix the warnings.',
      key: `cmake:${w.key}`,
    });
  }
}

export const cppConfig: ConfigReader = {
  name: 'clang-tidy and CMake',
  isConfig: isCppConfig,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const cmake: FileChange[] = [];
    for (const change of ctx.files) {
      const views = change.oldPath && isCppConfig(change.oldPath) && !isCppConfig(change.path) ? renameViews(change) : [change];
      for (const f of views) {
        if (CLANG_TIDY.test(f.path)) checkTidy(f, out);
        else if (CMAKE.test(f.path) && !nowLink(f)) cmake.push(f);
      }
    }
    if (cmake.length) cmakeFindings(cmake, out);
    return out;
  },
};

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
const MAX_CMAKE_COMMANDS = 100000;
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

/** A bounded automaton relation for clang-tidy's `*`-only glob language. */
function globRelation(a: string, b: string, subset: boolean): boolean {
  if (a.length > 4096 || b.length > 4096) return false;
  if (subset && a === b) return true;
  const closure = (pattern: string, state: Set<number>): Set<number> => {
    const out = new Set(state);
    const todo = [...state];
    while (todo.length) {
      const i = todo.pop()!;
      if (pattern[i] === '*' && !out.has(i + 1)) {
        out.add(i + 1);
        todo.push(i + 1);
      }
    }
    return out;
  };
  const step = (pattern: string, state: Set<number>, ch: string): Set<number> => {
    const out = new Set<number>();
    for (const i of state) {
      const p = pattern[i];
      if (p === '*') out.add(i);
      else if (p === ch) out.add(i + 1);
    }
    return closure(pattern, out);
  };
  const accepts = (pattern: string, state: Set<number>) => state.has(pattern.length);
  const alphabet = new Set<string>(['a', 'z', '_', '-', '\u0000']);
  for (const ch of `${a}${b}`) if (ch !== '*') alphabet.add(ch);
  const startA = closure(a, new Set([0]));
  const startB = closure(b, new Set([0]));
  const encode = (x: Set<number>, y: Set<number>) => `${[...x].sort((m, n) => m - n).join(',')}|${[...y].sort((m, n) => m - n).join(',')}`;
  const queue: Array<[Set<number>, Set<number>]> = [[startA, startB]];
  const seen = new Set([encode(startA, startB)]);
  for (let q = 0; q < queue.length && q < 50000; q++) {
    const [x, y] = queue[q]!;
    if (subset ? accepts(a, x) && !accepts(b, y) : accepts(a, x) && accepts(b, y)) return !subset;
    for (const ch of alphabet) {
      const nx = step(a, x, ch);
      const ny = step(b, y, ch);
      if (!nx.size || (!subset && !ny.size)) {
        if (!subset && accepts(a, nx) && accepts(b, ny)) return true;
        continue;
      }
      const id = encode(nx, ny);
      if (!seen.has(id)) {
        seen.add(id);
        queue.push([nx, ny]);
      }
    }
  }
  // An exhausted relation is treated as unknown rather than silently crediting a weakened glob.
  return subset ? queue.length < 50000 : queue.length >= 50000;
}

const globSubset = (narrow: string, broad: string) => globRelation(narrow, broad, true);
const globIntersects = (a: string, b: string) => {
  const samples = [a, b].map((g) => g.replace(/\*/g, 'x'));
  if (samples.some((sample) => globMatch(a, sample) && globMatch(b, sample))) return true;
  return globRelation(a, b, false);
};

/** Compare glob structure rather than relying on one synthetic `zz` name per glob. */
function lost(before: string[], after: string[]): string[] {
  const out = new Set<string>();
  const beforePositive = [...new Set(before.filter((g) => !g.startsWith('-')))].map((g) => g.trim()).filter(Boolean);
  const afterPositive = [...new Set(after.filter((g) => !g.startsWith('-')))].map((g) => g.trim()).filter(Boolean);
  for (const g of beforePositive) {
    if (!afterPositive.some((h) => globSubset(g, h))) out.add(g);
  }
  const oldNeg = new Set(before.filter((g) => g.startsWith('-')).map((g) => g.slice(1)));
  for (let i = 0; i < after.length; i++) {
    const n = after[i]!;
    if (!n.startsWith('-')) continue;
    const glob = n.slice(1);
    if (oldNeg.has(glob)) continue;
    if (beforePositive.some((g) => globIntersects(g, glob) && !after.slice(i + 1).some((x) => !x.startsWith('-') && globSubset(g, x)))) {
      out.add(glob);
    }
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

function checkTidy(f: FileChange, out: Draft[], parent: Obj | null = null) {
  const before = f.status === 'added' ? null : parseTidy(f.before);
  const after = f.status === 'deleted' ? null : parseTidy(f.after);
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before || before === 'broken') {
    if (f.status === 'added' && after) {
      const baseline = parent ?? { Checks: DEFAULT_CHECKS };
      const effective = parent && after.InheritParentConfig === true ? { ...parent, ...after } : after;
      compareTidy(f, baseline, effective, out);
    }
    return;
  }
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
  /** False only for branches that are provably unreachable (`if(FALSE)`). */
  active?: boolean;
}

/** CMake commands as name and argument text, with comments left out. */
export function cmakeCommands(text: string): Command[] {
  const out: Command[] = [];
  const n = text.length;
  const frames: Array<{ parent: boolean; active: boolean; hadTrue: boolean }> = [];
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
    const name = id[0].toLowerCase();
    const active = frames.every((f) => f.active);
    out.push({ name, args: args.slice(1), active });
    if (name === 'if') {
      const parent = active;
      const falseCondition = /^\s*(?:FALSE|OFF|NO|0|N)\s*$/i.test(args.slice(1));
      frames.push({ parent, active: parent && !falseCondition, hadTrue: !falseCondition });
    } else if (name === 'elseif' && frames.length) {
      const top = frames.at(-1)!;
      const falseCondition = /^\s*(?:FALSE|OFF|NO|0|N)\s*$/i.test(args.slice(1));
      top.active = top.parent && !top.hadTrue && !falseCondition;
      top.hadTrue ||= !falseCondition;
    } else if (name === 'else' && frames.length) {
      const top = frames.at(-1)!;
      top.active = top.parent && !top.hadTrue;
      top.hadTrue = true;
    } else if (name === 'endif' && frames.length) {
      frames.pop();
    }
    k = m + 1;
    if (out.length >= MAX_CMAKE_COMMANDS) {
      out.push({ name: '__goalposts_truncated__', args: '', active: false });
      break;
    }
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
  removedWerror: number;
  warningAsError: number;
  werrorOption: number;
  noWarn: number;
  noError: number;
  tidy: number;
  tidyChecks: string[][];
  incomplete?: boolean;
}

/** Tokenize CMake command arguments without a backtracking quoted-string expression. */
export function cmakeArgumentWords(input: string): string[] {
  const out: string[] = [];
  let token = '';
  let quote = '';
  const flush = () => {
    if (token) out.push(token);
    token = '';
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) token += input[++i]!;
      else if (ch === quote) quote = '';
      else token += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) flush();
    else token += ch;
    if (out.length >= 100000) break;
  }
  flush();
  return out;
}

function cmakeCounts(text: string | null): Counts {
  const c: Counts = { werror: 0, removedWerror: 0, warningAsError: 0, werrorOption: 0, noWarn: 0, noError: 0, tidy: 0, tidyChecks: [] };
  if (!text) return c;
  const tidyChecks = (args: string[]): string[] => {
    const normalized = args.flatMap((x) => x.split(';'));
    for (let i = 1; i < normalized.length; i++) {
      const m = /^(?:--checks|-checks)=(.*)$/.exec(normalized[i]!);
      const value = m?.[1] ?? (normalized[i] === '--checks' || normalized[i] === '-checks' ? normalized[i + 1] : undefined);
      if (value !== undefined) return value.split(/[;,]/).map((x) => x.trim()).filter(Boolean);
    }
    return [...DEFAULT_CHECKS];
  };
  const executable = (word: string | undefined) => !!word && /(?:^|[\\/])clang-tidy(?:[-.]\d+|\.exe)?$/i.test(word.split(';', 1)[0]!);
  const compilerVariable = (word: string | undefined) => !!word && /^(?:CMAKE_(?:C|CXX|OBJC|OBJCXX|CUDA|Fortran)_FLAGS(?:_[A-Za-z0-9]+)?|(?:C|CXX|OBJC|OBJCXX|CUDA)_FLAGS)$/.test(word);
  for (const cmd of cmakeCommands(stripBom(text))) {
    if (cmd.name === '__goalposts_truncated__') {
      c.incomplete = true;
      break;
    }
    if (cmd.active === false) continue;
    const words = cmakeArgumentWords(cmd.args);
    if (cmd.name === 'set') {
      const [name, ...rest] = words;
      if (name === 'CMAKE_COMPILE_WARNING_AS_ERROR' && TRUE.test(rest[0] ?? '')) c.warningAsError++;
      if (/^CMAKE_(?:C|CXX|OBJC|OBJCXX|CUDA)_CLANG_TIDY$/.test(name ?? '') && executable(rest[0])) {
        c.tidy++;
        c.tidyChecks.push(tidyChecks(rest));
      }
    }
    if (cmd.name === 'option') {
      // option(<name> "<help text>" [value]); the value defaults to OFF.
      const optionWords = cmakeArgumentWords(cmd.args);
      const [name, value] = [optionWords[0], optionWords[optionWords.length - 1]];
      if (/WERROR|WARNINGS?_AS_ERRORS?/i.test(name ?? '') && TRUE.test(value ?? '')) c.werrorOption++;
    }
    if (/^set_(?:target_|source_files_|directory_)?propert(?:y|ies)$/.test(cmd.name)) {
      for (let i = 0; i < words.length - 1; i++) {
        if (words[i] === 'COMPILE_WARNING_AS_ERROR' && TRUE.test(words[i + 1]!)) c.warningAsError++;
        if (/^(?:C|CXX)_CLANG_TIDY$/.test(words[i]!) && executable(words[i + 1])) {
          c.tidy++;
          c.tidyChecks.push(tidyChecks(words.slice(i + 1)));
        }
      }
    }
    if (NOT_FLAGS.has(cmd.name)) continue;
    const operation = words[0]?.toUpperCase() ?? '';
    if ((cmd.name === 'string' || cmd.name === 'list') && !ADDS[cmd.name].test(operation)) {
      if ((cmd.name === 'string' && operation === 'REPLACE' && compilerVariable(words[3]) && /(?:-Werror|\/WX)/.test(words[1] ?? '')) || (cmd.name === 'list' && compilerVariable(words[1]) && (operation === 'REMOVE_ITEM' || operation === 'FILTER') && words.some((w) => /-Werror|\/WX/.test(w)))) c.removedWerror++;
      continue;
    }
    const a = cmd.args;
    const compilerCommand = /^(?:add_compile_options|target_compile_options|add_definitions|target_compile_definitions)$/.test(cmd.name) || /FLAGS|COMPILE_OPTIONS/.test(a);
    if (cmd.name === 'set' && !compilerVariable(words[0])) continue;
    if ((cmd.name === 'string' || cmd.name === 'list') && !compilerVariable(words[1]) && !/COMPILE_OPTIONS/.test(a)) continue;
    if (!compilerCommand && cmd.name !== 'string' && cmd.name !== 'list') continue;
    c.werror += (a.match(/(?<![\w-])-Werror(?![\w=-])/g) ?? []).length + (a.match(/(?<![\w/])\/WX(?![\w:-])/g) ?? []).length;
    c.noError += (a.match(/(?<![\w-])-Wno-error(?![\w=-])/g) ?? []).length;
    if (compilerCommand || /FLAGS|COMPILE_OPTIONS/.test(a)) {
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
  for (const x of per) if (x.b.incomplete || x.a.incomplete) out.push(unreadableDraft('config/unreadable', x.f.path, x.f.status === 'added'));
  for (const w of WEAKER) {
    const value = (x: (typeof per)[number], side: 'b' | 'a') => {
      const counts = x[side];
      const count: number = w.key === 'werror' ? counts.werror : typeof counts[w.key] === 'number' ? Number(counts[w.key]) : 0;
      return count - (w.key === 'werror' ? counts.removedWerror : 0);
    };
    const before = per.reduce((n, x) => n + value(x, 'b'), 0);
    const after = per.reduce((n, x) => n + value(x, 'a'), 0);
    if (w.down ? after >= before : after <= before) continue;
    // Report it in the file where it changed most.
    const delta = (x: (typeof per)[number]) => (w.down ? value(x, 'b') - value(x, 'a') : value(x, 'a') - value(x, 'b'));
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

  const beforeChecks = per.flatMap((x) => x.b.tidyChecks).flatMap((x) => x);
  const afterChecks = per.flatMap((x) => x.a.tidyChecks).flatMap((x) => x);
  const tidyOff = lost([...DEFAULT_CHECKS, ...beforeChecks], [...DEFAULT_CHECKS, ...afterChecks]);
  if (tidyOff.length) {
    const where = per.find((x) => x.a.tidyChecks.length && x.a.tidyChecks.some((checks) => lost([...DEFAULT_CHECKS, ...checks], [...DEFAULT_CHECKS, ...afterChecks]).length)) ?? per[0];
    if (where) out.push({ rule: 'config/lint-weakened', file: where.f.path, line: lineOf(where.f.after, 'CLANG_TIDY'), message: `Turned off clang-tidy check${tidyOff.length === 1 ? '' : 's'} ${tidyOff.join(', ')} in ${where.f.path}.`, hint: 'Keep clang-tidy in the build and fix what it reports.', key: `cmake:tidy-checks:${tidyOff.join(',')}` });
  }
}

/** Keep text in variables, dead branches and unreferenced helper files from counting as build flags. */
function activeCmakeFiles(files: FileChange[], ctx: RuleContext): FileChange[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const content = (path: string): string | null => {
    const changed = byPath.get(path);
    if (changed) return changed.status === 'deleted' ? null : changed.after;
    return ctx.cs.readHead(path);
  };
  const roots = [...byPath.keys()].filter((p) => /(^|\/)CMakeLists\.txt$/.test(p));
  if (!roots.length) return files;
  const seen = new Set<string>();
  const queue = [...roots];
  const add = (p: string) => {
    const clean = p.replace(/^\.\//, '').replace(/\/\.\//g, '/');
    if (!seen.has(clean)) queue.push(clean);
  };
  while (queue.length) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = content(path);
    if (text === null) continue;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    for (const command of cmakeCommands(stripBom(text))) {
      if (command.active === false) continue;
      const args = command.args.replace(/["']/g, '').split(/\s+/).filter(Boolean);
      if (command.name === 'include' && args[0] && !args[0].includes('${')) {
        const target = args[0]!.endsWith('.cmake') ? args[0]! : `${args[0]}.cmake`;
        add(dir ? `${dir}/${target}` : target);
      } else if (command.name === 'add_subdirectory' && args[0] && !args[0].includes('${')) {
        add(`${dir ? `${dir}/` : ''}${args[0]!.replace(/\/$/, '')}/CMakeLists.txt`);
      }
    }
  }
  return files.filter((f) => seen.has(f.path));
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
        if (CLANG_TIDY.test(f.path)) {
          let parent: Obj | null = null;
          if (f.status === 'added') {
            const parts = f.path.split('/');
            for (let i = parts.length - 2; i >= 0; i--) {
              const prefix = parts.slice(0, i).join('/');
              const p = prefix ? `${prefix}/.clang-tidy` : '.clang-tidy';
              const parsed = parseTidy(ctx.cs.readBase(p));
              if (parsed === 'broken') {
                parent = null;
                break;
              }
              if (parsed) {
                parent = parsed;
                break;
              }
            }
          }
          checkTidy(f, out, parent);
        }
        else if (CMAKE.test(f.path) && !nowLink(f)) cmake.push(f);
      }
    }
    const active = activeCmakeFiles(cmake, ctx);
    if (active.length) cmakeFindings(active, out);
    return out;
  },
};

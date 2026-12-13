import { parse as parseToml } from 'smol-toml';
import type { FileChange } from '../types.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, stripBom, unreadableDraft, type Draft, type RuleContext } from './types.js';

/**
 * Rust tool config: lint levels in Cargo.toml (`[lints]` and `[workspace.lints]`), test targets
 * turned off (`test = false`, `doctest = false`, `autotests = false`), debug assertions turned off
 * for tests, rustflags in `.cargo/config.toml` that stop denying warnings or allow lints, and
 * advisories cargo-deny is told to ignore (deny.toml).
 */

const CARGO = /(^|\/)Cargo\.toml$/;
const CARGO_CONFIG = /(^|\/)\.cargo\/config(\.toml)?$/;
const DENY = /(^|\/)\.?deny\.toml$/;
const isRustConfig = (p: string) => CARGO.test(p) || CARGO_CONFIG.test(p) || DENY.test(p);
const kindOf = (p: string) => (CARGO.test(p) ? 'cargo' : CARGO_CONFIG.test(p) ? 'config' : DENY.test(p) ? 'deny' : '');

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const get = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o);

function parse(text: string | null): Obj | null | 'broken' {
  if (text === null) return null;
  try {
    return parseToml(stripBom(text)) as Obj;
  } catch {
    return 'broken';
  }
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

function lineOf(index: LineIndex, ...needles: string[]): number {
  for (const needle of needles) {
    const i = index.text.indexOf(needle);
    if (i < 0) continue;
    let lo = 0;
    let hi = index.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (index.starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
  return 1;
}

const MAX_CONFIG_DRAFTS = 256;

// ------------------------------------------------------------------ Cargo.toml lints

const RANK: Record<string, number> = { allow: 0, expect: 0, warn: 1, 'force-warn': 1, deny: 2, forbid: 3 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(RANK, null);

interface Lint {
  /** `[lints.clippy]` or `[workspace.lints.rust]`. */
  table: string;
  /** `clippy::unwrap_used`, `unsafe_code`. */
  name: string;
  level: string;
}

function lints(c: Obj): Map<string, Lint> {
  const out = new Map<string, Lint>();
  for (const prefix of ['lints', 'workspace.lints']) {
    const t = get(c, prefix);
    if (!isObj(t)) continue;
    for (const [tool, entries] of Object.entries(t)) {
      if (!isObj(entries)) continue;
      for (const [lint, v] of Object.entries(entries)) {
        const level = typeof v === 'string' ? v : isObj(v) && typeof v.level === 'string' ? v.level : null;
        if (level === null || !(level in RANK)) continue;
        const name = tool === 'rust' ? lint : `${tool}::${lint}`;
        out.set(`${prefix}|${name}`, { table: `[${prefix}.${tool}]`, name, level });
      }
    }
  }
  return out;
}

interface Targets {
  /** `[lib]`, `[[bin]] cli`, `[[test]] integration`, by its settings. */
  byName: Map<string, Obj>;
}

function targets(c: Obj): Targets {
  const byName = new Map<string, Obj>();
  // A crate with src/lib.rs has a lib target whether or not [lib] is written out.
  byName.set('[lib]', isObj(c.lib) ? c.lib : {});
  // Benches and examples are not tested by default, so only these can be turned off.
  for (const kind of ['bin', 'test']) {
    const list = c[kind];
    if (!Array.isArray(list)) continue;
    list.forEach((t, i) => {
      if (isObj(t)) byName.set(`[[${kind}]] ${typeof t.name === 'string' ? t.name : i}`, t);
    });
  }
  return { byName };
}

/** Find the nearest workspace lint table inherited by a Cargo.toml, reading unchanged files too. */
function inheritedWorkspace(path: string, ctx: RuleContext): Map<string, number> {
  const out = new Map<string, number>();
  let dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  for (;;) {
    const candidate = dir ? `${dir}/Cargo.toml` : 'Cargo.toml';
    const c = parse(ctx.cs.readHead(candidate));
    if (c && c !== 'broken' && isObj(c.workspace) && isObj((c.workspace as Obj).lints)) {
      for (const l of lints(c).values()) {
        if (l.table.startsWith('[workspace.lints.')) out.set(l.name, Math.max(out.get(l.name) ?? -1, RANK[l.level]!));
      }
      return out;
    }
    if (!dir) break;
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  }
  return out;
}

function compareCargo(f: FileChange, before: Obj, after: Obj, inherited: Map<string, number>, out: Draft[]) {
  const file = f.path;
  const beforeLines = lineIndex(f.before);
  const afterLines = lineIndex(f.after);
  const add = (draft: Draft) => {
    if (out.length < MAX_CONFIG_DRAFTS) out.push(draft);
  };
  const b = lints(before);
  const a = lints(after);
  for (const [key, was] of b) {
    const now = a.get(key);
    if (now && RANK[now.level]! < RANK[was.level]!) {
      add({
        rule: 'config/lint-weakened',
        file,
        line: lineOf(afterLines, was.name.split('::').pop()!),
        message: `Lowered the lint ${was.name} from ${was.level} to ${now.level} in ${was.table} of ${file}.`,
        evidence: { before: `${was.name} = "${was.level}"`, after: `${now.name} = "${now.level}"` },
        hint: 'Restore the lint level and fix what the lint reports.',
        key: `lint:${key}`,
      });
    } else if (!now && RANK[was.level]! >= RANK.warn! && (inherited.get(was.name) ?? -1) < RANK[was.level]!) {
      add({
        rule: 'config/lint-weakened',
        file,
        side: 'old',
        line: lineOf(beforeLines, was.name.split('::').pop()!),
        message: `Removed ${was.name} = "${was.level}" from ${was.table} of ${file}, so the lint falls back to its default level.`,
        evidence: { before: `${was.name} = "${was.level}"` },
        hint: 'Restore the lint level and fix what the lint reports.',
        key: `lint-removed:${key}`,
      });
    }
  }
  for (const [key, now] of a) {
    if (b.has(key) || now.level !== 'allow') continue;
    add({
      rule: 'config/lint-weakened',
      severity: 'warning',
      file,
      line: lineOf(afterLines, now.name.split('::').pop()!),
      message: `Added ${now.name} = "allow" to ${now.table} of ${file}, which silences the lint for the whole crate.`,
      evidence: { after: `${now.name} = "allow"` },
      hint: 'Remove the entry and fix what the lint reports.',
      key: `lint-allow:${key}`,
    });
  }
  if (get(before, 'lints.workspace') === true && get(after, 'lints.workspace') !== true) {
    add({
      rule: 'config/lint-weakened',
      file,
      side: 'old',
      line: lineOf(beforeLines, 'workspace = true', 'workspace=true'),
      message: `${file} no longer uses the workspace lints (lints.workspace = true was removed).`,
      hint: 'Restore lints.workspace = true and fix what the lints report.',
      key: 'lints.workspace',
    });
  }

  // Test targets turned off.
  const bt = targets(before).byName;
  for (const [name, t] of targets(after).byName) {
    const was = bt.get(name);
    if (!was) continue;
    for (const flag of name === '[lib]' ? ['test', 'doctest'] : ['test']) {
      if (t[flag] === false && was[flag] !== false) {
        add({
          rule: 'config/test-config-weakened',
          file,
          line: lineOf(afterLines, `${flag} = false`, `${flag}=false`),
          message: `cargo test no longer runs the ${flag === 'doctest' ? 'doc tests' : 'tests'} of ${name} (${flag} = false in ${file}).`,
          hint: `Remove ${flag} = false and make the tests pass.`,
          key: `target:${name}:${flag}`,
        });
      }
    }
    if (!name.startsWith('[[test]]')) continue;
    for (const flag of ['required-features', 'path', 'harness']) {
      if (JSON.stringify(t[flag]) === JSON.stringify(was[flag])) continue;
      add({
        rule: 'config/test-config-weakened',
        file,
        line: lineOf(afterLines, flag),
        message: `Changed ${flag} for ${name} in ${file}; cargo test may no longer run the same test target.`,
        evidence: { before: `${flag} = ${JSON.stringify(was[flag])}`, after: `${flag} = ${JSON.stringify(t[flag])}` },
        hint: `Keep ${flag} for the existing test target, or explain why the target was repointed.`,
        key: `target:${name}:${flag}`,
      });
    }
  }
  if (get(after, 'package.autotests') === false && get(before, 'package.autotests') !== false) {
    add({
      rule: 'config/test-config-weakened',
      severity: 'warning',
      file,
      line: lineOf(afterLines, 'autotests'),
      message: `cargo no longer finds the tests in tests/ by itself (autotests = false in ${file}); only the [[test]] targets listed run.`,
      hint: 'Remove autotests = false, or list every test target.',
      key: 'autotests',
    });
  }
  profiles(f, before, after, out);
}

/** `[profile.dev]` and `[profile.test]` (Cargo.toml or .cargo/config.toml) turning off checks the tests rely on. */
function profiles(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const lines = lineIndex(f.after);
  for (const profile of ['dev', 'test']) {
    for (const [setting, what] of [['debug-assertions', 'debug_assert! checks'], ['overflow-checks', 'integer overflow checks']] as const) {
      const path = `profile.${profile}.${setting}`;
      if (get(after, path) === false && get(before, path) !== false) {
        out.push({
          rule: 'config/test-config-weakened',
          severity: 'warning',
          file: f.path,
          line: lineOf(lines, setting),
          message: `Turned off ${what} in [profile.${profile}] of ${f.path}, so the tests no longer run them.`,
          hint: `Remove ${setting} = false.`,
          key: `profile:${profile}:${setting}`,
        });
      }
    }
  }
}

// ------------------------------------------------------------------ .cargo/config.toml

interface Flags {
  deny: Set<string>;
  allow: Set<string>;
  levels: Map<string, string>;
  cap: string | null;
}

/** Lint flags from the effective rustflags source. Target flags shadow build.rustflags in Cargo. */
function flags(c: Obj): Flags {
  const targetLists: unknown[] = [];
  const targetsTable = get(c, 'target');
  if (isObj(targetsTable)) for (const t of Object.values(targetsTable)) if (isObj(t) && t.rustflags !== undefined) targetLists.push(t.rustflags);
  const lists: unknown[] = targetLists.length ? targetLists : [get(c, 'build.rustflags')];
  const out: Flags = { deny: new Set(), allow: new Set(), levels: new Map(), cap: null };
  for (const v of lists) {
    const tokens = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? v.split(/\s+/).filter(Boolean) : [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      const m = /^(?:-([DFAW])|--(deny|forbid|allow|warn|cap-lints))(?:=?(.*))?$/.exec(t);
      if (!m) continue;
      let value = m[3] ?? '';
      if (!value) value = tokens[++i] ?? '';
      const kind = m[1] ?? m[2]!;
      if (kind === 'D' || kind === 'F' || kind === 'deny' || kind === 'forbid') {
        out.deny.add(value);
        out.levels.set(value, kind === 'F' || kind === 'forbid' ? 'forbid' : 'deny');
      } else if (kind === 'A' || kind === 'allow') {
        out.allow.add(value);
        out.levels.set(value, 'allow');
      } else if (kind === 'W' || kind === 'warn') {
        out.levels.set(value, 'warn');
      }
      else if (kind === 'cap-lints') out.cap = value;
    }
  }
  out.deny = new Set([...out.levels].filter(([, level]) => (RANK[level] ?? -1) >= RANK.deny!).map(([lint]) => lint));
  out.allow = new Set([...out.levels].filter(([, level]) => (RANK[level] ?? -1) <= RANK.allow!).map(([lint]) => lint));
  return out;
}

function compareCargoConfig(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const b = flags(before);
  const a = flags(after);
  const beforeLines = lineIndex(f.before);
  const afterLines = lineIndex(f.after);
  const push = (message: string, key: string, line: number, evidence?: Draft['evidence'], side?: 'old') => {
    if (out.length >= MAX_CONFIG_DRAFTS) return;
    out.push({ rule: 'config/lint-weakened', file: f.path, side, line, message, evidence, hint: 'Undo the change to rustflags and fix what the compiler reports.', key });
  };
  const rank = (level: string | undefined) => (level ? RANK[level] ?? 9 : -1);
  for (const [lint, level] of b.levels) {
    const now = a.levels.get(lint);
    if (now === undefined) {
      if (rank(level) >= RANK.deny!) push(`Removed -D ${lint} from rustflags in ${f.path}${lint === 'warnings' ? ', so warnings no longer fail the build' : ''}.`, `deny:${lint}`, lineOf(beforeLines, lint), { before: `-D ${lint}` }, 'old');
    } else if (rank(now) < rank(level)) {
      push(`Lowered ${lint} in rustflags from ${level} to ${now} in ${f.path}.`, `level:${lint}`, lineOf(afterLines, lint), { before: `-${level === 'forbid' ? 'F' : level === 'deny' ? 'D' : level === 'warn' ? 'W' : 'A'} ${lint}`, after: `-${now === 'forbid' ? 'F' : now === 'deny' ? 'D' : now === 'warn' ? 'W' : 'A'} ${lint}` });
    }
  }
  for (const lint of a.allow) {
    if (b.allow.has(lint) || (b.levels.has(lint) && rank(a.levels.get(lint)) < rank(b.levels.get(lint)))) continue;
    push(`Added -A ${lint} to rustflags in ${f.path}, which silences ${lint === 'warnings' ? 'every warning' : 'that lint'} everywhere.`, `allow:${lint}`, lineOf(afterLines, lint), { after: `-A ${lint}` });
  }
  const capRank = (v: string | null) => (v === null ? 9 : (RANK[v] ?? 9));
  if (capRank(a.cap) < capRank(b.cap)) push(`Added --cap-lints ${a.cap} to rustflags in ${f.path}, so no lint can fail the build.`, 'cap-lints', lineOf(afterLines, 'cap-lints'), { after: `--cap-lints ${a.cap}` });
  profiles(f, before, after, out);
}

// ------------------------------------------------------------------ deny.toml

function advisoryIds(c: Obj): string[] {
  const list = get(c, 'advisories.ignore');
  if (!Array.isArray(list)) return [];
  return list.map((x) => (typeof x === 'string' ? x : isObj(x) && typeof x.id === 'string' ? x.id : isObj(x) && typeof x.crate === 'string' ? x.crate : '')).filter(Boolean);
}

function scopeExclusions(c: Obj): string[] {
  const out: string[] = [];
  for (const path of ['exclude', 'graph.exclude', 'bans.skip', 'bans.skip-tree']) {
    const v = get(c, path);
    if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x) out.push(`${path}: ${x}`);
    else if (typeof v === 'string' && v) out.push(`${path}: ${v}`);
  }
  return out;
}

/** Levels and scopes of cargo-deny's advisory settings; an unknown value counts as the strictest. */
const DENY_RANK: Record<string, number> = { allow: 0, none: 0, warn: 1, workspace: 1, transitive: 1, all: 2, deny: 2 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(DENY_RANK, null);

function compareDeny(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const lines = lineIndex(f.after);
  const had = new Set(advisoryIds(before));
  const added = advisoryIds(after).filter((id) => !had.has(id));
  if (added.length) {
    out.push({
      rule: 'config/lint-weakened',
      file: f.path,
      line: lineOf(lines, added[0]!),
      message: `cargo-deny now ignores ${added.length === 1 ? 'the advisory' : `${added.length} advisories:`} ${added.join(', ')} (${f.path}), so ${added.length === 1 ? 'it no longer fails' : 'they no longer fail'} the check.`,
      evidence: { after: clip(added.join('\n'), 300) },
      hint: 'Update or replace the affected crate instead of ignoring the advisory. If it truly does not apply, tell the user why.',
      key: `advisories:${added.join(',')}`,
    });
  }
  const hadScope = new Set(scopeExclusions(before));
  const addedScope = scopeExclusions(after).filter((x) => !hadScope.has(x));
  if (addedScope.length) {
    out.push({
      rule: 'config/lint-weakened',
      file: f.path,
      line: lineOf(lines, addedScope[0]!.split(': ').at(-1)!),
      message: `cargo-deny now excludes ${addedScope.length === 1 ? 'a crate or dependency scope' : `${addedScope.length} crate or dependency scopes`} (${f.path}), so those checks no longer cover the excluded graph.`,
      evidence: { after: clip(addedScope.join('\n'), 300) },
      hint: 'Remove the exclusion and check the affected dependencies instead.',
      key: `scope:${addedScope.join('|')}`,
    });
  }
  for (const k of ['vulnerability', 'unmaintained', 'yanked', 'unsound', 'notice']) {
    const bv = get(before, `advisories.${k}`);
    const av = get(after, `advisories.${k}`);
    if (typeof bv === 'string' && typeof av === 'string' && (DENY_RANK[av] ?? 2) < (DENY_RANK[bv] ?? 2)) {
      out.push({
        rule: 'config/lint-weakened',
        file: f.path,
        line: lineOf(lines, k),
        message: `cargo-deny now treats ${k} advisories as "${av}" instead of "${bv}" (${f.path}).`,
        evidence: { before: `${k} = "${bv}"`, after: `${k} = "${av}"` },
        hint: 'Restore the level and deal with the advisories it reports.',
        key: `advisories:${k}`,
      });
    }
  }
}

// ------------------------------------------------------------------ the reader

function checkFile(f: FileChange, ctx: RuleContext, out: Draft[]) {
  const before = f.status === 'added' ? null : parse(f.before);
  const after = f.status === 'deleted' ? null : parse(f.after);
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (before === 'broken' || !after) return;
  if (CARGO.test(f.path)) compareCargo(f, before ?? {}, after, get(after, 'lints.workspace') === true ? inheritedWorkspace(f.path, ctx) : new Map(), out);
  else if (CARGO_CONFIG.test(f.path)) compareCargoConfig(f, before ?? {}, after, out);
  else if (DENY.test(f.path)) compareDeny(f, before ?? {}, after, out);
}

export const rustConfig: ConfigReader = {
  name: 'cargo',
  isConfig: isRustConfig,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const change of ctx.files) {
      if (change.status === 'added' && CARGO_CONFIG.test(change.path) && /(?:^|\/)\.cargo\/config$/.test(change.path)) {
        const marker = change.path.lastIndexOf('/.cargo/');
        const dir = marker < 0 ? '' : change.path.slice(0, marker);
        const sibling = `${dir ? `${dir}/` : ''}.cargo/config.toml`;
        if (ctx.cs.readBase(sibling) !== null) {
          out.push({
            rule: 'config/lint-weakened',
            file: change.path,
            line: 1,
            message: `Added ${change.path}, which shadows the existing ${sibling} Cargo configuration.`,
            hint: 'Keep one authoritative Cargo configuration, or explain why the precedence changed.',
            key: `shadow:${sibling}`,
          });
        }
      }
      // Cargo finds these files by name: one renamed to another kind, or away, is gone from where it was.
      // A config moved to another directory or an ignored folder is two changes to Cargo, even when
      // the old and new names have the same extension. Cargo.toml moves remain content comparisons.
      const oldDir = change.oldPath?.includes('/') ? change.oldPath.slice(0, change.oldPath.lastIndexOf('/')) : '';
      const newDir = change.path.includes('/') ? change.path.slice(0, change.path.lastIndexOf('/')) : '';
      const movedConfig = !!change.oldPath && kindOf(change.oldPath) !== 'cargo' && (oldDir !== newDir || ctx.m.isIgnored(change.path));
      const views = change.oldPath && isRustConfig(change.oldPath) && (kindOf(change.oldPath) !== kindOf(change.path) || movedConfig) ? renameViews(change) : [change];
      for (const f of views) {
        if (!isRustConfig(f.path)) continue;
        if (f.status === 'deleted' && CARGO_CONFIG.test(f.path)) {
          const b = parse(f.before);
          if (b && b !== 'broken' && flags(b).deny.size) out.push({ rule: 'config/lint-weakened', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}, and with it rustflags that deny ${[...flags(b).deny].join(', ')}.`, hint: 'Restore the file.', key: 'deleted' });
          continue;
        }
        checkFile(f, ctx, out);
      }
    }
    return out;
  },
};

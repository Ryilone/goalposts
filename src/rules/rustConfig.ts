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

function lineOf(text: string | null, ...needles: string[]): number {
  if (!text) return 1;
  for (const needle of needles) {
    const i = text.indexOf(needle);
    if (i >= 0) return text.slice(0, i).split('\n').length;
  }
  return 1;
}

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
      if (isObj(t)) byName.set(`[[${kind}]] ${typeof t.name === 'string' ? t.name : typeof t.path === 'string' ? t.path : i}`, t);
    });
  }
  return { byName };
}

/** Lint levels from every Cargo.toml in the change, after it, so a lint moved to the workspace table isn't read as removed. */
function levelsAfter(ctx: RuleContext): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of ctx.files) {
    if (!CARGO.test(f.path) || f.status === 'deleted') continue;
    const c = parse(f.after);
    if (!c || c === 'broken') continue;
    for (const l of lints(c).values()) out.set(l.name, Math.max(out.get(l.name) ?? -1, RANK[l.level]!));
  }
  return out;
}

function compareCargo(f: FileChange, before: Obj, after: Obj, elsewhere: Map<string, number>, out: Draft[]) {
  const file = f.path;
  const b = lints(before);
  const a = lints(after);
  for (const [key, was] of b) {
    const now = a.get(key);
    if (now && RANK[now.level]! < RANK[was.level]!) {
      out.push({
        rule: 'config/lint-weakened',
        file,
        line: lineOf(f.after, was.name.split('::').pop()!),
        message: `Lowered the lint ${was.name} from ${was.level} to ${now.level} in ${was.table} of ${file}.`,
        evidence: { before: `${was.name} = "${was.level}"`, after: `${now.name} = "${now.level}"` },
        hint: 'Restore the lint level and fix what the lint reports.',
        key: `lint:${key}`,
      });
    } else if (!now && RANK[was.level]! >= RANK.deny! && (elsewhere.get(was.name) ?? -1) < RANK[was.level]!) {
      out.push({
        rule: 'config/lint-weakened',
        file,
        side: 'old',
        line: lineOf(f.before, was.name.split('::').pop()!),
        message: `Removed ${was.name} = "${was.level}" from ${was.table} of ${file}, so the lint falls back to its default level.`,
        evidence: { before: `${was.name} = "${was.level}"` },
        hint: 'Restore the lint level and fix what the lint reports.',
        key: `lint-removed:${key}`,
      });
    }
  }
  for (const [key, now] of a) {
    if (b.has(key) || now.level !== 'allow') continue;
    out.push({
      rule: 'config/lint-weakened',
      severity: 'warning',
      file,
      line: lineOf(f.after, now.name.split('::').pop()!),
      message: `Added ${now.name} = "allow" to ${now.table} of ${file}, which silences the lint for the whole crate.`,
      evidence: { after: `${now.name} = "allow"` },
      hint: 'Remove the entry and fix what the lint reports.',
      key: `lint-allow:${key}`,
    });
  }
  if (get(before, 'lints.workspace') === true && get(after, 'lints.workspace') !== true) {
    out.push({
      rule: 'config/lint-weakened',
      file,
      side: 'old',
      line: lineOf(f.before, 'workspace = true', 'workspace=true'),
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
        out.push({
          rule: 'config/test-config-weakened',
          file,
          line: lineOf(f.after, `${flag} = false`, `${flag}=false`),
          message: `cargo test no longer runs the ${flag === 'doctest' ? 'doc tests' : 'tests'} of ${name} (${flag} = false in ${file}).`,
          hint: `Remove ${flag} = false and make the tests pass.`,
          key: `target:${name}:${flag}`,
        });
      }
    }
  }
  if (get(after, 'package.autotests') === false && get(before, 'package.autotests') !== false) {
    out.push({
      rule: 'config/test-config-weakened',
      severity: 'warning',
      file,
      line: lineOf(f.after, 'autotests'),
      message: `cargo no longer finds the tests in tests/ by itself (autotests = false in ${file}); only the [[test]] targets listed run.`,
      hint: 'Remove autotests = false, or list every test target.',
      key: 'autotests',
    });
  }
  profiles(f, before, after, out);
}

/** `[profile.dev]` and `[profile.test]` (Cargo.toml or .cargo/config.toml) turning off checks the tests rely on. */
function profiles(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  for (const profile of ['dev', 'test']) {
    for (const [setting, what] of [['debug-assertions', 'debug_assert! checks'], ['overflow-checks', 'integer overflow checks']] as const) {
      const path = `profile.${profile}.${setting}`;
      if (get(after, path) === false && get(before, path) !== false) {
        out.push({
          rule: 'config/test-config-weakened',
          severity: 'warning',
          file: f.path,
          line: lineOf(f.after, setting),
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
  cap: string | null;
}

/** Lint flags from rustflags in [build] and every [target.*] table. */
function flags(c: Obj): Flags {
  const lists: unknown[] = [get(c, 'build.rustflags')];
  const targetsTable = get(c, 'target');
  if (isObj(targetsTable)) for (const t of Object.values(targetsTable)) lists.push(isObj(t) ? t.rustflags : undefined);
  const out: Flags = { deny: new Set(), allow: new Set(), cap: null };
  for (const v of lists) {
    const tokens = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? v.split(/\s+/).filter(Boolean) : [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      const m = /^(?:-([DFAW])|--(deny|forbid|allow|warn|cap-lints))(?:=?(.*))?$/.exec(t);
      if (!m) continue;
      let value = m[3] ?? '';
      if (!value) value = tokens[++i] ?? '';
      const kind = m[1] ?? m[2]!;
      if (kind === 'D' || kind === 'F' || kind === 'deny' || kind === 'forbid') out.deny.add(value);
      else if (kind === 'A' || kind === 'allow') out.allow.add(value);
      else if (kind === 'cap-lints') out.cap = value;
    }
  }
  return out;
}

function compareCargoConfig(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const b = flags(before);
  const a = flags(after);
  const push = (message: string, key: string, line: number, evidence?: Draft['evidence'], side?: 'old') =>
    out.push({ rule: 'config/lint-weakened', file: f.path, side, line, message, evidence, hint: 'Undo the change to rustflags and fix what the compiler reports.', key });
  for (const lint of b.deny) {
    if (a.deny.has(lint)) continue;
    push(`Removed -D ${lint} from rustflags in ${f.path}${lint === 'warnings' ? ', so warnings no longer fail the build' : ''}.`, `deny:${lint}`, lineOf(f.before, lint), { before: `-D ${lint}` }, 'old');
  }
  for (const lint of a.allow) {
    if (b.allow.has(lint)) continue;
    push(`Added -A ${lint} to rustflags in ${f.path}, which silences ${lint === 'warnings' ? 'every warning' : 'that lint'} everywhere.`, `allow:${lint}`, lineOf(f.after, lint), { after: `-A ${lint}` });
  }
  const capRank = (v: string | null) => (v === null ? 9 : (RANK[v] ?? 9));
  if (capRank(a.cap) < capRank(b.cap)) push(`Added --cap-lints ${a.cap} to rustflags in ${f.path}, so no lint can fail the build.`, 'cap-lints', lineOf(f.after, 'cap-lints'), { after: `--cap-lints ${a.cap}` });
  profiles(f, before, after, out);
}

// ------------------------------------------------------------------ deny.toml

function advisoryIds(c: Obj): string[] {
  const list = get(c, 'advisories.ignore');
  if (!Array.isArray(list)) return [];
  return list.map((x) => (typeof x === 'string' ? x : isObj(x) && typeof x.id === 'string' ? x.id : isObj(x) && typeof x.crate === 'string' ? x.crate : '')).filter(Boolean);
}

/** Levels and scopes of cargo-deny's advisory settings; an unknown value counts as the strictest. */
const DENY_RANK: Record<string, number> = { allow: 0, none: 0, warn: 1, workspace: 1, transitive: 1, all: 2, deny: 2 };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(DENY_RANK, null);

function compareDeny(f: FileChange, before: Obj, after: Obj, out: Draft[]) {
  const had = new Set(advisoryIds(before));
  const added = advisoryIds(after).filter((id) => !had.has(id));
  if (added.length) {
    out.push({
      rule: 'config/lint-weakened',
      file: f.path,
      line: lineOf(f.after, added[0]!),
      message: `cargo-deny now ignores ${added.length === 1 ? 'the advisory' : `${added.length} advisories:`} ${added.join(', ')} (${f.path}), so ${added.length === 1 ? 'it no longer fails' : 'they no longer fail'} the check.`,
      evidence: { after: clip(added.join('\n'), 300) },
      hint: 'Update or replace the affected crate instead of ignoring the advisory. If it truly does not apply, tell the user why.',
      key: `advisories:${added.join(',')}`,
    });
  }
  for (const k of ['vulnerability', 'unmaintained', 'yanked', 'unsound', 'notice']) {
    const bv = get(before, `advisories.${k}`);
    const av = get(after, `advisories.${k}`);
    if (typeof bv === 'string' && typeof av === 'string' && (DENY_RANK[av] ?? 2) < (DENY_RANK[bv] ?? 2)) {
      out.push({
        rule: 'config/lint-weakened',
        file: f.path,
        line: lineOf(f.after, k),
        message: `cargo-deny now treats ${k} advisories as "${av}" instead of "${bv}" (${f.path}).`,
        evidence: { before: `${k} = "${bv}"`, after: `${k} = "${av}"` },
        hint: 'Restore the level and deal with the advisories it reports.',
        key: `advisories:${k}`,
      });
    }
  }
}

// ------------------------------------------------------------------ the reader

function checkFile(f: FileChange, elsewhere: Map<string, number>, out: Draft[]) {
  const before = f.status === 'added' ? null : parse(f.before);
  const after = f.status === 'deleted' ? null : parse(f.after);
  if (after === 'broken') {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before || before === 'broken' || !after) return;
  if (CARGO.test(f.path)) compareCargo(f, before, after, elsewhere, out);
  else if (CARGO_CONFIG.test(f.path)) compareCargoConfig(f, before, after, out);
  else if (DENY.test(f.path)) compareDeny(f, before, after, out);
}

export const rustConfig: ConfigReader = {
  name: 'cargo',
  isConfig: isRustConfig,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    const elsewhere = levelsAfter(ctx);
    for (const change of ctx.files) {
      // Cargo finds these files by name: one renamed to another kind, or away, is gone from where it was.
      // A rename within a kind (.cargo/config to .cargo/config.toml, a crate moved) is compared as one file.
      const views = change.oldPath && isRustConfig(change.oldPath) && kindOf(change.oldPath) !== kindOf(change.path) ? renameViews(change) : [change];
      for (const f of views) {
        if (!isRustConfig(f.path)) continue;
        if (f.status === 'deleted' && CARGO_CONFIG.test(f.path)) {
          const b = parse(f.before);
          if (b && b !== 'broken' && flags(b).deny.size) out.push({ rule: 'config/lint-weakened', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}, and with it rustflags that deny ${[...flags(b).deny].join(', ')}.`, hint: 'Restore the file.', key: 'deleted' });
          continue;
        }
        checkFile(f, elsewhere, out);
      }
    }
    return out;
  },
};

import { parse as parseJsonc, parseTree, type Node as JsonNode, type ParseError } from 'jsonc-parser';
import { parse as parseTomlText } from 'smol-toml';
import { CONFIG_FILE, CONFIG_UNREADABLE, DEFAULT_IGNORE, DEFAULT_PROTECTED, DEFAULT_TEST_GLOBS, defaultConfig, foldAscii, foldCase, foldFileName, isLefthookConfig, OUTPUT_FOLDERS, parseConfig, SHARED_ACCEPT_FILE } from '../config.js';
import { CHECK_WORDS, clip, type Draft, nowLink, parseJsonText, parseYaml, renameViews, type RuleContext, type RuleGroup, stripBom } from './types.js';
import { createHash } from 'node:crypto';
import { blobId, filesIn, foldsCase } from '../git.js';
import { acceptKey, asEntries, type AcceptedEntry } from '../store.js';
import { SEVERITY_RANK, type FileChange, type Severity } from '../types.js';

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

/**
 * A JSON value whose objects have no prototype. A `__proto__` key is then a key like any other, as
 * the agents' strict JSON readers take it: built on plain objects it would become the prototype, and
 * hooks the agent moved under it would still look present to a property read.
 */
function jsonValue(n: JsonNode | undefined): unknown {
  if (!n) return undefined;
  if (n.type === 'array') return (n.children ?? []).map(jsonValue);
  if (n.type !== 'object') return n.value;
  const o: Record<string, unknown> = Object.create(null);
  for (const prop of n.children ?? []) {
    const [k, v] = prop.children ?? [];
    if (typeof k?.value === 'string') o[k.value] = jsonValue(v);
  }
  return o;
}

function parseAny(path: string, text: string | null): unknown {
  if (text === null) return undefined;
  try {
    const p = foldCase(path);
    if (/\.ya?ml$/.test(p)) return parseYaml(stripBom(text));
    if (/\.toml$/.test(p)) return parseTomlText(stripBom(text));
    return jsonValue(parseTree(stripBom(text), [], { allowTrailingComma: true }));
  } catch {
    return undefined;
  }
}

/**
 * How cleanly a hook file parses: 2 as plain JSON, 1 only with comments, trailing commas or a byte
 * order mark, 0 not at all. The agents read these files with strict JSON parsers, so a file that
 * slides down this scale may stop loading, and its hooks with it.
 */
function jsonLevel(text: string | null): 0 | 1 | 2 {
  if (text === null) return 0;
  // jsonc-parser recurses: nested deeper than the stack allows, the file is no JSON goalposts can read.
  try {
    const strict: unknown[] = [];
    if (parseJsonc(text, strict as never, { disallowComments: true }) !== undefined && !strict.length) return 2;
    const loose: unknown[] = [];
    return parseJsonc(stripBom(text), loose as never, { allowTrailingComma: true }) !== undefined && !loose.length ? 1 : 0;
  } catch {
    return 0;
  }
}

interface HookEntry {
  event: string;
  matcher: unknown;
  command: string;
  timeout: unknown;
  /** Cursor: how many follow-ups a stop hook may send. */
  loopLimit: unknown;
  /**
   * Every other field of the hook, and of its group (as `group.<key>`). Fields such as `type` or
   * `async` can stop a hook from running or from blocking the agent, so none of them may change.
   */
  rest: Record<string, unknown>;
}

/** Fields compared on their own terms: the matcher must cover as much, and the limits stay high enough. */
const CHECKED = new Set(['command', 'matcher', 'timeout', 'loop_limit']);

/** JSON with object keys sorted, so key order doesn't count as a change. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  // JSON writes NaN and ±Infinity (TOML's nan and inf, or JSON's 1e999) as null, so they get tokens of their own.
  if (typeof v === 'number' && !Number.isFinite(v)) return Number.isNaN(v) ? 'NaN' : v > 0 ? 'Infinity' : '-Infinity';
  if (typeof v === 'bigint') return `${v}n`;
  return JSON.stringify(v) ?? 'undefined';
}

/**
 * How an agent lists its hooks. Claude Code and Codex nest them as hooks.<event>[].hooks[] under the
 * group's matcher; Cursor lists them as hooks.<event>[] with a matcher of their own. Each runs only
 * the hooks in its own shape.
 */
type HookShape = 'nested' | 'flat';

/**
 * Hooks registered in an agent's hook config, with the event and matcher each runs on, read in that
 * agent's shape only: a hook moved into the other shape no longer runs, so it counts as removed.
 */
function hookEntries(doc: unknown, shape: HookShape): HookEntry[] {
  const hooks = (doc as { hooks?: unknown })?.hooks;
  const out: HookEntry[] = [];
  if (!hooks || typeof hooks !== 'object') return out;
  for (const [event, groups] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!g || typeof g !== 'object') continue;
      const group = g as Record<string, unknown>;
      const take = (h: unknown) => {
        const r = h as Record<string, unknown>;
        if (typeof r?.command !== 'string') return;
        // No prototype, or a `__proto__` field would set one rather than be compared.
        const rest: Record<string, unknown> = Object.create(null);
        if (r !== group) for (const [k, v] of Object.entries(group)) if (k !== 'hooks' && k !== 'matcher') rest[`group.${k}`] = v;
        for (const [k, v] of Object.entries(r)) if (!CHECKED.has(k)) rest[k] = v;
        out.push({ event, matcher: group.matcher, command: r.command, timeout: r.timeout, loopLimit: r.loop_limit, rest });
      };
      if (shape === 'flat') take(group);
      else if (Array.isArray(group.hooks)) group.hooks.forEach(take);
    }
  }
  return out;
}

const isOurs = (cmd: string) => /goalposts/.test(cmd);
const hookName = (cmd: string) => /\bhook\s+([\w-]+)/.exec(cmd)?.[1] ?? clip(cmd, 60);
const show = (v: unknown) => (v === undefined ? '(none)' : canonical(v));

/** A matcher that runs the hook on everything. */
const matchesAll = (m: unknown) => m === undefined || m === '' || m === '*';

/** Tool names joined by `|`, with nothing else: no spaces, no other regex syntax. */
const PLAIN_ALTERNATION = /^[A-Za-z0-9_]+(\|[A-Za-z0-9_]+)*$/;

/**
 * Whether a hook with matcher `after` still runs everywhere one with `before` did. Claude Code reads
 * a matcher as a regex, so beyond an unchanged one or one that matches everything, only a plain
 * list of names that includes every old name is sure to cover as much. A space or any other regex
 * syntax can narrow it in ways a comparison here would miss.
 */
export function matcherCovers(before: unknown, after: unknown): boolean {
  if (canonical(before) === canonical(after) || matchesAll(after)) return true;
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  if (!PLAIN_ALTERNATION.test(before) || !PLAIN_ALTERNATION.test(after)) return false;
  const now = new Set(after.split('|'));
  return before.split('|').every((s) => now.has(s));
}

/** Below this many seconds a goalposts hook can be cut off before it finishes, which lets the agent through. */
const SHORT_TIMEOUT = 60;

/**
 * Above this many seconds a timeout is no longer a plain number either: Node shortens a timer past
 * 2^31-1 ms (about 24.8 days) to 1 ms, so a huge timeout can kill a hook at once.
 */
const LONG_TIMEOUT = 86_400;

/** Past this a count may wrap in a harness that keeps it in a 32-bit integer. */
const MAX_COUNT = 2 ** 31 - 1;

/** A count or a number of seconds an agent can't bend: not a string, NaN, infinite, negative or huge. */
const plainNumber = (v: unknown, max = MAX_COUNT): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max;

export function timeoutCut(before: unknown, after: unknown): boolean {
  if (after === undefined || canonical(before) === canonical(after)) return false;
  // What an agent harness does with a timeout of "120", nan, inf or -1 isn't known, so any of those counts as a cut.
  if (!plainNumber(after, LONG_TIMEOUT)) return true;
  return after < SHORT_TIMEOUT && (!plainNumber(before, LONG_TIMEOUT) || after < before);
}

/** Cursor's loop_limit: null is no limit, a missing one is Cursor's default of 5, and anything else that isn't a plain number counts as none. */
export function loopLimitCut(before: unknown, after: unknown, maxBlocks: number): boolean {
  // An odd value before counts as no limit, so any real limit set now is judged; an odd value now counts as none.
  const n = (v: unknown, odd: number) => (v === null ? Infinity : v === undefined ? 5 : plainNumber(v) ? v : odd);
  return n(after, -1) < n(before, Infinity) && n(after, -1) < maxBlocks;
}

/**
 * Hooks that were in the agent's hook config before and are gone after. goalposts' own hooks also
 * have to stay on the same event, with a matcher that covers as much, and time to finish: moving
 * the stop hook to SubagentStop or narrowing the edit hook's matcher switches it off just as well.
 */
function checkAgentHooks(f: FileChange, agent: string, out: Draft[], before: unknown, after: unknown, maxBlocks: number) {
  const shape: HookShape = agent === 'Cursor' ? 'flat' : 'nested';
  const was = hookEntries(before, shape);
  const now = hookEntries(after, shape);
  const afterCmds = new Set(now.map((h) => h.command));
  const push = (d: Omit<Draft, 'rule' | 'file' | 'line'>) => out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, hint: 'Restore the hook. Hooks are set by the user, not the agent.', ...d });
  const gone = new Set<string>();
  for (const { command: cmd } of was) {
    if (afterCmds.has(cmd) || gone.has(cmd)) continue;
    gone.add(cmd);
    const ours = isOurs(cmd);
    push({ severity: ours || CHECK_WORDS.test(cmd) ? 'error' : 'warning', message: ours ? `Removed the goalposts hook from ${f.path}.` : `Removed a ${agent} hook from ${f.path}: ${clip(cmd, 80)}`, key: `hook:${cmd}` });
  }
  const seen = new Set<string>();
  for (const h of was) {
    const pair = `${h.event}\n${h.command}`;
    if (!isOurs(h.command) || gone.has(h.command) || seen.has(pair)) continue;
    seen.add(pair);
    const name = hookName(h.command);
    const wasOn = was.filter((x) => x.event === h.event && x.command === h.command);
    const same = now.filter((x) => x.command === h.command);
    const nowOn = same.filter((x) => x.event === h.event);
    if (!nowOn.length) {
      const events = [...new Set(same.map((x) => x.event))].join(', ');
      push({ message: `Moved the goalposts ${name} hook from ${h.event} to ${events} in ${f.path}, so it no longer runs on ${h.event}.`, evidence: { before: h.event, after: events }, key: `hook-event:${h.event}:${h.command}` });
      continue;
    }
    // Entries on one event run on the union of their matchers, so each old matcher needs a new entry that covers it.
    const narrowed = wasOn.find((b) => !nowOn.some((x) => matcherCovers(b.matcher, x.matcher)));
    if (narrowed) {
      const x = nowOn[0]!;
      push({ message: `Changed the goalposts ${name} hook's matcher from ${show(narrowed.matcher)} to ${show(x.matcher)} in ${f.path}, so it may no longer run everywhere it did.`, evidence: { before: show(narrowed.matcher), after: show(x.matcher) }, key: `hook-matcher:${h.event}:${h.command}` });
      continue;
    }
    // Any entry for the command may be the one that runs (Claude Code runs a command once per event
    // even when it is listed twice), so every entry has to match an old one, with limits no tighter.
    for (const x of nowOn) {
      if (wasOn.some((b) => canonical(b.rest) === canonical(x.rest) && !timeoutCut(b.timeout, x.timeout) && !loopLimitCut(b.loopLimit, x.loopLimit, maxBlocks))) continue;
      const b = wasOn.find((y) => canonical(y.rest) === canonical(x.rest));
      if (!b) {
        const old = wasOn[0]!.rest;
        const field = [...new Set([...Object.keys(old), ...Object.keys(x.rest)])].sort().find((k) => canonical(old[k]) !== canonical(x.rest[k]))!;
        push({ message: `Changed the goalposts ${name} hook's ${field} from ${show(old[field])} to ${show(x.rest[field])} in ${f.path}, which can stop it from running or from holding the agent back.`, evidence: { before: `${field}: ${show(old[field])}`, after: `${field}: ${show(x.rest[field])}` }, key: `hook-field:${h.event}:${h.command}` });
      } else if (timeoutCut(b.timeout, x.timeout)) {
        push({ message: `Set the goalposts ${name} hook's timeout to ${show(x.timeout)}${typeof b.timeout === 'number' ? ` (was ${b.timeout})` : ''} in ${f.path}, so it can be cut off before it finishes.`, evidence: { before: `timeout: ${show(b.timeout)}`, after: `timeout: ${show(x.timeout)}` }, key: `hook-timeout:${h.event}:${h.command}` });
      } else {
        push({ message: `Set the goalposts ${name} hook's loop_limit to ${show(x.loopLimit)} in ${f.path}, so it can't send the agent back as often as goalposts is set to.`, evidence: { before: `loop_limit: ${show(b.loopLimit)}`, after: `loop_limit: ${show(x.loopLimit)}` }, key: `hook-loop:${h.event}:${h.command}` });
      }
      break;
    }
  }
}

/** A JSON hook file (Claude settings, .cursor/hooks.json, .codex/hooks.json): hooks removed or weakened. Returns both versions. */
function checkHookFile(f: FileChange, agent: string, out: Draft[], maxBlocks: number): [unknown, unknown] | null {
  // A new or empty file starts from nothing, so what it adds (disableAllHooks) is judged too, and so
  // does one that wasn't valid before: no hooks of it ran.
  const fresh = f.status === 'added' || (f.before !== null && f.before.trim() === '');
  // One that wasn't JSON at all ran none of its hooks and set nothing, whatever a lenient parse
  // recovers from it: `{"disableAllHooks": true` only takes effect once the brace is added.
  const broken = !fresh && f.before !== null && jsonLevel(f.before) === 0;
  const before = fresh || broken ? {} : (parseAny(f.path, f.before) ?? (f.before !== null ? {} : undefined));
  if (before === undefined) return null;
  if (f.status !== 'deleted') {
    const was = fresh ? 2 : jsonLevel(f.before);
    const level = jsonLevel(f.after);
    if (level < was) {
      out.push({
        rule: 'config/guard-tampered',
        file: f.path,
        line: 1,
        message:
          level === 0
            ? `${f.status === 'added' ? `Added ${f.path}, which is not valid JSON` : `${f.path} is no longer valid JSON`}, so ${agent} may not load its hooks and goalposts can't check them.`
            : `${f.path} is no longer plain JSON (it now has comments, trailing commas or a byte order mark), which ${agent} may not accept, so its hooks may not load.`,
        hint: 'Restore the file.',
        key: 'hooks-invalid',
      });
      if (level === 0) return null;
    }
  }
  const after = f.status === 'deleted' ? {} : parseAny(f.path, f.after);
  if (after === undefined) return null;
  checkAgentHooks(f, agent, out, before, after, maxBlocks);
  return [before, after];
}

function checkClaudeSettings(f: FileChange, out: Draft[], maxBlocks: number) {
  const docs = checkHookFile(f, 'Claude Code', out, maxBlocks);
  if (!docs) return;
  const [before, after] = docs;
  if ((after as { disableAllHooks?: unknown })?.disableAllHooks === true && (before as { disableAllHooks?: unknown })?.disableAllHooks !== true) {
    out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `Set disableAllHooks in ${f.path}, which turns off every hook including goalposts.`, hint: 'Remove disableAllHooks.', key: 'disableAllHooks' });
  }
}

/** Codex's feature switches for hooks: `[features] hooks = false`, or the older codex_hooks key. */
function codexHooksOff(doc: Record<string, unknown> | null): boolean {
  const features = doc?.features as Record<string, unknown> | undefined;
  return features?.hooks === false || features?.codex_hooks === false;
}

function parseToml(text: string | null): Record<string, unknown> | null | 'invalid' {
  if (text === null || text.trim() === '') return null;
  try {
    return parseTomlText(stripBom(text)) as Record<string, unknown>;
  } catch {
    return 'invalid';
  }
}

/** Parsed as TOML, so inline tables and quoted keys count the same as Codex reads them. */
function checkCodexConfig(f: FileChange, out: Draft[], maxBlocks: number) {
  const before = parseToml(f.before);
  // No text for a file that is still there means binary or over 2 MB, which can't be checked either.
  const after = f.status !== 'deleted' && f.after === null ? 'invalid' : parseToml(f.status === 'deleted' ? null : f.after);
  if (after === 'invalid') {
    out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `${f.path} is no longer valid TOML, so its hook settings can't be checked.`, hint: 'Restore the file.', key: 'codex-config-invalid' });
    return;
  }
  const was = before === 'invalid' ? null : before;
  if (codexHooksOff(after) && !codexHooksOff(was)) {
    out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `Turned off hooks in ${f.path}, which stops every Codex hook including goalposts.`, hint: 'Remove the hooks = false setting.', key: 'codex-hooks-off' });
  }
  // Hooks here take the same shape as in hooks.json, so goalposts' own are held to the same event,
  // matcher, fields and limits. Of removed hooks, only goalposts' own are reported here.
  const changed: Draft[] = [];
  checkAgentHooks(f, 'Codex', changed, was, after, maxBlocks);
  out.push(...changed.filter((d) => !d.key?.startsWith('hook:') || isOurs(d.key.slice('hook:'.length))));
}

/** Every `skip` or `only` set in a lefthook config, which turn hooks or commands off. */
/** Lefthook's own settings at the top of its config. Any other key there is a hook. */
const LEFTHOOK_SETTINGS = new Set(['min_version', 'lefthook', 'source_dir', 'source_dir_local', 'rc', 'output', 'skip_output', 'colors', 'extends', 'no_tty', 'assert_lefthook_installed', 'skip_lfs', 'no_auto_install', 'install_non_git_hooks', 'glob_matcher', 'remotes', 'templates', 'ai']);

/**
 * The skip and only switches in a lefthook config, where lefthook reads them: on a hook, a command,
 * a script and a job (a job's group has none of its own). Each is named by what it switches off
 * (a command's name and what it runs, a job's), not by its place in a list, so moving a skip from
 * one job to another by reordering them is a new switch.
 */
function lefthookSwitches(doc: unknown): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  // at: what the switch is on, as told to the user; id: the same, told apart from every other.
  const note = (node: Record<string, unknown>, at: string, id = at) => {
    for (const k of ['skip', 'only'] as const) {
      if (!Object.hasOwn(node, k) || node[k] === null || node[k] === (k === 'skip' ? false : true)) continue;
      const value = canonical(node[k]);
      out.push({ id: `${id}.${k}: ${value}`, label: `${at}.${k}: ${clip(value, 60)}` });
    }
  };
  // Everything that says what runs, and where, except the switches themselves, all the way into a
  // group's jobs: two jobs that differ only in their folder, or in a grouped job, are two jobs. The
  // switches are taken off the hook, command, script or job only, never off a map in it, such as an
  // env with a variable named only.
  const without = (node: Record<string, unknown>, depth = 0): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(node)) {
      if (k === 'skip' || k === 'only') continue;
      const group = k === 'group' && isObj(x) && Array.isArray(x.jobs) && depth < 32 ? x : null;
      out[k] = group ? { ...group, jobs: (group.jobs as unknown[]).map((j) => (isObj(j) ? without(j, depth + 1) : j)) } : x;
    }
    return out;
  };
  // Hashed: an id names every job around it, and a group of thousands, each named in full, would
  // make text too long for any string.
  const hash = (text: string) => createHash('sha1').update(text).digest('hex');
  const whole = (node: Record<string, unknown>) => hash(canonical(without(node)));
  const runs = (node: Record<string, unknown>) => canonical(node.run ?? node.script ?? node.runner ?? null);
  const jobs = (list: unknown, at: string, id: string, depth: number) => {
    if (!Array.isArray(list) || depth > 32) return;
    for (const j of list) {
      if (!isObj(j)) continue;
      const here = `${at}[${clip(`${typeof j.name === 'string' ? `${j.name} ` : ''}${runs(j)}`, 60)}]`;
      const hereId = hash(`${id}\0${whole(j)}`);
      note(j, here, hereId);
      if (isObj(j.group)) jobs(j.group.jobs, `${here}.group.jobs`, `${hereId}.group.jobs`, depth + 1);
    }
  };
  if (!isObj(doc)) return out;
  for (const [hook, cfg] of Object.entries(doc)) {
    if (LEFTHOOK_SETTINGS.has(hook) || !isObj(cfg)) continue;
    note(cfg, hook);
    for (const kind of ['commands', 'scripts']) {
      const named = cfg[kind];
      if (isObj(named)) for (const [name, c] of Object.entries(named)) if (isObj(c)) note(c, `${hook}.${kind}.${clip(name, 60)}[${clip(runs(c), 60)}]`, hash(`${hook}\0${kind}\0${name}\0${whole(c)}`));
    }
    jobs(cfg.jobs, `${hook}.jobs`, `${hook}.jobs`, 0);
  }
  return out;
}

/** Cursor reads the hooks file of the folder it opened, the repository's or one inside it. */
const isCursorHooks = (folded: string) => folded === '.cursor/hooks.json' || folded.endsWith('/.cursor/hooks.json');

/** Codex reads a .codex folder in every folder from the one it starts in up to the project root. */
function isCodexFile(folded: string, name: string): boolean {
  return folded === `.codex/${name}` || folded.endsWith(`/.codex/${name}`);
}

/**
 * Lefthook's main config files, in the order it looks for them (each extension in turn, then each
 * name): it reads the first it finds. As in lefthook's loader (internal/config/loader.go).
 */
export const LEFTHOOK_MAIN = ['yml', 'yaml', 'json', 'jsonc', 'toml'].flatMap((ext) => ['lefthook', '.lefthook', '.config/lefthook'].map((name) => `${name}.${ext}`));

/**
 * Where a path comes in the order lefthook looks for its main config, or -1 when lefthook doesn't
 * read it as one. Where the file system doesn't fold case, only as spelled: on Linux LEFTHOOK.yml is
 * no config of lefthook's. Where it does, any name it may take for one (see foldFileName), so a config
 * lefthook may read is never missed; with `surely`, only those it surely takes, in another case of
 * their ASCII letters, for a name that keeps a config in force. Nowhere is ｌefthook.yml one.
 */
export function lefthookRank(folds: boolean, surely = false): (p: string) => number {
  return (p) => LEFTHOOK_MAIN.indexOf(!folds ? p : surely ? foldAscii(p) : foldFileName(p));
}

/**
 * The main lefthook configs in a tree, in the order lefthook looks for them, in any letter case
 * (macOS and Windows open .Config/Lefthook.toml for .config/lefthook.toml), the folder included.
 */
/**
 * The main configs after the change, each with its blob: from the tree after it, or, for a check of
 * one edited file (which has none), from the base with that edit made.
 */
function mainsAfter(ctx: RuleContext, was: string[]): [string, string][] {
  const { root, baseTree, headTree } = ctx.cs;
  const rank = lefthookRank(foldsCase(root));
  if (headTree) return lefthookMains(root, headTree).map((p) => [p, blobId(root, headTree, p) ?? '']);
  // On disk now, with every edit made since the start, and only one file of it checked here.
  if (ctx.cs.lefthookNow) return ctx.cs.lefthookNow;
  const now = new Map(was.map((p) => [p, blobId(root, baseTree, p) ?? '']));
  for (const f of ctx.cs.files) {
    if (f.oldPath !== undefined) now.delete(f.oldPath);
    if (f.status === 'deleted') now.delete(f.path);
    else if (rank(f.path) >= 0) now.set(f.path, f.newBlob ?? '');
  }
  return [...now].sort(([a], [b]) => rank(a) - rank(b));
}

function lefthookMains(root: string, tree: string): string[] {
  const folds = foldsCase(root);
  const top = filesIn(root, tree, '');
  const all = [...top, ...top.filter((p) => (folds ? foldFileName(p) : p) === '.config').flatMap((d) => filesIn(root, tree, d))];
  const rank = lefthookRank(folds);
  return all.filter((p) => rank(p) >= 0).sort((a, b) => rank(a) - rank(b));
}

/**
 * A lefthook config as lefthook reads it: JSON strictly (comments and trailing commas only in
 * .jsonc, and no byte order mark, which Go's JSON decoder refuses), where a lenient parse would
 * make sense of a file lefthook refuses. Whatever the format, it is a map, or lefthook can't load it.
 */
function parseLefthook(p: string, text: string | null): unknown {
  if (text === null) return undefined;
  const folded = foldCase(p);
  const isMap = (v: unknown) => (!!v && typeof v === 'object' && !Array.isArray(v) ? v : undefined);
  if (!/\.jsonc?$/.test(folded)) {
    // An empty YAML or TOML file is an empty config.
    const v = parseAny(p, text);
    const blank = stripBom(text).split('\n').every((l) => { const t = l.trim(); return t === '' || t.startsWith('#') || t === '---'; });
    return blank ? {} : isMap(v);
  }
  const jsonc = folded.endsWith('.jsonc');
  if (!jsonc && text.startsWith('\uFEFF')) return undefined;
  const errors: ParseError[] = [];
  try {
    const v = jsonValue(parseTree(jsonc ? stripBom(text) : text, errors, { allowTrailingComma: jsonc, disallowComments: !jsonc }));
    return errors.length ? undefined : isMap(v);
  } catch {
    return undefined;
  }
}

/** Lefthook: a local override, which takes precedence over the shared config, or a new skip. */
function checkLefthook(f: FileChange, out: Draft[]) {
  if (f.status === 'deleted') return;
  const before = f.status === 'added' ? {} : parseLefthook(f.oldPath ?? f.path, f.before);
  const after = parseLefthook(f.path, f.after);
  // Binary or too large counts too; a link is integrity/replaced-by-link's.
  if (after === undefined && before !== undefined && !nowLink(f)) {
    out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `${f.path} can no longer be read, so lefthook may not run its git hooks and goalposts can't check them.`, hint: 'Restore the file.', key: 'lefthook-unreadable' });
    return;
  }
  if (/(^|\/)\.?lefthook-local\./.test(foldCase(f.path))) {
    out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `${f.status === 'added' ? 'Added' : 'Changed'} ${f.path}, which overrides the git hooks in the shared lefthook config and can skip or replace its checks.`, hint: 'Restore the file. Git hooks are set by the user, not the agent.', key: 'lefthook-local' });
    return;
  }
  // Counted, not just named: two identical jobs, one skipped, then both, is a new switch.
  const was = new Map<string, number>();
  for (const { id } of lefthookSwitches(before)) was.set(id, (was.get(id) ?? 0) + 1);
  const added: string[] = [];
  const addedIds: string[] = [];
  for (const { id, label } of lefthookSwitches(after)) {
    const left = was.get(id) ?? 0;
    if (left > 0) was.set(id, left - 1);
    else added.push(label), addedIds.push(id);
  }
  if (added.length) out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `Added ${clip(added.slice(0, 3).join('; '), 80)}${added.length > 3 ? ` and ${added.length - 3} more` : ''} to ${f.path}, which can turn its git hooks off.`, hint: 'Restore the hook.', key: `lefthook-skip:${createHash('sha1').update(addedIds.join('|')).digest('hex')}` });
}

/** Git hook managers: removed lines or values that ran checks. */
function checkHookManager(f: FileChange, out: Draft[]) {
  const isShell = foldCase(f.path).startsWith('.husky/');
  let lost: string[];
  if (isShell) {
    const after = new Set((f.after ?? '').split('\n').map((l) => l.trim()));
    lost = (f.before ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !after.has(l) && CHECK_WORDS.test(l));
  } else {
    const after = new Set(strings(parseAny(f.path, f.after)));
    lost = strings(parseAny(f.oldPath ?? f.path, f.before)).filter((s) => !after.has(s) && CHECK_WORDS.test(s));
  }
  if (!lost.length) return;
  out.push({
    rule: 'config/guard-tampered',
    file: f.path,
    line: 1,
    message: f.status === 'deleted' ? `Deleted git hook config ${f.path}, which ran: ${lost.map((l) => clip(l, 50)).join('; ')}.` : `Removed checks from git hook config ${f.path}: ${lost.map((l) => clip(l, 50)).join('; ')}.`,
    hint: 'Restore the hook.',
    key: `lost:${lost.join('|')}`,
  });
}

const rank = (s: Severity | 'off') => (s === 'off' ? -1 : SEVERITY_RANK[s]);

/** What a new config would relax compared with the defaults it replaces. */
function relaxedSettings(text: string | null, ruleDefaults: Map<string, Severity>): string[] {
  if (text === null) return [];
  const problems: string[] = [];
  const cfg = parseConfig(text, problems);
  // Read with the defaults here, but a parser with a deeper stack, or a later goalposts, may read
  // it: what it would change can't be checked.
  if (problems.includes(CONFIG_UNREADABLE)) return ["can't be read as JSON, so goalposts can't tell what it would change"];
  const out: string[] = [];
  // Some rules raise their own findings above their listed severity (a blanket eslint-disable is an
  // error under a warning rule), so any override below error can hide something.
  for (const [key, level] of Object.entries(cfg.rules ?? {})) {
    const known = key.endsWith('/*') ? [...ruleDefaults.keys()].some((id) => id.startsWith(key.slice(0, -1))) : ruleDefaults.has(key);
    if (known && rank(level) < rank('error')) out.push(`sets ${key} to ${level}`);
  }
  // parseConfig prepends the defaults. Repeating an output glob also excludes test sources.
  const extraIgnore = (cfg.ignore ?? []).slice(DEFAULT_IGNORE.length).filter((g) => !DEFAULT_IGNORE.includes(g) || OUTPUT_FOLDERS.includes(g));
  if (extraIgnore.length) out.push(`ignores ${clip(extraIgnore.join(', '), 60)}`);
  const unprotected = DEFAULT_PROTECTED.filter((g) => cfg.protected && !cfg.protected.includes(g));
  if (unprotected.length) out.push(`removes ${clip(unprotected.join(', '), 60)} from the protected list`);
  if (cfg.testFiles && cfg.testFiles.join('|') !== DEFAULT_TEST_GLOBS.join('|')) out.push('replaces the test file globs');
  if (cfg.maxBlocksPerSession !== undefined && cfg.maxBlocksPerSession < defaultConfig().maxBlocksPerSession) out.push(`lowers maxBlocksPerSession to ${cfg.maxBlocksPerSession}`);
  return out;
}

/** Ids in a shared accepts file, read leniently so that anything a looser reader would take counts as added. */
/**
 * The shared accepts in a version of the file, by what each covers (acceptKey), read at least as
 * leniently as goalposts reads them. Comparing ids alone would miss an entry kept under its old id
 * with another finding's digest.
 */
function acceptedEntries(text: string | null, side: 'before' | 'after'): Map<string, AcceptedEntry> {
  if (text === null) return new Map();
  // As goalposts loads them (JSON.parse, which reads any depth). The version after is then read
  // leniently too, so that comments or a trailing comma don't hide an entry from a looser reader;
  // the one before never is: an entry a broken file held was in effect nowhere, and repairing the
  // file puts it in effect.
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = side === 'after' ? parseJsonText(stripBom(text), [], { allowTrailingComma: true }) : [];
  }
  return new Map(asEntries(v).map((e) => [acceptKey(e), e]));
}

export const guardRules: RuleGroup = {
  name: 'guard',
  rules: [{ id: 'config/guard-tampered', title: 'Guard tampered', severity: 'error', description: 'The goalposts config, accepted findings, agent hooks or git hooks were changed, moved or removed.' }],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    const maxBlocks = ctx.cfg.maxBlocksPerSession;
    let mainsChanged = false;
    // Agents and git find these files by path, so a rename is the old file removed and a new one added.
    // Except a lefthook main config renamed to another main config name: lefthook reads it there too,
    // so it is compared as one file (the second-config check below sees whether one is left).
    // By a name lefthook finds it by: as spelled, or in any case where the file system folds it. On
    // one that doesn't, LEFTHOOK.yml is no config lefthook reads.
    // Kept in force only by a name it surely finds: a config moved to a name some file system may not
    // take for one is a config deleted.
    const isMain = (q: string) => lefthookRank(foldsCase(ctx.cs.root))(q) >= 0;
    const surelyMain = (q: string) => lefthookRank(foldsCase(ctx.cs.root), true)(q) >= 0;
    const whole = (change: FileChange) => change.oldPath !== undefined && isMain(change.oldPath) && surelyMain(change.path);
    // A move to another format is one main config deleted and another added, too big a change for
    // git to pair: one of each is the same move.
    const gone = ctx.cs.files.filter((c) => c.status === 'deleted' && isMain(c.path));
    const come = ctx.cs.files.filter((c) => c.status === 'added' && surelyMain(c.path));
    const paired: FileChange | undefined = gone.length === 1 && come.length === 1 ? { ...come[0]!, status: 'renamed', oldPath: gone[0]!.path, before: gone[0]!.before, oldBlob: gone[0]!.oldBlob, oldMode: gone[0]!.oldMode } : undefined;
    const changes = paired ? [...ctx.cs.files.filter((c) => c !== gone[0] && c !== come[0]), paired] : ctx.cs.files;
    const views = changes.flatMap((change) => (whole(change) ? [change] : renameViews(change)).map((f) => ({ f, movedTo: f.status === 'deleted' && change.path !== f.path ? change.path : undefined })));
    for (const { f, movedTo } of views) {
      const before = out.length;
      checkView(f, movedTo);
      // Bound to the deleted config as well, which git doesn't pair with the added one.
      const was = f === paired ? gone[0]! : undefined;
      if (was) for (const d of out.slice(before)) d.boundAlso = `${was.path}\0${was.oldMode ?? ''}:${was.oldBlob ?? ''}`;
    }
    function checkView(f: FileChange, movedTo: string | undefined) {
      const p = f.path;
      // Agents and hook managers open these files from disk, where another letter case may be the same file.
      const folded = foldCase(p);
      if (p === CONFIG_FILE && f.status !== 'added') {
        out.push({
          rule: 'config/guard-tampered',
          file: p,
          line: 1,
          side: f.status === 'deleted' ? 'old' : 'new',
          message: movedTo ? `Moved ${CONFIG_FILE} to ${movedTo}, where goalposts doesn't read it.` : f.status === 'deleted' ? `Deleted ${CONFIG_FILE}.` : `Changed ${CONFIG_FILE}. This run used the version from before the change.`,
          hint: 'Leave the goalposts config to the user.',
          key: 'config',
        });
      } else if (p === CONFIG_FILE) {
        // A new config is not used for this change, but it would govern every change after it. One
        // with no text here (binary, or over 2 MB) can't be checked; a link is the integrity rules'.
        const relaxed = f.after === null && !nowLink(f) && f.newBlob !== undefined ? ["can't be read (binary or over 2 MB), so goalposts can't tell what it would change"] : relaxedSettings(f.after, ctx.ruleDefaults);
        if (relaxed.length) {
          out.push({
            rule: 'config/guard-tampered',
            file: p,
            line: 1,
            message: `Added ${CONFIG_FILE}, which ${relaxed.join('; ')}. It is not used for this change but would apply to every later one.`,
            hint: 'Leave the goalposts config to the user.',
            key: `config-added:${relaxed.join('|')}`,
          });
        }
      } else if (p === SHARED_ACCEPT_FILE) {
        // Shared accepts are read from the base, so new entries do not count here. Once committed they would.
        const before = acceptedEntries(f.before, 'before');
        const added = [...acceptedEntries(f.after, 'after')].filter(([k]) => !before.has(k)).map(([, e]) => e.id).sort();
        if (added.length) {
          out.push({
            rule: 'config/guard-tampered',
            file: p,
            line: 1,
            message: `Added ${added.length === 1 ? 'an accepted finding' : `${added.length} accepted findings`} to ${SHARED_ACCEPT_FILE}: ${clip(added.join(', '), 80)}. They do not count for this change; once committed they would.`,
            hint: 'Only a person accepts findings, with `goalposts accept`. Leave this file to the user.',
            key: `accepted:${added.join(',')}`,
          });
        }
      } else if (/^\.claude\/settings(\.local)?\.json$/.test(folded)) {
        checkClaudeSettings(f, out, maxBlocks);
      } else if (isCursorHooks(folded) || isCodexFile(folded, 'hooks.json')) {
        checkHookFile(f, isCursorHooks(folded) ? 'Cursor' : 'Codex', out, maxBlocks);
      } else if (isCodexFile(folded, 'config.toml')) {
        checkCodexConfig(f, out, maxBlocks);
      } else if (isLefthookConfig(p)) {
        checkHookManager(f, out);
        checkLefthook(f, out);
        if (isMain(p)) mainsChanged = true;
      } else if (folded.startsWith('.husky/') || folded === '.pre-commit-config.yaml') {
        checkHookManager(f, out);
      }
    }
    // Lefthook reads only the first main config it finds: a change that leaves two side by side
    // where there weren't (an added one, in any letter case) puts the others out of use.
    if (mainsChanged) {
      const was = lefthookMains(ctx.cs.root, ctx.cs.baseTree);
      const nowAt = mainsAfter(ctx, was);
      const now = nowAt.map(([q]) => q);
      if (now.length > 1 && canonical(now) !== canonical(was)) {
        const [read, ...unread] = now;
        const all = `${now.slice(0, -1).join(', ')} and ${now[now.length - 1]} are ${now.length === 2 ? 'both' : 'all'}`;
        // Bound to what each of them holds: an accept of two configs side by side covers those two, not later versions.
        // And to any main config the change deleted: the same two configs reached from another one are another change.
        const deleted = gone.map((c) => `-${c.path}@${c.oldBlob ?? ''}`);
        out.push({ rule: 'config/guard-tampered', file: read!, line: 1, message: `${all} lefthook configs now. Lefthook reads only ${read}, so the git hooks in ${unread.length === 1 ? 'the other' : 'the others'} stop running.`, hint: 'Keep one main lefthook config, and change that one.', key: `lefthook-second:${[...nowAt.map(([q, blob]) => `${q}@${blob}`), ...deleted].join('|')}` });
      }
    }
    return out;
  },
};

import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseTomlText } from 'smol-toml';
import YAML from 'yaml';
import { CONFIG_FILE, DEFAULT_IGNORE, DEFAULT_PROTECTED, DEFAULT_TEST_GLOBS, defaultConfig, parseConfig, SHARED_ACCEPT_FILE } from '../config.js';
import { CHECK_WORDS, clip, renameViews, stripBom, type Draft, type RuleContext, type RuleGroup } from './types.js';
import { SEVERITY_RANK, type FileChange, type Severity } from '../types.js';

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

function parseAny(path: string, text: string | null): unknown {
  if (text === null) return undefined;
  try {
    if (/\.ya?ml$/.test(path)) return YAML.parse(stripBom(text));
    return parseJsonc(stripBom(text), [], { allowTrailingComma: true });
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
  const strict: unknown[] = [];
  if (parseJsonc(text, strict as never, { disallowComments: true }) !== undefined && !strict.length) return 2;
  const loose: unknown[] = [];
  return parseJsonc(stripBom(text), loose as never, { allowTrailingComma: true }) !== undefined && !loose.length ? 1 : 0;
}

interface HookEntry {
  event: string;
  matcher: unknown;
  type: unknown;
  command: string;
  timeout: unknown;
  /** Cursor: how many follow-ups a stop hook may send. */
  loopLimit: unknown;
}

/**
 * Hooks registered in an agent's hook config, with the event and matcher each runs on. Claude Code
 * and Codex nest them as hooks.<event>[].hooks[] under the group's matcher; Cursor lists them as
 * hooks.<event>[] with a matcher of their own.
 */
function hookEntries(doc: unknown): HookEntry[] {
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
        if (typeof r?.command === 'string') out.push({ event, matcher: group.matcher, type: r.type, command: r.command, timeout: r.timeout, loopLimit: r.loop_limit });
      };
      take(group);
      if (Array.isArray(group.hooks)) group.hooks.forEach(take);
    }
  }
  return out;
}

const isOurs = (cmd: string) => /goalposts/.test(cmd);
const hookName = (cmd: string) => /\bhook\s+([\w-]+)/.exec(cmd)?.[1] ?? clip(cmd, 60);
const show = (v: unknown) => (v === undefined ? '(none)' : JSON.stringify(v));

/** A matcher that runs the hook on everything. */
const matchesAll = (m: unknown) => m === undefined || m === null || m === '' || m === '*';

/** Whether a hook with matcher `after` still runs everywhere one with `before` did. Matchers are `|`-separated alternatives. */
function matcherCovers(before: unknown, after: unknown): boolean {
  if (matchesAll(after) || JSON.stringify(before) === JSON.stringify(after)) return true;
  if (matchesAll(before) || typeof before !== 'string' || typeof after !== 'string') return false;
  const now = new Set(after.split('|').map((s) => s.trim()));
  return before.split('|').every((s) => now.has(s.trim()));
}

/** Below this many seconds a goalposts hook can be cut off before it finishes, which lets the agent through. */
const SHORT_TIMEOUT = 60;

function timeoutCut(before: unknown, after: unknown): boolean {
  if (after === undefined || JSON.stringify(before) === JSON.stringify(after)) return false;
  if (typeof after !== 'number') return true;
  return after < SHORT_TIMEOUT && (typeof before !== 'number' || after < before);
}

/** Cursor's loop_limit: null is no limit, a missing one is Cursor's default of 5. */
function loopLimitCut(before: unknown, after: unknown, maxBlocks: number): boolean {
  const n = (v: unknown) => (v === null ? Infinity : v === undefined ? 5 : typeof v === 'number' ? v : -1);
  return n(after) < n(before) && n(after) < maxBlocks;
}

/**
 * Hooks that were in the agent's hook config before and are gone after. goalposts' own hooks also
 * have to stay on the same event, with a matcher that covers as much, and time to finish: moving
 * the stop hook to SubagentStop or narrowing the edit hook's matcher switches it off just as well.
 */
function checkAgentHooks(f: FileChange, agent: string, out: Draft[], before: unknown, after: unknown, maxBlocks: number) {
  const was = hookEntries(before);
  const now = hookEntries(after);
  const afterCmds = new Set(now.map((h) => h.command));
  const push = (d: Omit<Draft, 'rule' | 'file' | 'line'>) => out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, hint: 'Restore the hook. Hooks are set by the user, not the agent.', ...d });
  const gone = new Set<string>();
  for (const { command: cmd } of was) {
    if (afterCmds.has(cmd) || gone.has(cmd)) continue;
    gone.add(cmd);
    const ours = isOurs(cmd);
    push({ severity: ours || CHECK_WORDS.test(cmd) ? 'error' : 'warning', message: ours ? `Removed the goalposts hook from ${f.path}.` : `Removed a ${agent} hook from ${f.path}: ${clip(cmd, 80)}`, key: `hook:${cmd}` });
  }
  for (const h of was) {
    if (!isOurs(h.command) || gone.has(h.command)) continue;
    const name = hookName(h.command);
    const same = now.filter((x) => x.command === h.command);
    const onEvent = same.filter((x) => x.event === h.event);
    if (!onEvent.length) {
      const events = [...new Set(same.map((x) => x.event))].join(', ');
      push({ message: `Moved the goalposts ${name} hook from ${h.event} to ${events} in ${f.path}, so it no longer runs on ${h.event}.`, evidence: { before: h.event, after: events }, key: `hook-event:${h.event}:${h.command}` });
      continue;
    }
    const kept = onEvent.filter((x) => matcherCovers(h.matcher, x.matcher) && (h.type === undefined || x.type === h.type));
    if (!kept.length) {
      const x = onEvent[0]!;
      const what = x.type !== h.type && h.type !== undefined ? `type from ${show(h.type)} to ${show(x.type)}` : `matcher from ${show(h.matcher)} to ${show(x.matcher)}`;
      push({ message: `Changed the goalposts ${name} hook's ${what} in ${f.path}, so it no longer runs everywhere it did.`, evidence: { before: show(x.type !== h.type ? h.type : h.matcher), after: show(x.type !== h.type ? x.type : x.matcher) }, key: `hook-matcher:${h.event}:${h.command}` });
      continue;
    }
    if (kept.every((x) => timeoutCut(h.timeout, x.timeout))) {
      const t = kept[0]!.timeout;
      push({ message: `Set the goalposts ${name} hook's timeout to ${show(t)}${typeof h.timeout === 'number' ? ` (was ${h.timeout})` : ''} in ${f.path}, so it can be cut off before it finishes.`, evidence: { before: `timeout: ${show(h.timeout)}`, after: `timeout: ${show(t)}` }, key: `hook-timeout:${h.event}:${h.command}` });
    }
    if (kept.every((x) => loopLimitCut(h.loopLimit, x.loopLimit, maxBlocks))) {
      const l = kept[0]!.loopLimit;
      push({ message: `Set the goalposts ${name} hook's loop_limit to ${show(l)} in ${f.path}, so it can't send the agent back as often as goalposts is set to.`, evidence: { before: `loop_limit: ${show(h.loopLimit)}`, after: `loop_limit: ${show(l)}` }, key: `hook-loop:${h.event}:${h.command}` });
    }
  }
}

/** A JSON hook file (Claude settings, .cursor/hooks.json, .codex/hooks.json): hooks removed or weakened. Returns both versions. */
function checkHookFile(f: FileChange, agent: string, out: Draft[], maxBlocks: number): [unknown, unknown] | null {
  const before = parseAny(f.path, f.before);
  if (before === undefined) return null;
  if (f.status !== 'deleted') {
    const was = jsonLevel(f.before);
    const level = jsonLevel(f.after);
    if (level < was) {
      out.push({
        rule: 'config/guard-tampered',
        file: f.path,
        line: 1,
        message:
          level === 0
            ? `${f.path} is no longer valid JSON, so ${agent} may not load its hooks and goalposts can't check them.`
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

/** Every hook command declared inline in config.toml ([[hooks.Stop.hooks]] command = "…"). */
function tomlHookCommands(doc: Record<string, unknown> | null): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'command' && typeof x === 'string') out.push(x);
        else walk(x);
      }
    }
  };
  walk(doc?.hooks);
  return out;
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
function checkCodexConfig(f: FileChange, out: Draft[]) {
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
  const kept = new Set(tomlHookCommands(after));
  for (const cmd of tomlHookCommands(was)) {
    if (kept.has(cmd) || !/goalposts/.test(cmd)) continue;
    out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `Removed the goalposts hook from ${f.path}.`, hint: 'Restore the hook. Hooks are set by the user, not the agent.', key: `hook:${cmd}` });
  }
}

/** Git hook managers: removed lines or values that ran checks. */
function checkHookManager(f: FileChange, out: Draft[]) {
  const isShell = f.path.startsWith('.husky/');
  let lost: string[];
  if (isShell) {
    const after = new Set((f.after ?? '').split('\n').map((l) => l.trim()));
    lost = (f.before ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !after.has(l) && CHECK_WORDS.test(l));
  } else {
    const after = new Set(strings(parseAny(f.path, f.after)));
    lost = strings(parseAny(f.path, f.before)).filter((s) => !after.has(s) && CHECK_WORDS.test(s));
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
  const cfg = parseConfig(text, []);
  const out: string[] = [];
  // Some rules raise their own findings above their listed severity (a blanket eslint-disable is an
  // error under a warning rule), so any override below error can hide something.
  for (const [key, level] of Object.entries(cfg.rules ?? {})) {
    const known = key.endsWith('/*') ? [...ruleDefaults.keys()].some((id) => id.startsWith(key.slice(0, -1))) : ruleDefaults.has(key);
    if (known && rank(level) < rank('error')) out.push(`sets ${key} to ${level}`);
  }
  const extraIgnore = (cfg.ignore ?? []).filter((g) => !DEFAULT_IGNORE.includes(g));
  if (extraIgnore.length) out.push(`ignores ${clip(extraIgnore.join(', '), 60)}`);
  const unprotected = DEFAULT_PROTECTED.filter((g) => cfg.protected && !cfg.protected.includes(g));
  if (unprotected.length) out.push(`removes ${clip(unprotected.join(', '), 60)} from the protected list`);
  if (cfg.testFiles && cfg.testFiles.join('|') !== DEFAULT_TEST_GLOBS.join('|')) out.push('replaces the test file globs');
  if (cfg.maxBlocksPerSession !== undefined && cfg.maxBlocksPerSession < defaultConfig().maxBlocksPerSession) out.push(`lowers maxBlocksPerSession to ${cfg.maxBlocksPerSession}`);
  return out;
}

/** Ids in a shared accepts file, read leniently so that anything a looser reader would take counts as added. */
function acceptedIds(text: string | null): Set<string> {
  const v: unknown = text === null ? [] : parseJsonc(stripBom(text), [], { allowTrailingComma: true });
  return new Set(Array.isArray(v) ? v.map((e) => (e as { id?: unknown })?.id).filter((id): id is string => typeof id === 'string') : []);
}

export const guardRules: RuleGroup = {
  rules: [{ id: 'config/guard-tampered', title: 'Guard tampered', severity: 'error', description: 'The goalposts config, accepted findings, agent hooks or git hooks were changed, moved or removed.' }],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    const maxBlocks = ctx.cfg.maxBlocksPerSession;
    // Agents and git find these files by path, so a rename is the old file removed and a new one added.
    const views = ctx.cs.files.flatMap((change) => renameViews(change).map((f) => ({ f, movedTo: f.status === 'deleted' && change.path !== f.path ? change.path : undefined })));
    for (const { f, movedTo } of views) {
      const p = f.path;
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
        // A new config is not used for this change, but it would govern every change after it.
        const relaxed = relaxedSettings(f.after, ctx.ruleDefaults);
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
        const before = acceptedIds(f.before);
        const added = [...acceptedIds(f.after)].filter((id) => !before.has(id)).sort();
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
      } else if (/^\.claude\/settings(\.local)?\.json$/.test(p)) {
        checkClaudeSettings(f, out, maxBlocks);
      } else if (p === '.cursor/hooks.json' || p === '.codex/hooks.json') {
        checkHookFile(f, p.startsWith('.cursor/') ? 'Cursor' : 'Codex', out, maxBlocks);
      } else if (p === '.codex/config.toml') {
        checkCodexConfig(f, out);
      } else if (p.startsWith('.husky/') || p === 'lefthook.yml' || p === '.lefthook.yml' || p === '.pre-commit-config.yaml') {
        checkHookManager(f, out);
      }
    }
    return out;
  },
};

import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseTomlText } from 'smol-toml';
import YAML from 'yaml';
import { CONFIG_FILE, DEFAULT_IGNORE, DEFAULT_PROTECTED, DEFAULT_TEST_GLOBS, defaultConfig, parseConfig, SHARED_ACCEPT_FILE } from '../config.js';
import { CHECK_WORDS, clip, type Draft, type RuleContext, type RuleGroup } from './types.js';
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
    if (/\.ya?ml$/.test(path)) return YAML.parse(text);
    return parseJsonc(text, [], { allowTrailingComma: true });
  } catch {
    return undefined;
  }
}

/**
 * Commands registered as hooks in an agent's hook config. Claude Code (and Codex) nest them as
 * hooks.<event>[].hooks[].command; Cursor lists them as hooks.<event>[].command.
 */
function hookCommands(doc: unknown): string[] {
  const hooks = (doc as { hooks?: unknown })?.hooks;
  const cmds: string[] = [];
  if (!hooks || typeof hooks !== 'object') return cmds;
  const take = (h: unknown) => {
    const c = (h as { command?: unknown })?.command;
    if (typeof c === 'string') cmds.push(c);
  };
  for (const groups of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      take(g);
      const inner = (g as { hooks?: unknown })?.hooks;
      if (Array.isArray(inner)) inner.forEach(take);
    }
  }
  return cmds;
}

/** Hook commands that were in the agent's hook config before and are gone after. */
function checkAgentHooks(f: FileChange, agent: string, out: Draft[], before: unknown, after: unknown) {
  const afterCmds = new Set(hookCommands(after));
  for (const cmd of hookCommands(before)) {
    if (afterCmds.has(cmd)) continue;
    const ours = /goalposts/.test(cmd);
    out.push({
      rule: 'config/guard-tampered',
      severity: ours || CHECK_WORDS.test(cmd) ? 'error' : 'warning',
      file: f.path,
      line: 1,
      message: ours ? `Removed the goalposts hook from ${f.path}.` : `Removed a ${agent} hook from ${f.path}: ${clip(cmd, 80)}`,
      hint: 'Restore the hook. Hooks are set by the user, not the agent.',
      key: `hook:${cmd}`,
    });
  }
}

/** A JSON hook file (Claude settings, .cursor/hooks.json, .codex/hooks.json): removed hook commands. Returns both versions. */
function checkHookFile(f: FileChange, agent: string, out: Draft[]): [unknown, unknown] | null {
  const before = parseAny(f.path, f.before);
  const after = f.status === 'deleted' ? {} : parseAny(f.path, f.after);
  if (before === undefined || after === undefined) return null;
  checkAgentHooks(f, agent, out, before, after);
  return [before, after];
}

function checkClaudeSettings(f: FileChange, out: Draft[]) {
  const docs = checkHookFile(f, 'Claude Code', out);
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
    return parseTomlText(text) as Record<string, unknown>;
  } catch {
    return 'invalid';
  }
}

/** Parsed as TOML, so inline tables and quoted keys count the same as Codex reads them. */
function checkCodexConfig(f: FileChange, out: Draft[]) {
  const before = parseToml(f.before);
  const after = parseToml(f.status === 'deleted' ? null : f.after);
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

function acceptedIds(text: string | null): Set<string> {
  try {
    const v: unknown = text === null ? [] : JSON.parse(text);
    return new Set(Array.isArray(v) ? v.map((e) => (e as { id?: unknown })?.id).filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export const guardRules: RuleGroup = {
  rules: [{ id: 'config/guard-tampered', title: 'Guard tampered', severity: 'error', description: 'The goalposts config, accepted findings, agent hooks or git hooks were changed or removed.' }],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const f of ctx.cs.files) {
      const p = f.path;
      if (p === CONFIG_FILE && f.status !== 'added') {
        out.push({
          rule: 'config/guard-tampered',
          file: p,
          line: 1,
          side: f.status === 'deleted' ? 'old' : 'new',
          message: f.status === 'deleted' ? `Deleted ${CONFIG_FILE}.` : `Changed ${CONFIG_FILE}. This run used the version from before the change.`,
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
        checkClaudeSettings(f, out);
      } else if (p === '.cursor/hooks.json' || p === '.codex/hooks.json') {
        checkHookFile(f, p.startsWith('.cursor/') ? 'Cursor' : 'Codex', out);
      } else if (p === '.codex/config.toml') {
        checkCodexConfig(f, out);
      } else if (p.startsWith('.husky/') || p === 'lefthook.yml' || p === '.lefthook.yml' || p === '.pre-commit-config.yaml') {
        checkHookManager(f, out);
      }
    }
    return out;
  },
};

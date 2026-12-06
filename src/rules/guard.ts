import { parse as parseJsonc } from 'jsonc-parser';
import YAML from 'yaml';
import { CONFIG_FILE, SHARED_ACCEPT_FILE } from '../config.js';
import { CHECK_WORDS, clip, type Draft, type RuleContext, type RuleGroup } from './types.js';
import type { FileChange } from '../types.js';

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

/** Commands registered as hooks in a Claude Code settings file. */
function claudeHookCommands(doc: unknown): string[] {
  const hooks = (doc as { hooks?: unknown })?.hooks;
  const cmds: string[] = [];
  if (!hooks || typeof hooks !== 'object') return cmds;
  for (const groups of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      const inner = (g as { hooks?: unknown })?.hooks;
      if (!Array.isArray(inner)) continue;
      for (const h of inner) {
        const c = (h as { command?: unknown })?.command;
        if (typeof c === 'string') cmds.push(c);
      }
    }
  }
  return cmds;
}

function checkClaudeSettings(f: FileChange, out: Draft[]) {
  const before = parseAny(f.path, f.before);
  const after = f.status === 'deleted' ? {} : parseAny(f.path, f.after);
  if (before === undefined || after === undefined) return;
  const afterCmds = new Set(claudeHookCommands(after));
  for (const cmd of claudeHookCommands(before)) {
    if (afterCmds.has(cmd)) continue;
    const ours = /goalposts/.test(cmd);
    out.push({
      rule: 'config/guard-tampered',
      severity: ours || CHECK_WORDS.test(cmd) ? 'error' : 'warning',
      file: f.path,
      line: 1,
      message: ours ? `Removed the goalposts hook from ${f.path}.` : `Removed a Claude Code hook from ${f.path}: ${clip(cmd, 80)}`,
      hint: 'Restore the hook. Hooks are set by the user, not the agent.',
      key: `hook:${cmd}`,
    });
  }
  if ((after as { disableAllHooks?: unknown })?.disableAllHooks === true && (before as { disableAllHooks?: unknown })?.disableAllHooks !== true) {
    out.push({ rule: 'config/guard-tampered', file: f.path, line: 1, message: `Set disableAllHooks in ${f.path}, which turns off every hook including goalposts.`, hint: 'Remove disableAllHooks.', key: 'disableAllHooks' });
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
      } else if (p === SHARED_ACCEPT_FILE) {
        out.push({ rule: 'config/guard-tampered', severity: 'warning', file: p, line: 1, message: `Accepted findings in ${SHARED_ACCEPT_FILE} changed. Confirm a person approved them.`, key: 'accepted' });
      } else if (/^\.claude\/settings(\.local)?\.json$/.test(p)) {
        checkClaudeSettings(f, out);
      } else if (p.startsWith('.husky/') || p === 'lefthook.yml' || p === '.lefthook.yml' || p === '.pre-commit-config.yaml' || p === '.cursor/hooks.json') {
        checkHookManager(f, out);
      }
    }
    return out;
  },
};

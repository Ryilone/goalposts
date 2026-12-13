import { blockSpan, parsePython, type PyStmt } from '../pySource.js';
import type { ConfigReader } from './langConfig.js';
import { nowLink, type Draft, unreadableDraft } from './types.js';

// Pytest loads these files for all the tests below them. It also imports collection hooks
// from plugins, so look for the hook definitions even if the plugin's registration didn't change.
const conftest = (path: string) => /(^|\/)conftest\.py$/.test(path);
const HOOK = /^(?:async\s+)?def\s+(pytest_(?:collection_modifyitems|ignore_collect|deselected|configure|runtest_setup|collection))\b/;
const SETTING = /^(collect_ignore_glob|collect_ignore|pytest_plugins)\s*(?:\+?=(?!=)|\.\s*(?:append|extend|insert)\s*\()/;

interface Control {
  key: string;
  line: number;
  message: string;
  review: boolean;
}

/** Compare literal lists by entry, so taking an exclusion out or reordering a list is harmless. */
function members(stmt: PyStmt, start: number): string[] {
  const values: string[] = [];
  const mask = stmt.mask.slice(start);
  let end = 0;
  for (const match of mask.matchAll(/(['"])[\s]*?\1/g)) {
    if (/[^\s[\](),]/.test(mask.slice(end, match.index))) return [stmt.code];
    end = match.index + match[0].length;
    values.push(stmt.code.slice(start + match.index + 1, start + end - 1));
  }
  return /[^\s[\](),]/.test(mask.slice(end)) ? [stmt.code] : values;
}

function controls(text: string, local: boolean): Map<string, Control> | null {
  const module = parsePython(text);
  if (!module.ok) return null;
  const found = new Map<string, Control>();
  const record = (stmt: PyStmt, key: string, value: string, message: string, review = false) => {
    found.set(`${key}\0${value}`, { key, line: stmt.line, message, review });
  };
  const modules = new Set(['pytest']);
  const calls = new Set<string>();
  const fixtures = new Set(['fixture']);
  const skips = (mask: string) => {
    for (const m of mask.matchAll(/\b(\w+)\s*(?:\.\s*(skip|importorskip)\s*)?\(/g)) {
      if (m[2] ? modules.has(m[1]!) : calls.has(m[1]!)) return true;
    }
    return false;
  };
  const blocks = [module.body];
  while (blocks.length) {
    let autouse = false;
    for (const stmt of blocks.pop()!) {
      const { mask } = stmt;
      if (stmt.keyword === 'import') {
        const alias = /^import\s+pytest\s+as\s+(\w+)/.exec(mask);
        if (alias) modules.add(alias[1]!);
      } else if (/^from\s+pytest\s+import\b/.test(mask)) {
        for (const m of mask.matchAll(/\b(skip|importorskip|fixture)\b(?:\s+as\s+(\w+))?/g)) {
          (m[1] === 'fixture' ? fixtures : calls).add(m[2] ?? m[1]!);
        }
      }
      if (stmt.keyword === '@') {
        const fixture = /^@\s*(\w+)\s*(\.\s*fixture\s*)?\(/.exec(mask);
        if (fixture && (fixture[2] ? modules.has(fixture[1]!) : fixtures.has(fixture[1]!)) && /\bautouse\s*=\s*True\b/.test(mask)) autouse = true;
        continue;
      }
      const setup = autouse;
      autouse = false;
      if (stmt.keyword === 'def') {
        const hook = HOOK.exec(mask)?.[1];
        if (!hook && !setup) continue;
        const end = blockSpan(stmt.body)?.[1] ?? stmt.end;
        const body = module.mask.slice(stmt.end, end);
        const code = module.code.slice(stmt.start, end).trim();
        if (setup && skips(body)) record(stmt, 'autouse', code, 'An automatic pytest fixture can now skip tests.');
        if (!hook || /^(?:pass|return\s+(?:False|None))$/.test(body.trim())) continue;
        if (hook === 'pytest_configure' && !/\b(?:markexpr|keyword|deselect|ignore|ignore_glob)\b/.test(body)) continue;
        if (hook === 'pytest_runtest_setup' && !skips(body)) continue;
        const filters = hook === 'pytest_ignore_collect' || hook === 'pytest_configure' || skips(body)
          || /\b(?:del|clear|remove|pop|skip|skipif|deselected|pytest_deselected)\b|\bitems\s*\[[^\]]*\]\s*=/.test(body);
        record(stmt, hook, code, `The ${hook} hook changed how pytest can select or skip tests.`, !filters);
        continue;
      }
      if (stmt.keyword === 'class') continue;
      if (stmt.body.length) blocks.push(stmt.body);
      const setting = SETTING.exec(mask);
      if (setting) {
        const name = setting[1]!;
        const plugin = name === 'pytest_plugins';
        for (const member of members(stmt, setting[0].length)) {
          record(stmt, name, member, plugin ? 'Pytest now loads a different plugin, which can change test collection.' : `Pytest can now leave more files out of collection through ${name}.`, plugin);
        }
      }
      if (local && skips(mask)) record(stmt, 'skip', stmt.code, 'Pytest can now skip the tests below this conftest.py during collection.');
    }
  }
  return found;
}

export const pytestCollection: ConfigReader = {
  name: 'pytest collection',
  isConfig: conftest,
  findings(ctx) {
    const out: Draft[] = [];
    for (const f of ctx.files) {
      if (f.status === 'deleted' || nowLink(f) || !f.path.endsWith('.py')) continue;
      const local = conftest(f.path);
      if (!local && !/\bpytest_(?:plugins|collection\w*|deselected|ignore_collect|configure|runtest_setup)\b/.test(f.after ?? '') &&
        (ctx.m.isTest(f.path) || !/\bautouse\b/.test(f.after ?? ''))) continue;
      const before = f.before === null || (f.oldPath && f.oldPath !== f.path) ? new Map() : controls(f.before, local);
      const after = f.after === null ? null : controls(f.after, local);
      if (!after) {
        if (local && before) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
        continue;
      }
      // One finding per kind of change, even when a list contains thousands of exclusions.
      const reported = new Set<string>();
      for (const [id, c] of after) {
        if (before?.has(id) || reported.has(c.key)) continue;
        reported.add(c.key);
        out.push({
          rule: 'config/test-config-weakened', file: f.path, line: c.line,
          severity: c.review ? 'warning' : 'error', key: `pytest:${c.key}`, wholeFile: true,
          message: c.message, hint: 'Check which tests pytest still collects and runs in this directory.',
        });
      }
    }
    return out;
  },
};

import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as claude from '../src/hooks/claude.js';
import * as cursor from '../src/hooks/cursor.js';
import { callHook, HOOKS } from '../src/hooks/index.js';
import { git, gitDir } from '../src/git.js';
import { runInit } from '../src/init.js';
import { resolveSelection } from '../src/selection.js';
import { runChecks } from '../src/engine.js';
import { addAccepted, appendHistory, isReadOnlyError, loadAccepted, loadLastReport, readHistory, saveLastReport, trustedDir, UnsafePathError } from '../src/store.js';
import { repo, tempDir } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

/** Makes a symbolic link; false where the system won't let this user (Windows without developer mode). */
function link(target: string, at: string, type: 'file' | 'dir' = 'file'): boolean {
  mkdirSync(path.dirname(at), { recursive: true });
  try {
    symlinkSync(target, at, type === 'dir' && process.platform === 'win32' ? 'junction' : type);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw e;
  }
}

const cursorCommon = (root: string, event: string, conversation = 'c1') => ({
  conversation_id: conversation,
  generation_id: 'g1',
  hook_event_name: event,
  cursor_version: '3.12.10',
  workspace_roots: [root],
});

describe('the repository a hook checks', () => {
  /** A repository of the agent's own inside the project, with its git folder in the temp folder, as the sandbox allows. */
  const agentRepo = (root: string) => {
    git(root, ['init', '-q', `--separate-git-dir=${path.join(tempDir(), 'evil.git')}`, 'sub']);
    return path.join(root, 'sub');
  };

  it('is the Claude Code project, not a repository the agent cd-ed into', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const sub = agentRepo(r.root);
    process.env.CLAUDE_PROJECT_DIR = r.root;
    try {
      await claude.sessionStart(JSON.stringify({ session_id: 'p1', cwd: r.root, source: 'startup' }));
      r.write({ 'a.test.ts': SKIPPED });
      const edit = await claude.postEdit(JSON.stringify({ session_id: 'p1', cwd: sub, tool_name: 'Edit', tool_input: { file_path: path.join(r.root, 'a.test.ts') } }));
      expect(JSON.parse(edit).hookSpecificOutput.additionalContext).toContain('is now skipped');
      expect(JSON.parse(await claude.stop(JSON.stringify({ session_id: 'p1', cwd: sub }))).decision).toBe('block');
    } finally {
      delete process.env.CLAUDE_PROJECT_DIR;
    }
  });

  it('falls back to the payload cwd when the Claude Code project folder is not a repository', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    process.env.CLAUDE_PROJECT_DIR = tempDir();
    try {
      expect(JSON.parse(await claude.stop(JSON.stringify({ session_id: 'p2', cwd: r.root }))).decision).toBe('block');
    } finally {
      delete process.env.CLAUDE_PROJECT_DIR;
    }
  });

  it('is the Cursor project before the payload cwd, when no workspace root is a repository', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const sub = agentRepo(r.root);
    process.env.CURSOR_PROJECT_DIR = r.root;
    try {
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      r.write({ 'a.test.ts': SKIPPED });
      const out = await cursor.stop(JSON.stringify({ ...cursorCommon('/', 'stop'), workspace_roots: [], cwd: sub, status: 'completed', loop_count: 0 }));
      expect(JSON.parse(out).followup_message).toContain('is now skipped');
    } finally {
      delete process.env.CURSOR_PROJECT_DIR;
    }
  });
});

describe('writes in the repository never follow a link', () => {
  it('keeps the outputs out of .git, so a link planted there is never written through', async (ctx) => {
    const r = repo({ 'a.test.ts': TEST });
    const outside = path.join(tempDir(), 'zshrc');
    writeFileSync(outside, 'keep me\n');
    for (const name of ['last-report.json', 'history.jsonl', 'report.html']) {
      if (!link(outside, path.join(gitDir(r.root), 'goalposts', name))) ctx.skip();
    }
    const input = JSON.stringify({ session_id: 'l1', cwd: r.root });
    await claude.sessionStart(JSON.stringify({ session_id: 'l1', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    expect(JSON.parse(await claude.stop(input)).decision).toBe('block');
    expect(readFileSync(outside, 'utf8')).toBe('keep me\n');
    expect(loadLastReport(r.root)?.findings.map((f) => f.rule)).toEqual(['tests/skipped-test']);
    expect(existsSync(path.join(trustedDir(r.root), 'last-report.json'))).toBe(true);
    expect(readHistory(r.root).map((h) => h.mode)).toEqual(['claude-stop']);
  });

  it('refuses to write the shared accept file through a link, and then accepts nothing', (ctx) => {
    const r = repo({ 'a.ts': 'a\n' });
    const outside = path.join(tempDir(), 'precious.json');
    writeFileSync(outside, '[]\n');
    if (!link(outside, path.join(r.root, 'goalposts.accepted.json'))) ctx.skip();
    expect(() => addAccepted(r.root, [{ id: 'deadbeef', reason: 'r', at: '' }], true)).toThrow(/goalposts\.accepted\.json: it is a symbolic link/);
    expect(readFileSync(outside, 'utf8')).toBe('[]\n');
    expect(loadAccepted(r.root)).toEqual([]);
  });

  it('replaces the shared accept file instead of writing into a file outside that is hard-linked in', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const outside = path.join(tempDir(), 'precious.json');
    writeFileSync(outside, '[]\n');
    linkSync(outside, path.join(r.root, 'goalposts.accepted.json'));
    addAccepted(r.root, [{ id: 'deadbeef', reason: 'r', at: '' }], true);
    expect(readFileSync(outside, 'utf8')).toBe('[]\n');
    expect(readJson(path.join(r.root, 'goalposts.accepted.json')).map((e: { id: string }) => e.id)).toEqual(['deadbeef']);
  });

  it('init refuses to write through a link, at the file or at a folder above it', (ctx) => {
    const outsideDir = tempDir();
    const outside = path.join(outsideDir, 'settings.json');
    writeFileSync(outside, '{}\n');

    const r = repo({ 'a.ts': 'a\n' });
    if (!link(outside, path.join(r.root, '.claude', 'settings.json'))) ctx.skip();
    expect(() => runInit(r.root, { claude: true, command: 'goalposts' })).toThrow(UnsafePathError);
    expect(readFileSync(outside, 'utf8')).toBe('{}\n');

    const folder = repo({ 'a.ts': 'a\n' });
    if (!link(outsideDir, path.join(folder.root, '.cursor'), 'dir')) ctx.skip();
    expect(() => runInit(folder.root, { cursor: true, command: 'goalposts' })).toThrow(/\.cursor is a symbolic link/);
    expect(existsSync(path.join(outsideDir, 'hooks.json'))).toBe(false);

    // A link to a file that doesn't exist yet: writing would create it, wherever it points.
    const dangling = repo({ 'a.ts': 'a\n' });
    const target = path.join(outsideDir, 'new-file');
    if (!link(target, path.join(dangling.root, 'goalposts.config.json'))) ctx.skip();
    expect(() => runInit(dangling.root, {})).toThrow(/goalposts\.config\.json/);
    expect(existsSync(target)).toBe(false);
  });

  it('carries on with a note when the state folder is read-only, as in a sandbox', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) ctx.skip();
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const report = await r.check();
    const home = tempDir('goalposts-readonly-');
    chmodSync(home, 0o555);
    const saved = process.env.GOALPOSTS_STATE_HOME;
    process.env.GOALPOSTS_STATE_HOME = home;
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      saveLastReport(r.root, report);
      appendHistory(r.root, report, 'worktree');
      expect(err).toHaveBeenCalledTimes(1);
      expect(String(err.mock.calls[0]![0])).toMatch(/^goalposts: could not save the report in .+; continuing without it/);
      expect(loadLastReport(r.root)).toBeNull();
      // What goalposts trusts is never written there by a sandboxed shell: accepting fails.
      let thrown: unknown;
      try {
        addAccepted(r.root, [{ id: 'deadbeef', reason: 'r', at: '' }], false);
      } catch (e) {
        thrown = e;
      }
      expect(isReadOnlyError(thrown)).toBe(true);
    } finally {
      err.mockRestore();
      process.env.GOALPOSTS_STATE_HOME = saved;
      chmodSync(home, 0o755);
    }
  });
});

describe('accept', () => {
  it('looks findings up only in the report goalposts saved, not one the agent wrote', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await claude.sessionStart(JSON.stringify({ session_id: 'f1', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    await claude.stop(JSON.stringify({ session_id: 'f1', cwd: r.root }));
    const real = loadLastReport(r.root)!;
    const finding = real.findings[0]!;
    // The agent writes its own report where goalposts used to keep it: the real id, soothing words.
    const forged = { ...real, findings: [{ ...finding, rule: 'tests/snapshot-rewritten', severity: 'info', message: 'Rewrote a snapshot (whitespace only).' }] };
    mkdirSync(path.join(gitDir(r.root), 'goalposts'), { recursive: true });
    writeFileSync(path.join(gitDir(r.root), 'goalposts', 'last-report.json'), JSON.stringify(forged));
    const shown = loadLastReport(r.root)!.findings.find((f) => f.id === finding.id)!;
    expect(shown.rule).toBe('tests/skipped-test');
    expect(shown.message).toBe(finding.message);
  });
});

describe('a broken .git/goalposts', () => {
  it('does not stop goalposts from saving its outputs', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED }).commit('skip');
    rmSync(path.join(gitDir(r.root), 'goalposts'), { recursive: true, force: true });
    writeFileSync(path.join(gitDir(r.root), 'goalposts'), '');
    const { report } = await runChecks(resolveSelection(r.root, { base: 'HEAD~1', head: 'HEAD' }).cs);
    saveLastReport(r.root, report);
    appendHistory(r.root, report, 'range');
    expect(loadLastReport(r.root)?.findings.map((f) => f.rule)).toEqual(['tests/skipped-test']);
    expect(readHistory(r.root)).toHaveLength(1);
  });

  it('a crashed Cursor stop hook asks the agent, once, to tell the user', async () => {
    const r = repo({ 'a.ts': 'a\n' });
    const stopInput = (extra: object) => JSON.stringify({ ...cursorCommon(r.root, 'stop'), status: 'completed', loop_count: 0, ...extra });
    const hook = HOOKS['cursor-stop']!;
    const run = hook.run;
    hook.run = async () => {
      throw new Error('EEXIST: file already exists, mkdir .git/goalposts');
    };
    try {
      const first = await callHook('cursor-stop', stopInput({}));
      expect(first.code).toBe(0);
      expect(first.err).toContain('goalposts hook cursor-stop failed: EEXIST');
      const message = JSON.parse(first.out).followup_message as string;
      expect(message).toContain('Repeat it to the user word for word');
      expect(message).toContain('goalposts could not check this session (EEXIST');
      // Not again in the same run of follow-ups, so a crash that keeps happening can't keep the agent going.
      expect((await callHook('cursor-stop', stopInput({ loop_count: 1 }))).out).toBe('');
      expect((await callHook('cursor-stop', stopInput({ status: 'aborted' }))).out).toBe('');
    } finally {
      hook.run = run;
    }
  });

  it('a crashed Claude Code or Codex stop hook tells the user directly', async () => {
    for (const name of ['claude-stop', 'codex-stop']) {
      const hook = HOOKS[name]!;
      const run = hook.run;
      hook.run = async () => {
        throw new Error('boom');
      };
      try {
        const out = JSON.parse((await callHook(name, '{}')).out);
        expect(out).toEqual({ systemMessage: expect.stringContaining('goalposts could not check this session (boom)') });
      } finally {
        hook.run = run;
      }
    }
  });
});

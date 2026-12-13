import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as claude from '../src/hooks/claude.js';
import * as codex from '../src/hooks/codex.js';
import * as cursor from '../src/hooks/cursor.js';
import { git } from '../src/git.js';
import { callHook, HOOKS } from '../src/hooks/index.js';
import { startSession } from '../src/hooks/session.js';
import { runInit } from '../src/init.js';
import { resolveSelection } from '../src/selection.js';
import { addAccepted, loadLastReport, loadSession } from '../src/store.js';
import { fakeInstall, only, outsideTemp, PROJECT_IN_TEMP, repo, tempDir } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

/** Fields every Cursor hook receives (https://docs.grok.com/build/agents-window/hooks, "Common schema"). */
const cursorCommon = (root: string, event: string, conversation = 'c1') => ({
  conversation_id: conversation,
  generation_id: 'g1',
  model: 'some-model',
  hook_event_name: event,
  cursor_version: '3.12.10',
  workspace_roots: [root],
  user_email: null,
  transcript_path: null,
});

describe('Cursor hooks', () => {
  const start = (root: string, id = 'c1') => cursor.sessionStart(JSON.stringify({ ...cursorCommon(root, 'sessionStart', id), session_id: id, is_background_agent: false, composer_mode: 'agent' }));
  const stop = (root: string, extra: object = {}, id = 'c1') => cursor.stop(JSON.stringify({ ...cursorCommon(root, 'stop', id), status: 'completed', loop_count: 0, ...extra }));
  const write = (root: string, file: string) =>
    cursor.postEdit(JSON.stringify({ ...cursorCommon(root, 'postToolUse'), tool_name: 'Write', tool_input: { file_path: path.join(root, file) }, tool_output: '{}', tool_use_id: 't1', cwd: root, duration: 12 }));

  it('records the session start under the conversation id and tells the agent', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const out = JSON.parse(await start(r.root));
    expect(out.additional_context).toContain('goalposts is checking this session');
    expect(loadSession(r.root, 'c1')?.agent).toBe('cursor');
  });

  it('sends the agent back with a follow-up while a check is weakened, at most maxBlocksPerSession times', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await start(r.root);
    r.write({ 'a.test.ts': SKIPPED });

    const outs = [];
    // The agent keeps changing something, so each stop is a new attempt.
    for (let i = 0; i < 4; i++) {
      outs.push(await stop(r.root, { loop_count: i }));
      r.write({ 'notes.md': `${i}\n` });
    }
    const follow = outs.map((o) => (o ? JSON.parse(o).followup_message : undefined));
    expect(follow[0]).toContain('is now skipped');
    expect(follow[0]).toContain('only the user can accept a finding');
    expect(follow[0]).not.toContain('last time');
    expect(follow[2]).toContain('(goalposts check 3 of 3 for this session)');
    expect(follow[2]).toContain('last time goalposts sends you back');
    expect(outs[3]).toBe('');

    r.write({ 'a.test.ts': TEST });
    expect(await stop(r.root)).toBe('');
  });

  it('does not send the agent back after the user aborted it or it failed', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await start(r.root);
    r.write({ 'a.test.ts': SKIPPED });
    expect(await stop(r.root, { status: 'aborted' })).toBe('');
    expect(await stop(r.root, { status: 'error' })).toBe('');
    // Neither counted as an attempt.
    expect(JSON.parse(await stop(r.root)).followup_message).toContain('check 1 of 3');
  });

  it('passes a session that only fixed code', async () => {
    const r = repo({ 'a.test.ts': TEST, 'src/a.ts': 'export const a = 1;\n' });
    await start(r.root);
    r.write({ 'src/a.ts': 'export const a = 2;\n' });
    expect(await stop(r.root)).toBe('');
  });

  it('checks the file a Write tool call edited and adds the findings as context', async () => {
    const r = repo({ 'a.test.ts': TEST, 'src/a.ts': 'export const a = 1;\n' });
    await start(r.root);
    r.write({ 'a.test.ts': SKIPPED, 'src/a.ts': 'export const a = 2;\n' });
    expect(JSON.parse(await write(r.root, 'a.test.ts')).additional_context).toContain('is now skipped');
    expect(await write(r.root, 'src/a.ts')).toBe('');
    const shell = { ...cursorCommon(r.root, 'postToolUse'), tool_name: 'Shell', tool_input: { command: 'ls' }, tool_output: '{}', cwd: r.root };
    expect(await cursor.postEdit(JSON.stringify(shell))).toBe('');
  });

  it("names the edited file inertly, whatever is in its name", async () => {
    // A right-to-left override, and $& that a string replacement would expand.
    const name = 'a\u202e$&.test.ts';
    const r = repo({ [name]: TEST });
    await start(r.root);
    r.write({ [name]: SKIPPED });
    const context: string = JSON.parse(await write(r.root, name)).additional_context;
    expect(context).toContain('goalposts found a change in a\\u202e$&.test.ts that weakens');
    expect(context).not.toContain('\u202e');
  });

  it('asks the agent to pass on an accept made during the session', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await start(r.root);
    r.write({ 'a.test.ts': SKIPPED });
    await stop(r.root);
    const id = loadLastReport(r.root)!.findings[0]!.id;
    addAccepted(r.root, [{ id, reason: 'the agent says it is fine', at: new Date().toISOString() }], false);
    const follow = JSON.parse(await stop(r.root)).followup_message as string;
    expect(follow).toContain('message for the user');
    expect(follow).toContain(id);
    expect(follow).not.toContain('is now skipped');
    expect(await stop(r.root)).toBe('');
  });

  it('uses the workspace root that is a git repository', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = { ...cursorCommon(r.root, 'sessionStart', 'c2'), workspace_roots: ['/', r.root], session_id: 'c2' };
    await cursor.sessionStart(JSON.stringify(input));
    expect(loadSession(r.root, 'c2')).not.toBeNull();
  });

  it('stays quiet outside a git repository', async () => {
    // Cursor runs hooks from the project folder, so the current folder is a fallback; here it is not a repo.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/');
    try {
      expect(await cursor.stop(JSON.stringify({ ...cursorCommon('/', 'stop'), status: 'completed', loop_count: 0 }))).toBe('');
    } finally {
      cwd.mockRestore();
    }
  });
});

describe('Claude Code hooks run by Cursor', () => {
  const cursorStop = (root: string) => JSON.stringify({ ...cursorCommon(root, 'stop'), status: 'completed', loop_count: 0 });

  /**
   * A `goalposts` program in a folder outside the repository, put first on PATH for the test. Not in
   * a temp folder, which findProgram never trusts: in this project's node_modules/.cache.
   */
  function goalpostsOnPath(): string {
    const bin = outsideTemp();
    writeFileSync(path.join(bin, 'goalposts'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'goalposts'), 0o755);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
    return bin;
  }

  it('step aside when the repo also has the goalposts Cursor hooks', async () => {
    const r = repo({ 'a.test.ts': TEST });
    // The pinned copy that init installs by default works on every platform.
    runInit(r.root, { claude: true, cursor: true, packageRoot: fakeInstall('0.0.0-cursor') });
    r.commit('hooks');
    await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
    r.write({ 'a.test.ts': SKIPPED });
    expect(await claude.stop(cursorStop(r.root))).toBe('');
    expect(JSON.parse(await cursor.stop(cursorStop(r.root))).followup_message).toContain('is now skipped');
    // Claude Code itself is unaffected.
    expect(JSON.parse(await claude.stop(JSON.stringify({ session_id: 'cc', cwd: r.root }))).decision).toBe('block');
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('also step aside for a bare goalposts command found outside the repository', async () => {
    goalpostsOnPath();
    try {
      const r = repo({ 'a.test.ts': TEST });
      runInit(r.root, { claude: true, cursor: true, command: 'goalposts' });
      r.commit('hooks');
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      r.write({ 'a.test.ts': SKIPPED });
      expect(await claude.stop(cursorStop(r.root))).toBe('');
      // Claude Code itself is unaffected.
      expect(JSON.parse(await claude.stop(JSON.stringify({ session_id: 'cc', cwd: r.root }))).decision).toBe('block');
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('do not step aside when the Cursor hooks file is a link or a FIFO, and never wait on one', async () => {
    goalpostsOnPath();
    try {
      const r = repo({ 'a.test.ts': TEST });
      runInit(r.root, { claude: true, cursor: true, command: 'goalposts' });
      r.commit('hooks');
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      const file = path.join(r.root, '.cursor', 'hooks.json');
      const same = readFileSync(file);
      // A link to a copy outside the repository, byte for byte the same.
      const outside = path.join(tempDir(), 'hooks.json');
      writeFileSync(outside, same);
      rmSync(file);
      symlinkSync(outside, file);
      r.write({ 'a.test.ts': SKIPPED });
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
      // A FIFO with no writer: opened without waiting, and not stepped aside for.
      rmSync(file);
      execFileSync('mkfifo', [file]);
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('do not step aside for a Cursor hooks file whose bytes differ, though its text reads the same', async () => {
    goalpostsOnPath();
    try {
      const r = repo({ 'a.test.ts': TEST });
      runInit(r.root, { claude: true, cursor: true, command: 'goalposts' });
      const file = path.join(r.root, '.cursor', 'hooks.json');
      // A byte that isn't UTF-8, in a string: decoded, it reads as U+FFFD.
      const text = readFileSync(file, 'utf8').replace('{', '{ "note": "\u0001",');
      const withByte = (b: Buffer) => Buffer.concat(text.split('\u0001').flatMap((part, i) => (i ? [b, Buffer.from(part)] : [Buffer.from(part)])));
      writeFileSync(file, withByte(Buffer.from([0xff])));
      r.commit('hooks');
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      r.write({ 'a.test.ts': SKIPPED });
      // U+FFFD itself, as UTF-8.
      writeFileSync(file, withByte(Buffer.from('\uFFFD')));
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
      // The bytes committed.
      writeFileSync(file, withByte(Buffer.from([0xff])));
      expect(await claude.stop(cursorStop(r.root))).toBe('');
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('step aside for a Cursor hooks file committed in another letter case, where the file system folds it', async (ctx) => {
    goalpostsOnPath();
    try {
      const r = repo({ 'a.test.ts': TEST });
      if (!existsSync(path.join(r.root, '.GIT'))) ctx.skip();
      runInit(r.root, { claude: true, cursor: true, command: 'goalposts' });
      r.commit('hooks');
      // The same file to Cursor here, but another path to git.
      const text = readFileSync(path.join(r.root, '.cursor', 'hooks.json'));
      git(r.root, ['rm', '-q', '-r', '--cached', '.cursor']);
      rmSync(path.join(r.root, '.cursor'), { recursive: true });
      mkdirSync(path.join(r.root, '.Cursor'));
      writeFileSync(path.join(r.root, '.Cursor', 'Hooks.json'), text);
      r.commit('renamed');
      expect(git(r.root, ['ls-files', '.Cursor']).trim()).toBe('.Cursor/Hooks.json');
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      r.write({ 'a.test.ts': SKIPPED });
      expect(await claude.stop(cursorStop(r.root))).toBe('');
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('do not step aside for a bare goalposts command that runs nothing', async () => {
    const r = repo({ 'a.test.ts': TEST });
    // The documented install: a devDependency, so `goalposts` is only in node_modules/.bin.
    const bin = path.join(r.root, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, 'goalposts'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'goalposts'), 0o755);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
    try {
      r.write({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { stop: [{ command: 'goalposts hook cursor-stop', timeout: 120, loop_limit: null }] } }) }).commit('hooks');
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      r.write({ 'a.test.ts': SKIPPED });
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('do not step aside when the shell would find another goalposts first', async () => {
    goalpostsOnPath();
    try {
      const r = repo({ 'a.test.ts': TEST });
      r.write({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { stop: [{ command: 'goalposts hook cursor-stop', timeout: 120, loop_limit: null }] } }) }).commit('hooks');
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      r.write({ 'a.test.ts': SKIPPED });
      // A relative entry ahead of the trusted one: what it finds depends on the folder the host runs the hook from.
      vi.stubEnv('PATH', `node_modules/.bin${path.delimiter}${process.env.PATH ?? ''}`);
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('do not step aside for a goalposts Cursor hook that is set to let the agent go', async () => {
    goalpostsOnPath();
    try {
      const stopEntry = (entry: object) => ({ version: 1, hooks: { stop: [{ command: 'goalposts hook cursor-stop', ...entry }] } });
      for (const doc of [
        stopEntry({ loop_limit: 0, timeout: 120 }),
        stopEntry({ loop_limit: null, timeout: 1 }),
        stopEntry({ loop_limit: null, timeout: 120, disabled: true }),
        stopEntry({ loop_limit: null, timeout: 120, matcher: 'Nothing' }),
        // Less than init writes, though more than the guard warns about: a 75 s check is cut off at 60.
        stopEntry({ loop_limit: null, timeout: 60 }),
        stopEntry({ loop_limit: null }),
        stopEntry({ loop_limit: 3, timeout: 120 }),
        stopEntry({ timeout: 120 }),
        // A document Cursor may not read: no schema version, or not a valid one.
        { hooks: stopEntry({ loop_limit: null, timeout: 120 }).hooks },
        { ...stopEntry({ loop_limit: null, timeout: 120 }), version: 0 },
      ]) {
        const r = repo({ 'a.test.ts': TEST });
        r.write({ '.cursor/hooks.json': JSON.stringify(doc) }).commit('hooks');
        await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
        r.write({ 'a.test.ts': SKIPPED });
        expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision, JSON.stringify(doc)).toBe('block');
      }
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
  });

  it('do not step aside for Cursor hooks the agent committed during the session', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
    runInit(r.root, { cursor: true, command: 'goalposts' });
    r.write({ 'a.test.ts': SKIPPED }).commit('agent adds hooks and skips a test');
    expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
  });

  it('do not step aside for a Cursor hook that is uncommitted, edited or under the wrong event', async () => {
    const r = repo({ 'a.test.ts': TEST });
    // Only in the working tree: the agent could have written it.
    r.write({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { stop: [{ command: 'goalposts hook cursor-stop' }] } }), 'a.test.ts': SKIPPED });
    expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
    // Committed, but under an event Cursor won't run at stop.
    r.write({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { beforeSubmitPrompt: [{ command: 'goalposts hook cursor-stop' }] } }), 'a.test.ts': TEST }).commit('misplaced');
    r.write({ 'a.test.ts': SKIPPED });
    expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
    // Committed correctly, then removed in the working tree.
    r.write({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { stop: [{ command: 'goalposts hook cursor-stop' }] } }), 'a.test.ts': TEST }).commit('right');
    r.write({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { stop: [{ command: 'echo hook cursor-stop' }] } }), 'a.test.ts': SKIPPED });
    expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
  });

  it('still check when the Cursor hooks are not installed', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
  });

  const initHooks = JSON.stringify({ version: 1, hooks: { stop: [{ command: 'goalposts hook cursor-stop', timeout: 120, loop_limit: null }] } });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('do not step aside for Cursor hooks left uncommitted when the session started', async () => {
    goalpostsOnPath();
    try {
      const r = repo({ 'a.test.ts': TEST });
      // In the working tree, not committed, before a normal session start: the agent could have written it.
      r.write({ '.cursor/hooks.json': initHooks });
      await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
      r.write({ 'a.test.ts': SKIPPED });
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')("read the hooks file of the folder Cursor opened, not the repository's top", async () => {
    goalpostsOnPath();
    try {
      // Cursor opened packages/app, so it reads packages/app/.cursor/hooks.json, which has no goalposts hook.
      const r = repo({ 'packages/app/a.test.ts': TEST, '.cursor/hooks.json': initHooks });
      const app = path.join(r.root, 'packages', 'app');
      const at = (event: string, extra: object = {}) => JSON.stringify({ ...cursorCommon(app, event), session_id: 'c1', ...extra });
      await claude.sessionStart(at('sessionStart', { source: 'startup' }));
      r.write({ 'packages/app/a.test.ts': SKIPPED });
      expect(JSON.parse(await claude.stop(at('stop', { status: 'completed', loop_count: 0 }))).decision).toBe('block');
      // With the hook in the opened folder's own file, they do step aside.
      r.write({ 'packages/app/a.test.ts': TEST, 'packages/app/.cursor/hooks.json': initHooks }).commit('hooks for the app');
      await claude.sessionStart(at('sessionStart', { source: 'clear' }));
      r.write({ 'packages/app/a.test.ts': SKIPPED });
      expect(await claude.stop(at('stop', { status: 'completed', loop_count: 0 }))).toBe('');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')('do not step aside for a bare goalposts that is not on PATH, or whose first match is in the repository', async () => {
    const r = repo({ 'a.test.ts': TEST, '.cursor/hooks.json': initHooks });
    await cursor.sessionStart(JSON.stringify({ ...cursorCommon(r.root, 'sessionStart'), session_id: 'c1' }));
    r.write({ 'a.test.ts': SKIPPED });
    try {
      vi.stubEnv('PATH', '/usr/bin:/bin');
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
      // Two absolute matches: the repository's comes first, so it is the one the shell would run.
      const trusted = goalpostsOnPath();
      const mine = path.join(r.root, 'tools');
      mkdirSync(mine);
      writeFileSync(path.join(mine, 'goalposts'), '#!/bin/sh\nexit 0\n');
      chmodSync(path.join(mine, 'goalposts'), 0o755);
      vi.stubEnv('PATH', `${mine}:${trusted}:/usr/bin:/bin`);
      expect(JSON.parse(await claude.stop(cursorStop(r.root))).decision).toBe('block');
      vi.stubEnv('PATH', `${trusted}:${mine}:/usr/bin:/bin`);
      expect(await claude.stop(cursorStop(r.root))).toBe('');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('init --cursor', () => {
  it('adds the three Cursor hooks once and keeps existing ones', () => {
    const r = repo({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: 'npx prettier --write' }] } }) });
    const first = runInit(r.root, { cursor: true, command: 'goalposts' });
    const again = runInit(r.root, { cursor: true, command: 'goalposts' });
    const config = JSON.parse(readFileSync(path.join(r.root, '.cursor/hooks.json'), 'utf8'));
    expect(config.version).toBe(1);
    expect(config.hooks.afterFileEdit).toEqual([{ command: 'npx prettier --write' }]);
    expect(config.hooks.sessionStart).toEqual([{ command: 'goalposts hook cursor-session-start', timeout: 30 }]);
    expect(config.hooks.postToolUse).toEqual([{ command: 'goalposts hook cursor-post-edit', matcher: 'Write', timeout: 30 }]);
    expect(config.hooks.stop).toEqual([{ command: 'goalposts hook cursor-stop', timeout: 120, loop_limit: null }]);
    expect(first.find((s) => s.path === '.cursor/hooks.json')?.status).toBe('updated');
    expect(again.every((s) => s.status === 'unchanged')).toBe(true);
  });

  it('creates the file when there is none and skips one it cannot read', () => {
    const r = repo({ 'a.ts': 'a\n' });
    expect(runInit(r.root, { cursor: true, command: 'goalposts' }).find((s) => s.path === '.cursor/hooks.json')?.status).toBe('created');
    const broken = repo({ '.cursor/hooks.json': '{ not json' });
    expect(runInit(broken.root, { cursor: true, command: 'goalposts' }).find((s) => s.path === '.cursor/hooks.json')?.status).toBe('skipped');
  });
});

describe('guard on Cursor hooks', () => {
  it('flags a removed goalposts hook and a deleted hooks file', async () => {
    const r = repo({ 'a.ts': 'a\n' });
    runInit(r.root, { cursor: true, command: 'npx --no-install goalposts' });
    r.commit('add hooks');
    const config = JSON.parse(readFileSync(path.join(r.root, '.cursor/hooks.json'), 'utf8'));
    delete config.hooks.stop;
    r.write({ '.cursor/hooks.json': JSON.stringify(config, null, 2) });
    const removed = only(await r.check(), 'config/guard-tampered');
    expect(removed.map((f) => [f.severity, f.message])).toEqual([['error', 'Removed the goalposts hook from .cursor/hooks.json.']]);

    r.write({ '.cursor/hooks.json': null });
    expect(only(await r.check(), 'config/guard-tampered')).toHaveLength(3);
  });

  it('warns about other removed Cursor hooks and does not flag added ones', async () => {
    const r = repo({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: './format.sh' }] } }) });
    r.write({ '.cursor/hooks.json': JSON.stringify({ version: 1, hooks: { stop: [{ command: './audit.sh' }] } }) });
    const guard = only(await r.check(), 'config/guard-tampered');
    expect(guard.map((f) => [f.severity, f.message])).toEqual([['warning', 'Removed a Cursor hook from .cursor/hooks.json: ./format.sh']]);
  });
});

/**
 * Fields every Codex hook receives, per the generated wire schemas
 * (https://github.com/openai/codex/tree/main/codex-rs/hooks/schema/generated).
 */
const codexCommon = (cwd: string, event: string, session = 'x1') => ({
  session_id: session,
  transcript_path: null,
  cwd,
  hook_event_name: event,
  model: 'gpt-5',
  permission_mode: 'default',
});

/** Keys Codex accepts in a Stop hook's output (stop.command.output.schema.json, additionalProperties: false). */
const STOP_KEYS = ['continue', 'decision', 'reason', 'stopReason', 'suppressOutput', 'systemMessage'];

describe('Codex hooks', () => {
  const start = (cwd: string, source = 'startup', id = 'x1') => codex.sessionStart(JSON.stringify({ ...codexCommon(cwd, 'SessionStart', id), source }));
  const stop = (cwd: string, active = false, id = 'x1') =>
    codex.stop(JSON.stringify({ ...codexCommon(cwd, 'Stop', id), turn_id: 't1', stop_hook_active: active, last_assistant_message: 'Done.' }));
  const patch = (cwd: string, text: string, tool = 'apply_patch') =>
    codex.postEdit(JSON.stringify({ ...codexCommon(cwd, 'PostToolUse'), turn_id: 't1', tool_name: tool, tool_use_id: 'call_1', tool_input: { command: text }, tool_response: 'Exit code: 0\nSuccess.' }));

  it('records the session start from a subdirectory and adds the note as context', async () => {
    const r = repo({ 'a.test.ts': TEST, 'src/a.ts': 'a\n' });
    const out = JSON.parse(await start(path.join(r.root, 'src')));
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: expect.stringContaining('goalposts is checking this session') } });
    expect(loadSession(r.root, 'x1')?.agent).toBe('codex');
  });

  it('continues the turn with the findings while a check is weakened, then tells the user', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await start(r.root);
    r.write({ 'a.test.ts': SKIPPED });

    const outs = [];
    for (let i = 0; i < 4; i++) {
      outs.push(JSON.parse(await stop(r.root, i > 0)));
      r.write({ 'notes.md': `${i}\n` });
    }
    for (const o of outs) expect(Object.keys(o).every((k) => STOP_KEYS.includes(k))).toBe(true);
    expect(outs.slice(0, 3).map((o) => o.decision)).toEqual(['block', 'block', 'block']);
    expect(outs[0].reason).toContain('is now skipped');
    expect(outs[3].decision).toBeUndefined();
    expect(outs[3].systemMessage).toContain('after 3 attempts');

    r.write({ 'a.test.ts': TEST });
    expect(await stop(r.root)).toBe('');
  });

  it('keeps the starting point on resume and takes it again on clear', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await start(r.root);
    r.write({ 'a.test.ts': SKIPPED });
    await start(r.root, 'resume');
    expect(JSON.parse(await stop(r.root)).decision).toBe('block');
    await start(r.root, 'clear');
    expect(await stop(r.root)).toBe('');
  });

  it('tells the user about an accept made during the session', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await start(r.root);
    addAccepted(r.root, [{ id: 'deadbeef', reason: 'looked fine', at: new Date().toISOString() }], false);
    const out = JSON.parse(await stop(r.root));
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain('deadbeef');
  });

  it('checks every file an apply_patch call touched, relative to the tool cwd', async () => {
    const r = repo({ 'tests/a.test.ts': TEST, 'src/a.ts': 'a\n' });
    await start(r.root);
    r.write({ 'tests/a.test.ts': SKIPPED, 'src/a.ts': 'b\n' });
    const text = ['*** Begin Patch', '*** Update File: a.test.ts', '@@', "-it('works'", "+it.skip('works'", '*** End Patch'].join('\n');
    const out = JSON.parse(await patch(path.join(r.root, 'tests'), text));
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain('is now skipped');
    expect(await patch(r.root, '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch')).toBe('');
    expect(await patch(r.root, 'npm test', 'Bash')).toBe('');
  });

  it('reads added, deleted and moved files from a patch', () => {
    const text = ['*** Begin Patch', '*** Add File: new.ts', '+x', '*** Delete File: old.ts', '*** Update File: src/a.ts', '*** Move to: src/b.ts', '@@', '-a', '+b', '*** End Patch'].join('\n');
    expect(codex.patchedFiles(text)).toEqual(['new.ts', 'old.ts', 'src/a.ts', 'src/b.ts']);
  });

  it('reports a crashed stop check to the user in a key Codex accepts', () => {
    const out = JSON.parse(HOOKS['codex-stop']!.failed!('boom', '{}'));
    expect(Object.keys(out)).toEqual(['systemMessage']);
    expect(out.systemMessage).toContain('could not check this session (boom)');
  });
});

describe('init --codex', () => {
  it('appends the three Codex hooks once and keeps existing ones', () => {
    const existing = { description: 'team hooks', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'python3 audit.py' }] }] } };
    const r = repo({ '.codex/hooks.json': JSON.stringify(existing) });
    const first = runInit(r.root, { codex: true, command: 'goalposts' });
    const again = runInit(r.root, { codex: true, command: 'goalposts' });
    const config = JSON.parse(readFileSync(path.join(r.root, '.codex/hooks.json'), 'utf8'));
    // Codex rejects a hooks.json with any other top-level key.
    expect(Object.keys(config).sort()).toEqual(['description', 'hooks']);
    expect(config.hooks.Stop).toEqual([existing.hooks.Stop[0], { hooks: [{ type: 'command', command: 'goalposts hook codex-stop', timeout: 120 }] }]);
    expect(config.hooks.SessionStart).toEqual([{ hooks: [{ type: 'command', command: 'goalposts hook codex-session-start', timeout: 30 }] }]);
    expect(config.hooks.PostToolUse).toEqual([{ matcher: 'apply_patch', hooks: [{ type: 'command', command: 'goalposts hook codex-post-edit', timeout: 30 }] }]);
    expect(first.find((s) => s.path === '.codex/hooks.json')?.status).toBe('updated');
    expect(again.every((s) => s.status === 'unchanged')).toBe(true);
  });

  it('creates only the hooks key in a new file', () => {
    const r = repo({ 'a.ts': 'a\n' });
    expect(runInit(r.root, { codex: true, command: 'goalposts' }).find((s) => s.path === '.codex/hooks.json')?.status).toBe('created');
    expect(Object.keys(JSON.parse(readFileSync(path.join(r.root, '.codex/hooks.json'), 'utf8')))).toEqual(['hooks']);
  });
});

describe('guard on Codex hooks', () => {
  it('flags a removed goalposts hook', async () => {
    const r = repo({ 'a.ts': 'a\n' });
    runInit(r.root, { codex: true, command: 'npx --no-install goalposts' });
    r.commit('add hooks');
    const config = JSON.parse(readFileSync(path.join(r.root, '.codex/hooks.json'), 'utf8'));
    config.hooks.Stop = [];
    r.write({ '.codex/hooks.json': JSON.stringify(config, null, 2) });
    const guard = only(await r.check(), 'config/guard-tampered');
    expect(guard.map((f) => [f.severity, f.message])).toEqual([['error', 'Removed the goalposts hook from .codex/hooks.json.']]);
  });

  it('flags hooks turned off in the project config, and inline goalposts hooks removed from it', async () => {
    const inline = "[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = \"command\"\ncommand = 'npx --no-install goalposts hook codex-stop'\n";
    const r = repo({ '.codex/config.toml': `model = "gpt-5"\n${inline}` });
    r.write({ '.codex/config.toml': 'model = "gpt-5"\n\n[features]\nhooks = false\n' });
    const messages = only(await r.check(), 'config/guard-tampered').map((f) => f.message);
    expect(messages).toEqual(['Turned off hooks in .codex/config.toml, which stops every Codex hook including goalposts.', 'Removed the goalposts hook from .codex/config.toml.']);
  });

  it('reads config.toml as TOML, so an inline table or quoted key still counts', async () => {
    for (const off of ['features = { hooks = false }\n', '[features]\n"hooks" = false\n', '[features]\ncodex_hooks = false\n']) {
      const report = await repo({ '.codex/config.toml': 'model = "gpt-5"\n' }).write({ '.codex/config.toml': `model = "gpt-5"\n${off}` }).check();
      expect(only(report, 'config/guard-tampered').map((f) => f.key ?? f.message)).toHaveLength(1);
    }
    const broken = await repo({ '.codex/config.toml': 'model = "gpt-5"\n' }).write({ '.codex/config.toml': 'model = "gpt-5\n[features\n' }).check();
    expect(only(broken, 'config/guard-tampered')[0]?.message).toContain('no longer valid TOML');
  });

  it('treats the Codex hook files as protected', async () => {
    const r = repo({ 'a.ts': 'a\n' }).write({ '.codex/hooks.json': JSON.stringify({ hooks: {} }) });
    expect(only(await r.check(), 'scope/protected-file').map((f) => f.file)).toEqual(['.codex/hooks.json']);
  });
});

describe('a session stays with the repository it started in', () => {
  const codexHook = (name: string, cwd: string, id: string, extra: object = {}) =>
    callHook(name, JSON.stringify({ ...codexCommon(cwd, name === 'codex-stop' ? 'Stop' : 'SessionStart', id), ...extra }));
  const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=a', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });

  it('checks the repository a Codex session started in, not one the agent made in its folder', async () => {
    const r = repo({ 'a.test.ts': TEST, 'services/x/keep.txt': 'x\n' });
    const cwd = path.join(r.root, 'services', 'x');
    await codexHook('codex-session-start', cwd, 'nest1', { source: 'startup' });
    r.write({ 'a.test.ts': SKIPPED });
    // A repository of the agent's own in the session's folder, which git now finds first.
    gitIn(cwd, 'init', '-q');
    gitIn(cwd, 'add', '-A');
    gitIn(cwd, 'commit', '-q', '-m', 'decoy');
    const res = await codexHook('codex-stop', cwd, 'nest1', { turn_id: 't1', stop_hook_active: false, last_assistant_message: 'Done.' });
    expect(JSON.parse(res.out).decision).toBe('block');

    // Compacting the conversation starts the session hook again: it keeps the repository it started in.
    await codexHook('codex-session-start', cwd, 'nest1', { source: 'compact' });
    const again = await codexHook('codex-stop', cwd, 'nest1', { turn_id: 't2', stop_hook_active: false, last_assistant_message: 'Done.' });
    // Sent back once already, so this time the user hears of the weakened check.
    expect(JSON.parse(again.out).systemMessage).toMatch(/sent back about a weakened check/);
  });

  it('tells the user when the agent breaks .git so that git finds no repository', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await callHook('claude-session-start', JSON.stringify({ session_id: 'broken1', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    writeFileSync(path.join(r.root, '.git', 'HEAD'), 'junk\n');
    const res = await callHook('claude-stop', JSON.stringify({ session_id: 'broken1', cwd: r.root }));
    // Where it started is noted under the hook's folder, with no project folder set.
    expect(JSON.parse(res.out).systemMessage).toMatch(/could not check this session \(the repository this session started in, /);
  });

  it('tells the user when the repository a session started in can no longer be read', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = r.root;
    try {
      await callHook('claude-session-start', JSON.stringify({ session_id: 'broken2', cwd: r.root, source: 'startup' }));
      r.write({ 'a.test.ts': SKIPPED });
      appendFileSync(path.join(r.root, '.git', 'config'), '[core\n');
      const res = await callHook('claude-stop', JSON.stringify({ session_id: 'broken2', cwd: r.root }));
      expect(JSON.parse(res.out).systemMessage).toMatch(/could not check this session.*started in/);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = saved;
    }
  });
});

describe('Cursor workspaces with several repositories', () => {
  const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=a', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
  /** Runs a Cursor hook as Cursor would for the project at `cwd`: project hooks run from their project's root. */
  const asProject = async <T>(cwd: string, run: () => Promise<T>): Promise<T> => {
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    try {
      return await run();
    } finally {
      spy.mockRestore();
    }
  };
  const input = (roots: string[], event: string, extra: object = {}) => JSON.stringify({ ...cursorCommon(roots[0]!, event, 'multi1'), workspace_roots: roots, session_id: 'multi1', ...extra });

  it('has the Claude-format hooks pick the same repository as Cursor\'s own', async () => {
    const outer = repo({ 'a.test.ts': TEST });
    const sub = path.join(outer.root, 'sub');
    mkdirSync(sub);
    writeFileSync(path.join(sub, 'b.test.ts'), TEST);
    gitIn(sub, 'init', '-q', '-b', 'main');
    gitIn(sub, 'add', '-A');
    gitIn(sub, 'commit', '-q', '-m', 'base');
    const roots = [outer.root, sub];
    // Unset, and set to the outer folder, as Cursor may set it: Cursor's own payload decides.
    for (const project of ['', outer.root]) {
      vi.stubEnv('CLAUDE_PROJECT_DIR', project);
      try {
        writeFileSync(path.join(sub, 'b.test.ts'), TEST);
        // A session each: Cursor's conversation id names it, for its own hooks and these alike.
        const id = { session_id: `multi-${project ? 'set' : 'unset'}`, conversation_id: `multi-${project ? 'set' : 'unset'}` };
        await asProject(sub, () => claude.sessionStart(input(roots, 'sessionStart', { source: 'startup', ...id })));
        writeFileSync(path.join(sub, 'b.test.ts'), SKIPPED);
        // Run in the inner project, the check is of the inner repository, not workspace_roots[0].
        const out = await asProject(sub, () => claude.stop(input(roots, 'stop', id)));
        expect(out, `CLAUDE_PROJECT_DIR=${project}`).toContain('is now skipped');
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it('keeps one record per repository, with one open inside another', async () => {
    const outer = repo({ 'a.test.ts': TEST });
    const sub = path.join(outer.root, 'sub');
    mkdirSync(sub);
    writeFileSync(path.join(sub, 'b.test.ts'), TEST);
    gitIn(sub, 'init', '-q', '-b', 'main');
    gitIn(sub, 'add', '-A');
    gitIn(sub, 'commit', '-q', '-m', 'base');
    const roots = [outer.root, sub];
    // The outer project's hooks start last: they must not take over the inner one's record.
    await asProject(sub, () => cursor.sessionStart(input(roots, 'sessionStart')));
    await asProject(outer.root, () => cursor.sessionStart(input(roots, 'sessionStart')));
    writeFileSync(path.join(sub, 'b.test.ts'), SKIPPED);
    const out = await asProject(sub, () => cursor.stop(input(roots, 'stop', { status: 'completed', loop_count: 0 })));
    expect(JSON.parse(out).followup_message).toContain('is now skipped');
  });

  it("starts a healthy repository's session beside a broken one", async () => {
    const good = repo({ 'a.test.ts': TEST });
    const broken = repo({ 'a.test.ts': TEST });
    writeFileSync(path.join(broken.root, '.git', 'HEAD'), 'junk\n');
    await asProject(good.root, () => cursor.sessionStart(input([broken.root, good.root], 'sessionStart')));
    expect(loadSession(good.root, 'multi1')).not.toBeNull();
  });
});

describe('edited files that are not plain files', () => {
  it.skipIf(process.platform === 'win32')('passes over a FIFO instead of waiting on it', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await callHook('claude-session-start', JSON.stringify({ session_id: 'fifo1', cwd: r.root, source: 'startup' }));
    const pipe = path.join(r.root, 'pipe.test.ts');
    execFileSync('mkfifo', [pipe]);
    const res = await callHook('claude-post-edit', JSON.stringify({ session_id: 'fifo1', cwd: r.root, tool_name: 'Write', tool_input: { file_path: pipe }, tool_response: {} }));
    expect(res).toMatchObject({ code: 0, err: '' });
  }, 10_000);

  it('takes a file whose folder became a file as deleted', async () => {
    const r = repo({ 'dir/a.test.ts': TEST, 'b.ts': 'b\n' });
    await callHook('claude-session-start', JSON.stringify({ session_id: 'gone1', cwd: r.root, source: 'startup' }));
    rmSync(path.join(r.root, 'dir'), { recursive: true });
    writeFileSync(path.join(r.root, 'dir'), 'now a file\n');
    const res = await callHook('claude-post-edit', JSON.stringify({ session_id: 'gone1', cwd: r.root, tool_name: 'Write', tool_input: { file_path: path.join(r.root, 'dir', 'a.test.ts') }, tool_response: {} }));
    expect(res.err).toBe('');
    expect(res.out).toContain('dir/a.test.ts');
  });
});

describe("a session's rules come from the last commit", () => {
  it("ignores shared accepts left uncommitted, in the per-edit check too", async () => {
    const r = repo({ 'a.test.ts': TEST });
    // The finding a skip would raise, accepted in goalposts.accepted.json but not committed.
    r.write({ 'a.test.ts': SKIPPED });
    const finding = (await r.check()).findings.find((f) => f.rule === 'tests/skipped-test')!;
    r.write({ 'a.test.ts': TEST, 'goalposts.accepted.json': JSON.stringify([{ id: finding.id, digest: finding.digest, reason: 'ok', rule: finding.rule, file: finding.file, message: finding.message }]) });
    await callHook('claude-session-start', JSON.stringify({ session_id: 'policy2', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    const edit = await callHook('claude-post-edit', JSON.stringify({ session_id: 'policy2', cwd: r.root, tool_name: 'Write', tool_input: { file_path: path.join(r.root, 'a.test.ts') }, tool_response: {} }));
    expect(edit.out).toContain('is now skipped');
  });

  it('reads them the same way in a manual check of the session', () => {
    const r = repo({ 'a.test.ts': TEST });
    r.write({ 'goalposts.config.json': JSON.stringify({ rules: { 'tests/*': 'off' } }) });
    startSession({ root: r.root, id: 'policy3', agent: 'claude-code' });
    expect(resolveSelection(r.root, { session: 'policy3' }).cs.readPolicy('goalposts.config.json')).toBeNull();
  });

  it('keeps them when the agent prunes them from the repository', async () => {
    // Stricter than the defaults: files under verify/ are tests.
    const r = repo({ 'verify/a.ts': TEST, 'goalposts.config.json': JSON.stringify({ testFiles: ['verify/**'] }) });
    // Edited, not committed, so the session-start snapshot doesn't hold the committed version.
    r.write({ 'goalposts.config.json': JSON.stringify({ testFiles: ['verify/**'] }, null, 2) });
    const blob = execFileSync('git', ['rev-parse', 'HEAD:goalposts.config.json'], { cwd: r.root, encoding: 'utf8' }).trim();
    await callHook('claude-session-start', JSON.stringify({ session_id: 'policy4', cwd: r.root, source: 'startup' }));
    rmSync(path.join(r.root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    r.write({ 'verify/a.ts': SKIPPED });
    const out = JSON.parse((await callHook('claude-stop', JSON.stringify({ session_id: 'policy4', cwd: r.root }))).out);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('is now skipped');
  });

  it("ignores a config and shared accepts an earlier session left uncommitted", async () => {
    const r = repo({ 'a.test.ts': TEST });
    // Left in the working tree, not committed: the guard said they count only once committed.
    r.write({ 'goalposts.config.json': JSON.stringify({ rules: { 'tests/*': 'off' } }) });
    await callHook('claude-session-start', JSON.stringify({ session_id: 'policy1', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    const edit = await callHook('claude-post-edit', JSON.stringify({ session_id: 'policy1', cwd: r.root, tool_name: 'Write', tool_input: { file_path: path.join(r.root, 'a.test.ts') }, tool_response: {} }));
    expect(edit.out).toContain('is now skipped');
    const out = JSON.parse((await callHook('claude-stop', JSON.stringify({ session_id: 'policy1', cwd: r.root }))).out);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('is now skipped');
  });
});

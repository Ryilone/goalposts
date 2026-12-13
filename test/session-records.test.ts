import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { sessionStart, stop } from '../src/hooks/claude.js';
import * as codex from '../src/hooks/codex.js';
import { runChecks } from '../src/engine.js';
import { git, SESSION_SNAPSHOT, snapshotWorktree } from '../src/git.js';
import { resolveSelection } from '../src/selection.js';
import { addAccepted, loadSession, privateStateHome, saveSession, trustedDir, updateSession } from '../src/store.js';
import * as cursor from '../src/hooks/cursor.js';
import { callHook } from '../src/hooks/index.js';
import { repo, tempDir } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

describe('session records', () => {
  it('reads the rules of a record from an older goalposts from the last commit, and says so', async () => {
    const r = repo({ 'a.test.ts': TEST });
    // Uncommitted when that session started: it turned the test rules off.
    r.write({ 'goalposts.config.json': '{ "rules": { "tests/*": "off" } }\n' });
    saveSession(r.root, { id: 'old1', baseTree: snapshotWorktree(r.root, SESSION_SNAPSHOT), startedAt: '2026-12-01T00:00:00.000Z', agent: 'claude-code', blocks: 0 });
    r.write({ 'a.test.ts': SKIPPED });
    const out = JSON.parse(await stop(JSON.stringify({ session_id: 'old1', cwd: r.root })));
    expect(out.decision).toBe('block');
    expect(out.systemMessage).toContain('started under an older goalposts');
  });

  it('starts a session with no id over at each new start, rather than taking the last one up', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = (extra: object = {}) => JSON.stringify({ cwd: r.root, ...extra });
    await sessionStart(input({ source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    // A new session, also without an id: what the last one left is its starting point.
    await sessionStart(input({ source: 'startup' }));
    expect(await stop(input())).toBe('');
    // A resumed one keeps it.
    r.write({ 'a.test.ts': null });
    await sessionStart(input({ source: 'resume' }));
    expect(JSON.parse(await stop(input())).decision).toBe('block');
  });

  it("doesn't report the accepts a record from an older goalposts had already seen as new", async () => {
    const r = repo({ 'a.test.ts': TEST });
    const entry = { id: 'abcdef12', digest: `abcdef12${'0'.repeat(32)}`, rule: 'tests/skipped-test', file: 'a.test.ts', message: 'm', reason: 'known', at: '2026-12-01T00:00:00.000Z' };
    addAccepted(r.root, [entry], false);
    // It listed accepts by their short ids.
    saveSession(r.root, { id: 'old2', baseTree: snapshotWorktree(r.root, SESSION_SNAPSHOT), startedAt: '2026-12-01T00:00:00.000Z', agent: 'claude-code', blocks: 0, acceptedSeen: ['abcdef12'] });
    const out = await stop(JSON.stringify({ session_id: 'old2', cwd: r.root }));
    expect(out).not.toContain('accepted during this session');
    // A later accept whose id is the same 8 characters is new all the same.
    addAccepted(r.root, [{ ...entry, digest: `abcdef12${'1'.repeat(32)}`, reason: 'later' }], false);
    expect(await stop(JSON.stringify({ session_id: 'old2', cwd: r.root }))).toContain('accepted during this session');
  });

  it('pins the rules of a record from an older goalposts when the session is resumed, before the agent commits any', async () => {
    const r = repo({ 'a.test.ts': TEST });
    saveSession(r.root, { id: 'old3', baseTree: snapshotWorktree(r.root, SESSION_SNAPSHOT), startedAt: '2026-12-01T00:00:00.000Z', agent: 'claude-code', blocks: 0 });
    await sessionStart(JSON.stringify({ session_id: 'old3', cwd: r.root, source: 'resume' }));
    // Then it commits rules that turn the test checks off, and skips the test.
    r.write({ 'goalposts.config.json': '{ "rules": { "tests/*": "off" } }\n' }).commit('rules');
    r.write({ 'a.test.ts': SKIPPED });
    // Sent back for the skip itself, not only for the changed rules.
    expect(JSON.parse(await stop(JSON.stringify({ session_id: 'old3', cwd: r.root }))).reason).toContain('a.test.ts');
  });

  it("checks such a session with the last commit's rules when the CLI checks it first, and leaves keeping them to its hooks", async () => {
    const r = repo({ 'a.test.ts': TEST, 'pkg/b.ts': 'x\n' });
    saveSession(r.root, { id: 'old4', baseTree: snapshotWorktree(r.root, SESSION_SNAPSHOT), startedAt: '2026-12-01T00:00:00.000Z', agent: 'claude-code', blocks: 0 });
    // Rules left uncommitted that turn the test rules off: not the session's.
    r.write({ 'goalposts.config.json': '{ "rules": { "tests/*": "off" } }\n', 'a.test.ts': SKIPPED });
    const resolved = resolveSelection(r.root, { session: 'old4' });
    expect(resolved.notes?.join('')).toContain('started under an older goalposts');
    const { report } = await runChecks(resolved.cs, {});
    expect(report.findings.map((f) => f.rule)).toContain('tests/skipped-test');
    // Not kept: the CLI doesn't know which folder Cursor opened, whose hooks file belongs in the pin.
    expect(loadSession(r.root, 'old4')!.policyTree).toBeUndefined();
    // The session's next hook keeps them, and says so.
    vi.stubEnv('CLAUDE_PROJECT_DIR', r.root);
    try {
      const out = JSON.parse(await stop(JSON.stringify({ session_id: 'old4', cwd: r.root })));
      expect(out.decision).toBe('block');
      expect(out.systemMessage).toContain('started under an older goalposts');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(loadSession(r.root, 'old4')!.policyTree).toBeDefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports when only the folder for recording session roots is read-only', async () => {
    const r = repo({ 'a.ts': '1\n' });
    const dir = path.join(privateStateHome(), 'session-roots');
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    try {
      const input = JSON.stringify({ session_id: 'readonly', cwd: r.root, source: 'startup' });
      const result = await callHook('claude-session-start', input);
      expect(result.err).toContain('session-roots');
      expect(result.out).toBe('');
      expect(loadSession(r.root, 'readonly')).toBeNull();
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("says when a session's start never finished its snapshot, once it can't still be running", async () => {
    const r = repo({ 'a.test.ts': TEST });
    const head = snapshotWorktree(r.root, SESSION_SNAPSHOT);
    saveSession(r.root, { id: 'cut', baseTree: head, policyTree: head, startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), agent: 'claude-code', blocks: 0, starting: 'tok', generation: 'tok' });
    const out = JSON.parse(await stop(JSON.stringify({ session_id: 'cut', cwd: r.root })));
    expect(out.systemMessage).toContain("start hadn't finished recording the working tree");
    expect(loadSession(r.root, 'cut')?.starting).toBeUndefined();
    expect(await stop(JSON.stringify({ session_id: 'cut', cwd: r.root }))).toBe('');
  });
});

describe('a session with no id', () => {
  it('keeps the repository it started in, though the agent makes one in its folder', async () => {
    const r = repo({ 'a.test.ts': TEST, 'pkg/b.ts': 'b\n' });
    const pkg = path.join(r.root, 'pkg');
    await codex.sessionStart(JSON.stringify({ cwd: pkg, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    git(pkg, ['init', '-q']);
    expect(JSON.parse(await codex.stop(JSON.stringify({ cwd: pkg }))).decision).toBe('block');
  });

  it('starts over at a start that says nothing of resuming', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await sessionStart(JSON.stringify({ cwd: r.root }));
    r.write({ 'a.test.ts': SKIPPED });
    await sessionStart(JSON.stringify({ cwd: r.root }));
    expect(await stop(JSON.stringify({ cwd: r.root }))).toBe('');
  });

  it("takes over at once a lock left by a hook that is gone, and removes only its own", () => {
    const r = repo({ 'a.ts': '1\n' });
    saveSession(r.root, { id: 'lk1', baseTree: 'x', startedAt: new Date().toISOString(), agent: 'claude-code', blocks: 0 });
    const lock = path.join(trustedDir(r.root), 'sessions', 'lk1.json.lock');
    // Left by a process that has exited, a moment ago.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(lock, JSON.stringify({ pid: gone, host: os.hostname(), token: 'old' }));
    const began = Date.now();
    expect(updateSession(r.root, 'lk1', (now) => (now ? { ...now, blocks: 1 } : now))?.blocks).toBe(1);
    expect(Date.now() - began).toBeLessThan(5000);
    // Taken over while held, by a hook that found it left behind: that one's lock stays.
    updateSession(r.root, 'lk1', (now) => {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'theirs' }));
      return now;
    });
    expect(readdirSync(path.dirname(lock))).toContain('lk1.json.lock');
  });

  it.skipIf(process.platform === 'win32')('keeps every write when the hooks of one session change its record at once', async () => {
    const r = repo({ 'a.ts': '1\n' });
    saveSession(r.root, { id: 'lk2', baseTree: 'x', startedAt: new Date().toISOString(), agent: 'claude-code', blocks: 0 });
    // Separate processes, as hooks are: the source loaded by Node, which strips the types, with
    // imports of ./x.js taken as ./x.ts.
    const dir = tempDir();
    writeFileSync(path.join(dir, 'hook.mjs'), [
      "import { registerHooks } from 'node:module';",
      "import { existsSync } from 'node:fs';",
      "import { fileURLToPath } from 'node:url';",
      'registerHooks({ resolve(spec, ctx, next) {',
      "  if (spec.startsWith('.') && spec.endsWith('.js') && ctx.parentURL?.startsWith('file:')) {",
      "    const ts = new URL(spec.replace(/\\.js$/, '.ts'), ctx.parentURL);",
      '    if (existsSync(fileURLToPath(ts))) return next(ts.href, ctx);',
      '  }',
      '  return next(spec, ctx);',
      '} });',
    ].join('\n'));
    const store = new URL('../src/store.ts', import.meta.url).href;
    // Each holds the record a moment between reading and writing it, so the six overlap.
    writeFileSync(path.join(dir, 'hook-run.mjs'), [
      `const { updateSession } = await import(${JSON.stringify(store)});`,
      'const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);',
      "for (let i = 0; i < 20; i++) updateSession(process.argv[2], 'lk2', (now) => (pause(), now && { ...now, blocks: now.blocks + 1 }));",
    ].join('\n'));
    const runs = Array.from({ length: 6 }, () => new Promise<number | null>((done, fail) => {
      const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(dir, 'hook.mjs')).href, path.join(dir, 'hook-run.mjs'), r.root], { stdio: ['ignore', 'ignore', 'inherit'] });
      child.on('error', fail).on('exit', done);
    }));
    expect(await Promise.all(runs)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(loadSession(r.root, 'lk2')?.blocks).toBe(120);
    expect(readdirSync(path.join(trustedDir(r.root), 'sessions')).filter((f) => f.includes('.lock'))).toEqual([]);
  }, 60_000);

  it("tells the user, rather than finding the repository again, when the record of where a session started is damaged", async () => {
    const r = repo({ 'a.test.ts': TEST });
    vi.stubEnv('CLAUDE_PROJECT_DIR', r.root);
    try {
      await sessionStart(JSON.stringify({ session_id: 'dm1', cwd: r.root, source: 'startup' }));
      const dir = path.join(privateStateHome(), 'session-roots');
      for (const f of readdirSync(dir)) writeFileSync(path.join(dir, f), '{"root": "/somewh');
      r.write({ 'a.test.ts': SKIPPED });
      const { out } = await callHook('claude-stop', JSON.stringify({ session_id: 'dm1', cwd: r.root }));
      expect(out ? JSON.parse(out).systemMessage : 'nothing said').toMatch(/could not check this session \(the record of where this session started is damaged/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("has the Claude-format hooks under Cursor find where Cursor's own noted the session started", async () => {
    const r = repo({ 'a.test.ts': TEST });
    const common = { conversation_id: 'cm1', generation_id: 'g1', model: 'm', cursor_version: '3.12.10', workspace_roots: [r.root], user_email: null, transcript_path: null };
    await cursor.sessionStart(JSON.stringify({ ...common, hook_event_name: 'sessionStart', session_id: 'cm1' }));
    writeFileSync(path.join(r.root, '.git', 'HEAD'), 'junk\n');
    const { out } = await callHook('claude-stop', JSON.stringify({ ...common, hook_event_name: 'stop', status: 'completed', loop_count: 0, session_id: 'cm1' }));
    expect(out ? JSON.parse(out).systemMessage : 'nothing said').toMatch(/could not check this session \(the repository this session started in, /);
  });
});

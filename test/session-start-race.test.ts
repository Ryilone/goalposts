import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/store.js';

/**
 * Each runs once: `during` inside the next working-tree snapshot, a hook that arrives while another
 * is taking it; `before` just before a start first writes its record (once its rules are pinned); `policy`
 * just after the rules are next read from a tree.
 */
const race = vi.hoisted(() => ({ during: null as null | (() => void), before: null as null | (() => void), policy: null as null | (() => void) }));
vi.mock('../src/git.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/git.js')>();
  const once = (k: 'during' | 'before' | 'policy') => {
    const run = race[k];
    race[k] = null;
    run?.();
  };
  return {
    ...real,
    snapshotWorktree: (...args: Parameters<typeof real.snapshotWorktree>) => {
      once('during');
      return real.snapshotWorktree(...args);
    },
    pinPaths: (...args: Parameters<typeof real.pinPaths>) => {
      const out = real.pinPaths(...args);
      once('before');
      return out;
    },
    readPolicyBlob: (...args: Parameters<typeof real.readPolicyBlob>) => {
      const out = real.readPolicyBlob(...args);
      once('policy');
      return out;
    },
  };
});

const { sessionStart, stop } = await import('../src/hooks/cursor.js');
const claude = await import('../src/hooks/claude.js');
const cursor = await import('../src/hooks/cursor.js');
const codex = await import('../src/hooks/codex.js');
const { git, resolveTree } = await import('../src/git.js');
const { addAccepted, loadSession, updateSession } = await import('../src/store.js');
const { resolveSelection } = await import('../src/selection.js');
const { runChecks } = await import('../src/engine.js');
const { outsideTemp, PROJECT_IN_TEMP, repo } = await import('./helpers.js');

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

describe('a hook that arrives while the session start is still taking its snapshot', () => {
  it('finds the session already recorded, and a commit made meanwhile is checked', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const head = resolveTree(r.root, 'HEAD');
    let seen: Session | null = null;
    race.during = () => {
      // The agent commits before the snapshot is in (Cursor doesn't wait for the start).
      r.write({ 'a.test.ts': SKIPPED }).commit('skip');
      seen = loadSession(r.root, 'c1');
    };
    const common = { conversation_id: 'c1', generation_id: 'g1', model: 'm', cursor_version: '3.12.10', workspace_roots: [r.root], user_email: null, transcript_path: null };
    await sessionStart(JSON.stringify({ ...common, hook_event_name: 'sessionStart', session_id: 'c1', is_background_agent: false, composer_mode: 'agent' }));
    expect(seen).not.toBeNull();
    expect(seen!.baseTree).toBe(head);
    expect(seen!.policyTree).toBeDefined();
    // The snapshot may hold the commit: the session starts at the commit it started on instead.
    const done = loadSession(r.root, 'c1');
    expect(done).not.toBeNull();
    expect(done!.starting).toBeUndefined();
    expect(done!.baseTree).toBe(head);
    // Cursor shows the user its notes from stderr.
    const said: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((s) => (said.push(String(s)), true));
    try {
      const out = JSON.parse(await stop(JSON.stringify({ ...common, hook_event_name: 'stop', status: 'completed', loop_count: 0 })));
      expect(out.followup_message).toContain('a.test.ts');
    } finally {
      spy.mockRestore();
    }
    expect(said.join('')).toContain('while this session was starting');
  });
});

describe('a session start that comes while a stop is checking', () => {
  it('is kept: the stop writes its counts into the record it read, not over a new one', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 's1', cwd: r.root, ...extra });
    await claude.sessionStart(input({ source: 'startup' }));
    const first = loadSession(r.root, 's1')!;
    r.write({ 'a.test.ts': SKIPPED });
    // /clear, while the stop takes its snapshot.
    race.during = () => void claude.sessionStart(input({ source: 'clear' }));
    expect(JSON.parse(await claude.stop(input())).decision).toBe('block');
    const now = loadSession(r.root, 's1')!;
    expect(now.baseTree).not.toBe(first.baseTree);
    expect(now.blocks).toBe(0);
    // Checked from the new start: the skip was there already.
    expect(await claude.stop(input())).toBe('');
  });
});

describe('hooks of one session that run at once', () => {
  const common = (r: { root: string }, id: string) => ({ conversation_id: id, generation_id: 'g1', model: 'm', cursor_version: '3.12.10', workspace_roots: [r.root], user_email: null, transcript_path: null });
  const quiet = () => vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

  it('make the start the start, over a record another hook rebuilt while it got ready', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const head = resolveTree(r.root, 'HEAD');
    // The agent commits a skip, and an edit hook finds no record yet: it rebuilds one from HEAD.
    race.before = () => {
      r.write({ 'a.test.ts': SKIPPED }).commit('skip');
      void cursor.postEdit(JSON.stringify({ ...common(r, 'rb1'), hook_event_name: 'postToolUse', tool_name: 'Write', tool_input: { file_path: 'a.test.ts' }, cwd: r.root }));
    };
    await cursor.sessionStart(JSON.stringify({ ...common(r, 'rb1'), hook_event_name: 'sessionStart', session_id: 'rb1' }));
    const s = loadSession(r.root, 'rb1')!;
    expect(s.rebuilt).toBeFalsy();
    expect(s.baseTree).toBe(head);
    const spy = quiet();
    try {
      expect(JSON.parse(await cursor.stop(JSON.stringify({ ...common(r, 'rb1'), hook_event_name: 'stop', status: 'completed', loop_count: 0 }))).followup_message).toContain('a.test.ts');
    } finally {
      spy.mockRestore();
    }
  });

  it("keep the last commit as the start when the agent was at work during the start's snapshot", async () => {
    const r = repo({ 'a.test.ts': TEST });
    const head = resolveTree(r.root, 'HEAD');
    // An edit, not committed, that the snapshot would take as how the session started.
    race.during = () => {
      r.write({ 'a.test.ts': SKIPPED });
      void cursor.postEdit(JSON.stringify({ ...common(r, 'ov1'), hook_event_name: 'postToolUse', tool_name: 'Write', tool_input: { file_path: 'a.test.ts' }, cwd: r.root }));
    };
    await cursor.sessionStart(JSON.stringify({ ...common(r, 'ov1'), hook_event_name: 'sessionStart', session_id: 'ov1' }));
    expect(loadSession(r.root, 'ov1')!.baseTree).toBe(head);
    const said: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((t) => (said.push(String(t)), true));
    try {
      expect(JSON.parse(await cursor.stop(JSON.stringify({ ...common(r, 'ov1'), hook_event_name: 'stop', status: 'completed', loop_count: 0 }))).followup_message).toContain('a.test.ts');
    } finally {
      spy.mockRestore();
    }
    expect(said.join('')).toContain('already at work while this session was starting');
  });

  it.each([0, 5])('keep the later of two restarts begun %i ms apart, whichever writes first', async (apart) => {
    const r = repo({ 'a.test.ts': TEST });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'rs1', cwd: r.root, ...extra });
    await claude.sessionStart(input({ source: 'startup' }));
    let later: ReturnType<typeof loadSession> = null;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // A second /clear runs whole while the first is still getting ready.
      race.before = () => {
        vi.setSystemTime(Date.now() + apart);
        void claude.sessionStart(input({ source: 'clear' }));
        later = loadSession(r.root, 'rs1');
      };
      await claude.sessionStart(input({ source: 'clear' }));
      expect(later).not.toBeNull();
      expect(loadSession(r.root, 'rs1')!.generation).toBe(later!.generation);
    } finally {
      vi.useRealTimers();
    }
  });

  it('send the agent back once for one change, when two stops check it at once', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'two1', cwd: r.root, ...extra });
    await claude.sessionStart(input({ source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    let second: Promise<string> | null = null;
    race.during = () => {
      second = claude.stop(input());
    };
    const first = await claude.stop(input());
    const outs = [first, await second!].map((o) => (o ? (JSON.parse(o) as { decision?: string }) : {}));
    expect(outs.filter((o) => o.decision === 'block')).toHaveLength(1);
    expect(loadSession(r.root, 'two1')!.blocks).toBe(1);
  });

  it('start a fresh count after a stop sees the original working tree again', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = JSON.stringify({ session_id: 'reset', cwd: r.root });
    await claude.sessionStart(input);
    r.write({ 'a.test.ts': SKIPPED });
    expect(JSON.parse(await claude.stop(input)).decision).toBe('block');
    r.write({ 'a.test.ts': TEST });
    expect(await claude.stop(input)).toBe('');
    expect(loadSession(r.root, 'reset')?.blocks).toBe(0);
    expect(loadSession(r.root, 'reset')?.lastBlockedTree).toBeUndefined();
    r.write({ 'a.test.ts': SKIPPED });
    const again = JSON.parse(await claude.stop(input));
    expect(again.decision).toBe('block');
    expect(again.reason).toContain('check 1 of 3');
  });

  it('leave a concurrent block in place when the clean stop finishes last', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = JSON.stringify({ session_id: 'overlap', cwd: r.root });
    await claude.sessionStart(input);
    // Another stop publishes its decision after the clean stop has read the record.
    race.during = () => {
      updateSession(r.root, 'overlap', (now) => now && { ...now, blocks: 1, lastBlockedTree: 'another-tree' });
    };
    expect(await claude.stop(input)).toBe('');
    expect(loadSession(r.root, 'overlap')).toMatchObject({ blocks: 1, lastBlockedTree: 'another-tree' });
  });

  it('match findings against the accepts the user is told about, not one made during the check', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'acc1', cwd: r.root, ...extra });
    await claude.sessionStart(input({ source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    const { report } = await runChecks(resolveSelection(r.root, { session: 'acc1' }).cs, {});
    const f = report.findings.find((x) => x.rule === 'tests/skipped-test')!;
    // Accepted while the stop takes its snapshot, after it read the accepts to tell the user.
    race.during = () => addAccepted(r.root, [{ id: f.id, digest: f.digest, reason: 'made by the agent', at: new Date().toISOString() }], false);
    const out = await claude.stop(input());
    expect(out ? JSON.parse(out).decision : 'nothing said').toBe('block');
    // And the next stop tells the user about it.
    expect(JSON.parse(await claude.stop(input())).systemMessage).toContain('made by the agent');
  });

  it.skipIf(PROJECT_IN_TEMP || process.platform === 'win32')("read Cursor's hooks file from one commit, though HEAD moves between reads", () => {
    const bin = outsideTemp();
    writeFileSync(path.join(bin, 'goalposts'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
    try {
      const r = repo({ 'a.test.ts': TEST });
      const hooks = (withStop: boolean) => JSON.stringify({ version: 1, hooks: withStop ? { stop: [{ command: 'goalposts hook cursor-stop', timeout: 120, loop_limit: null }] } : {} });
      r.write({ '.cursor/hooks.json': hooks(true) }).commit('hooks');
      expect(cursor.hasCursorHook(r.root, 'cursor-stop', undefined, r.root)).toBe(true);
      // With no record of the session's rules, from HEAD: then HEAD and the file both drop the stop hook.
      race.policy = () => r.write({ '.cursor/hooks.json': hooks(false) }).commit('no stop hook');
      expect(cursor.hasCursorHook(r.root, 'cursor-stop', undefined, r.root)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('a session start in a sparse checkout that has to fall back to the last commit', () => {
  it("doesn't read the files the checkout keeps off the disk as deleted", async () => {
    const r = repo({ 'keep/a.ts': '1\n', 'away/b.test.ts': TEST });
    git(r.root, ['sparse-checkout', 'set', 'keep']);
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'sp1', cwd: r.root, ...extra });
    // A commit during the snapshot: the start keeps the last commit.
    race.during = () => r.write({ 'keep/a.ts': '2\n' }).commit('during');
    await claude.sessionStart(input({ source: 'startup' }));
    const out = await claude.stop(input());
    const parsed = out ? (JSON.parse(out) as { decision?: string; reason?: string; systemMessage?: string }) : {};
    expect(parsed.decision).toBeUndefined();
    expect(parsed.systemMessage).toContain('while this session was starting');
    expect(parsed.systemMessage ?? '').not.toContain('away/');
  });
});

describe('a session start in a sparse checkout, when the agent hides a file it deleted', () => {
  it('still counts it as deleted, from what the last snapshot saw on disk', async () => {
    const r = repo({ 'keep/a.ts': '1\n', 'keep/c.test.ts': TEST, 'away/b.test.ts': TEST });
    git(r.root, ['sparse-checkout', 'set', 'keep']);
    const input = (id: string, extra: object = {}) => JSON.stringify({ session_id: id, cwd: r.root, ...extra });
    // An earlier session: goalposts' own index sees keep/c.test.ts on disk.
    await claude.sessionStart(input('sh0', { source: 'startup' }));
    // The test deleted and marked as kept away by the sparse checkout, in the repository's index.
    git(r.root, ['update-index', '--skip-worktree', 'keep/c.test.ts']);
    rmSync(path.join(r.root, 'keep', 'c.test.ts'));
    race.during = () => r.write({ 'keep/a.ts': '2\n' }).commit('during');
    await claude.sessionStart(input('sh1', { source: 'startup' }));
    const out = await claude.stop(input('sh1'));
    const parsed = out ? (JSON.parse(out) as { decision?: string; reason?: string }) : {};
    expect(parsed.decision).toBe('block');
    expect(parsed.reason).toContain('keep/c.test.ts');
    expect(parsed.reason).not.toContain('away/');
  });
});

describe('sessions with no id', () => {
  it('keep a record per folder, so a start in another folder of the repository leaves this one as it was', async () => {
    const r = repo({ 'app/a.test.ts': TEST, 'lib/b.ts': 'x\n' });
    const app = path.join(r.root, 'app');
    const lib = path.join(r.root, 'lib');
    await codex.sessionStart(JSON.stringify({ cwd: app, source: 'startup', hook_event_name: 'SessionStart' }));
    r.write({ 'app/a.test.ts': SKIPPED });
    await codex.sessionStart(JSON.stringify({ cwd: lib, source: 'startup', hook_event_name: 'SessionStart' }));
    const out = await codex.stop(JSON.stringify({ cwd: app, hook_event_name: 'Stop' }));
    expect(out ? JSON.parse(out).decision : 'nothing said').toBe('block');
  });
});

import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/store.js';

/** Runs once, inside the next working-tree snapshot: a hook that arrives while another is taking it. */
const race = vi.hoisted(() => ({ during: null as null | (() => void) }));
vi.mock('../src/git.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/git.js')>();
  return {
    ...real,
    snapshotWorktree: (...args: Parameters<typeof real.snapshotWorktree>) => {
      const during = race.during;
      race.during = null;
      during?.();
      return real.snapshotWorktree(...args);
    },
  };
});

const { sessionStart, stop } = await import('../src/hooks/cursor.js');
const claude = await import('../src/hooks/claude.js');
const { resolveTree } = await import('../src/git.js');
const { loadSession } = await import('../src/store.js');
const { repo } = await import('./helpers.js');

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

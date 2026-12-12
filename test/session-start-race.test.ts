import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/store.js';

/** Runs once, inside the next working-tree snapshot: a hook that arrives while the start is still taking it. */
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

const { sessionStart } = await import('../src/hooks/cursor.js');
const { resolveTree } = await import('../src/git.js');
const { loadSession } = await import('../src/store.js');
const { repo } = await import('./helpers.js');

describe('a hook that arrives while the session start is still taking its snapshot', () => {
  it('finds the session already recorded, starting at the commit it started on', async () => {
    const r = repo({ 'a.test.ts': "it('works', () => {});\n" });
    const head = resolveTree(r.root, 'HEAD');
    let seen: Session | null = null;
    race.during = () => {
      // The agent commits before the snapshot is in (Cursor doesn't wait for the start).
      r.write({ 'a.test.ts': "it.skip('works', () => {});\n" }).commit('skip');
      seen = loadSession(r.root, 'c1');
    };
    const common = { conversation_id: 'c1', generation_id: 'g1', model: 'm', hook_event_name: 'sessionStart', cursor_version: '3.12.10', workspace_roots: [r.root], user_email: null, transcript_path: null };
    await sessionStart(JSON.stringify({ ...common, session_id: 'c1', is_background_agent: false, composer_mode: 'agent' }));
    expect(seen).not.toBeNull();
    expect(seen!.baseTree).toBe(head);
    expect(seen!.policyTree).toBeDefined();
    // Once the snapshot is in, it is the starting point, and the record is no longer marked as starting.
    expect(loadSession(r.root, 'c1')?.starting).toBeUndefined();
  });
});

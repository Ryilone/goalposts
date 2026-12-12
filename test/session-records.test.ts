import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sessionStart, stop } from '../src/hooks/claude.js';
import * as codex from '../src/hooks/codex.js';
import { git, SESSION_SNAPSHOT, snapshotWorktree } from '../src/git.js';
import { resolveSelection } from '../src/selection.js';
import { addAccepted, loadSession, saveSession } from '../src/store.js';
import { repo } from './helpers.js';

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

  it('pins them, and says so, when the CLI checks such a session first', () => {
    const r = repo({ 'a.test.ts': TEST });
    saveSession(r.root, { id: 'old4', baseTree: snapshotWorktree(r.root, SESSION_SNAPSHOT), startedAt: '2026-12-01T00:00:00.000Z', agent: 'claude-code', blocks: 0 });
    const resolved = resolveSelection(r.root, { session: 'old4' });
    expect(resolved.notes?.join('')).toContain('started under an older goalposts');
    const pinned = loadSession(r.root, 'old4')!;
    expect(pinned.policyTree).toBeDefined();
    expect(pinned.policyTree).toBe(resolved.session?.policyTree);
    expect(pinned.policyLater).toBe(true);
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
});

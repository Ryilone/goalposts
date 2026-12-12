import { describe, expect, it } from 'vitest';
import { sessionStart, stop } from '../src/hooks/claude.js';
import { SESSION_SNAPSHOT, snapshotWorktree } from '../src/git.js';
import { addAccepted, saveSession } from '../src/store.js';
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
  });
});

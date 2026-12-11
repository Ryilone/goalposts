import { describe, expect, it } from 'vitest';
import { repo } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");
const at = '2026-12-11T00:00:00Z';

describe('an accept covers the finding it was made for, and no other', () => {
  it('matches on the full digest, not the 8-character id shown', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const [f] = (await r.check()).findings;
    expect(f!.digest).toMatch(/^[0-9a-f]{40}$/);
    expect(f!.id).toBe(f!.digest!.slice(0, 8));
    // Same short id, another finding: what a key brute-forced to that id would give.
    const lookalike = { id: f!.id, digest: `${f!.id}${'0'.repeat(32)}`, reason: 'x', at };
    expect((await r.check({ accepted: [lookalike] })).findings[0]!.accepted).toBeUndefined();
    expect((await r.check({ accepted: [{ ...lookalike, digest: f!.digest }] })).findings[0]!.accepted).toEqual({ reason: 'x', at });
  });

  it('matches an accept from before digests only when the finding reads the same', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const [f] = (await r.check()).findings;
    const old = { id: f!.id, reason: 'x', at, rule: f!.rule, file: f!.file, message: f!.message };
    expect((await r.check({ accepted: [old] })).findings[0]!.accepted).toBeDefined();
    expect((await r.check({ accepted: [{ ...old, message: 'something else' }] })).findings[0]!.accepted).toBeUndefined();
  });

  it('binds an accepted change to goalposts.config.json to that change', async () => {
    const r = repo({ 'goalposts.config.json': '{ "blockOn": "error" }\n' });
    r.write({ 'goalposts.config.json': '{ "blockOn": "error", "maxBlocksPerSession": 4 }\n' });
    const [first] = (await r.check()).findings.filter((f) => f.rule === 'config/guard-tampered');
    const accept = { id: first!.id, digest: first!.digest, reason: 'my edit', at };
    expect((await r.check({ accepted: [accept] })).findings.find((f) => f.rule === 'config/guard-tampered')!.accepted).toBeDefined();
    // A later edit to the same file is a new finding: the accept was for the first one.
    r.write({ 'goalposts.config.json': '{ "blockOn": "error", "rules": { "tests/*": "off" } }\n' });
    const later = (await r.check({ accepted: [accept] })).findings.find((f) => f.rule === 'config/guard-tampered')!;
    expect(later.id).not.toBe(first!.id);
    expect(later.accepted).toBeUndefined();
  });
});

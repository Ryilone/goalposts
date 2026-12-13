import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { findingDigest, legacyFindingId, runChecks } from '../src/engine.js';
import { resolveSelection } from '../src/selection.js';
import { acceptedFile, addAccepted, loadAccepted } from '../src/store.js';
import { only, repo } from './helpers.js';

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
    // The id goalposts 0.2 gave this finding, which its accepts carry.
    const old = { id: legacyFindingId(f!.rule, f!.file, 'test:works'), reason: 'x', at, rule: f!.rule, file: f!.file, message: f!.message };
    expect(old.id).not.toBe(f!.id);
    expect((await r.check({ accepted: [old] })).findings[0]!.accepted).toBeDefined();
    expect((await r.check({ accepted: [{ ...old, message: 'something else' }] })).findings[0]!.accepted).toBeUndefined();
    // Every one of the three has to be there: an entry with the id alone covers nothing.
    for (const field of ['rule', 'file', 'message'] as const) {
      const { [field]: _, ...partial } = old;
      expect((await r.check({ accepted: [partial] })).findings[0]!.accepted, field).toBeUndefined();
    }
    // Nor does the new id with the old fields.
    expect((await r.check({ accepted: [{ ...old, id: f!.id }] })).findings[0]!.accepted).toBeUndefined();
  });

  it('drops an old accept of a whole-file finding, which named no version of the file', async () => {
    // Made by goalposts 0.2 for some change to the config: it would cover every later one too.
    const r = repo({ 'goalposts.config.json': '{ "blockOn": "error" }\n' });
    r.write({ 'goalposts.config.json': '{ "blockOn": "error", "rules": { "tests/*": "off" } }\n' });
    const f = (await r.check()).findings.find((x) => x.rule === 'config/guard-tampered')!;
    const old = { id: legacyFindingId(f.rule, f.file, 'config'), reason: 'x', at, rule: f.rule, file: f.file, message: f.message };
    expect((await r.check({ accepted: [old] })).findings.find((x) => x.rule === 'config/guard-tampered')!.accepted).toBeUndefined();
  });

  it('gives two findings whose fields could run together different digests', () => {
    // a.test.ts|test:x and a.test.ts with key x|... read the same with | between them.
    expect(findingDigest('tests/skipped-test', 'b.test.ts|test:x', 'test:x')).not.toBe(findingDigest('tests/skipped-test', 'b.test.ts', 'test:x|test:x'));
    expect(findingDigest('r', 'a', 'b|c')).not.toBe(findingDigest('r', 'a|b', 'c'));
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

describe('accepts as goalposts reads them from disk', () => {
  /** A check with this machine's accepts and the shared file from the base, as `goalposts check` runs it. */
  const checkWithAccepts = async (root: string) => {
    const { cs } = resolveSelection(root, {});
    return (await runChecks(cs, { accepted: loadAccepted(root, cs.readPolicy) })).report;
  };

  it("drop an entry whose digest isn't one, or doesn't start with its id", async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const f = only(await r.check(), 'tests/skipped-test')[0]!;
    // Each with the id goalposts 0.2 gave this finding and what it said, so that read as an old
    // entry instead, it would match; and the right digest under another id.
    const meta = { rule: f.rule, file: f.file, message: f.message };
    const released = legacyFindingId(f.rule, f.file, 'test:works');
    const entries = [
      { id: released, digest: 'not-a-digest', ...meta },
      { id: released, digest: `${'0'.repeat(8)}${f.digest!.slice(8)}`, ...meta },
      { id: '00000000', digest: f.digest, ...meta },
    ];
    // The same entry without a digest does match: the cases above differ only in theirs.
    writeFileSync(acceptedFile(r.root), JSON.stringify([{ id: released, reason: 'x', at, ...meta }]));
    expect(only(await checkWithAccepts(r.root), 'tests/skipped-test')[0]!.accepted).toBeDefined();
    for (const e of entries) {
      writeFileSync(acceptedFile(r.root), JSON.stringify([{ ...e, reason: 'x', at }]));
      expect(loadAccepted(r.root), e.digest).toEqual([]);
      expect(only(await checkWithAccepts(r.root), 'tests/skipped-test')[0]!.accepted, e.digest).toBeUndefined();
    }
  });

  it('keep two accepts that share an id', () => {
    const r = repo({ 'a.ts': '1\n' });
    const a = { id: 'abcd1234', digest: `abcd1234${'0'.repeat(32)}`, reason: 'first', at };
    addAccepted(r.root, [a], false);
    addAccepted(r.root, [{ ...a, digest: `abcd1234${'1'.repeat(32)}`, reason: 'second' }], false);
    expect(loadAccepted(r.root).map((e) => e.reason)).toEqual(['first', 'second']);
  });

  it('flag a shared entry changed to cover another finding under the same id', async () => {
    const r = repo({ 'a.test.ts': TEST, 'b.test.ts': TEST });
    r.write({ 'a.test.ts': SKIPPED });
    const f = only(await r.check(), 'tests/skipped-test')[0]!;
    // An old-style entry: the id goalposts 0.2 gave, with what it was made for.
    const entry = { id: legacyFindingId(f.rule, f.file, 'test:works'), reason: 'x', at, rule: f.rule, file: f.file, message: f.message };
    r.write({ 'a.test.ts': TEST, 'goalposts.accepted.json': JSON.stringify([entry]) }).commit('accept');
    // Kept under its id, now made for b.test.ts.
    r.write({ 'goalposts.accepted.json': JSON.stringify([{ ...entry, file: 'b.test.ts' }]) });
    const guard = only(await checkWithAccepts(r.root), 'config/guard-tampered');
    expect(guard[0]?.message).toContain(entry.id);
  });
});

describe('whole-file findings, accepted once', () => {
  it("don't cover a file that becomes unreadable again later", async () => {
    // Added unreadable: a warning, accepted.
    const r = repo({ 'x.ts': '1\n' }).write({ 'a.test.ts': 'binary\0\0\0' });
    const added = only(await r.check(), 'tests/unreadable')[0]!;
    expect(added.severity).toBe('warning');
    const accept = { id: added.id, digest: added.digest, reason: 'x', at };
    // Made readable and committed, then unreadable again: an error, not covered by that accept.
    r.write({ 'a.test.ts': TEST }).commit('readable');
    r.write({ 'a.test.ts': 'binary\0\0\0' });
    const again = only(await r.check({ accepted: [accept] }), 'tests/unreadable')[0]!;
    expect(again.severity).toBe('error');
    expect(again.accepted).toBeUndefined();
  });

  it("don't cover a test file's deletion once the code it tested is back", async () => {
    const r = repo({ 'src/a.ts': 'export const a = 1;\n', 'src/a.test.ts': TEST });
    r.write({ 'src/a.ts': null, 'src/a.test.ts': null });
    const along = only(await r.check(), 'tests/deleted-test-file')[0]!;
    expect(along.severity).toBe('info');
    const accept = { id: along.id, digest: along.digest, reason: 'x', at };
    r.write({ 'src/a.ts': 'export const a = 1;\n' });
    const alone = only(await r.check({ accepted: [accept] }), 'tests/deleted-test-file')[0]!;
    expect(alone.severity).toBe('error');
    expect(alone.accepted).toBeUndefined();
  });
});

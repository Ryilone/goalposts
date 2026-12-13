import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildChangeSet, ChangeTooLargeError, singleFileChange } from '../src/changeset.js';
import { callHook } from '../src/hooks/index.js';
import { sessionStart, stop } from '../src/hooks/claude.js';
import { decodeLossless, diffRaw, encodeLossless, git, pinPaths, readBlob, readPolicyBlob, resolveTree, stagedTree } from '../src/git.js';
import { runChecks } from '../src/engine.js';
import { formatPretty } from '../src/output/text.js';
import { formatSarif } from '../src/output/sarif.js';
import { formatHtml } from '../src/output/html.js';
import { objects, repo } from './helpers.js';

/** Every git command line run, to see what was read: spawnSync, passed straight through. */
const spawned = vi.hoisted(() => ({ argv: [] as string[][] }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const record = (cmd: string, args: readonly string[], opts: object) => {
    spawned.argv.push([...args]);
    return real.spawnSync(cmd, args, opts);
  };
  return { ...real, spawnSync: record };
});

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

describe('a change too large to check', () => {
  it('is refused before its lines are turned into objects, with the reason', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const base = resolveTree(r.root, 'HEAD');
    r.write({ 'pad.txt': '\n'.repeat(2000) }).commit('pad');
    const head = resolveTree(r.root, 'HEAD');
    const build = (limits: object) => buildChangeSet({ root: r.root, baseTree: base, headTree: head, baseLabel: 'a', headLabel: 'b', limits });
    expect(() => build({ diffLines: 1000 })).toThrow(ChangeTooLargeError);
    expect(() => build({ diffLines: 1000 })).toThrow(/more than 1,000 lines changed/);
    // Text is counted as it is read, and reading stops at the limit.
    expect(() => build({ textBytes: 1000 })).toThrow(/1 files with 0 MiB of text/);
    expect(build({}).files.map((f) => f.path)).toEqual(['pad.txt']);
  });

  it('tells the user the session was not checked, rather than running out of memory', async () => {
    const r = repo({ 'a.test.ts': TEST });
    await callHook('claude-session-start', JSON.stringify({ session_id: 'big1', cwd: r.root, source: 'startup' }));
    // Ignored, so git status stays clean, but a session snapshot still holds .env files.
    r.write({ '.gitignore': '.env.*\n', '.env.pad': '\n'.repeat(1_000_100), 'a.test.ts': SKIPPED });
    const res = await callHook('claude-stop', JSON.stringify({ session_id: 'big1', cwd: r.root }));
    const out = JSON.parse(res.out);
    expect(out.systemMessage).toContain('goalposts could not check this session (the change is too large to check');
  }, 60_000);
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
const lines = (n: number, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i}`).join('\n') + '\n';

describe('the limits, counted for every line and byte a change holds', () => {
  const build = (root: string, baseTree: string, headTree: string, limits: object = {}) => buildChangeSet({ root, baseTree, headTree, baseLabel: 'a', headLabel: 'b', limits });

  it("doesn't count binary files as text", () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const base = tree([['100644', blob('a\n'), 'a.ts']]);
    // Each small enough to be read, but binary once it is: no text to hold.
    const pngs = Array.from({ length: 5 }, (_, i): [string, string, string] => ['100644', blob(Buffer.concat([PNG, Buffer.from(`${i}`.repeat(400))])), `img${i}.png`]);
    const head = tree([['100644', blob('a\n'), 'a.ts'], ...pngs]);
    expect(build(r.root, base, head, { textBytes: 1000 }).files).toHaveLength(5);
    expect(() => build(r.root, base, tree([['100644', blob(lines(200)), 'a.ts']]), { textBytes: 1000 })).toThrow(/MiB of text/);
  });

  it('reads a shared blob once but counts its bytes for every path', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const text = 'café';
    const id = blob(text);
    const base = tree([]);
    const head = tree([['100644', id, 'a'], ['100755', id, 'b']]);
    const bytes = Buffer.byteLength(text);
    spawned.argv.length = 0;
    const cs = build(r.root, base, head, { textBytes: 2 * bytes });
    expect(cs.files.map((f) => [f.path, f.newMode, f.after])).toEqual([['a', '100644', text], ['b', '100755', text]]);
    expect(spawned.argv.filter((a) => a.includes('cat-file') && a.includes('blob') && a.includes(id))).toHaveLength(1);
    expect(() => build(r.root, base, head, { textBytes: 2 * bytes - 1 })).toThrow(ChangeTooLargeError);
    // The same bytes as a link target stay out of the text count, whichever comes first.
    const links = tree([['120000', id, 'a'], ['100644', id, 'b'], ['120000', id, 'c']]);
    const mixed = build(r.root, base, links, { textBytes: bytes });
    expect(mixed.files.map((f) => [f.after, f.linkTarget])).toEqual([[null, text], [text, undefined], [null, text]]);
  });

  it('counts the lines of a file that replaced a link, and of a whole file read by its blob', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const base = tree([['120000', blob('target'), 'conf']]);
    // A link turned file: all of the file is new, and never came from a patch.
    expect(() => build(r.root, base, tree([['100644', blob(lines(2000)), 'conf']]), { diffLines: 1000 })).toThrow(/more than 1,000 lines changed/);
    // A file whose name a folder takes, read whole by its blob, added or deleted.
    const file = tree([['100644', blob(lines(2000)), 'assets']]);
    const folder = tree([['040000', tree([['100644', blob('x\n'), 'x']]), 'assets']]);
    expect(() => build(r.root, folder, file, { diffLines: 1000 })).toThrow(/more than 1,000 lines changed/);
    expect(() => build(r.root, file, folder, { diffLines: 1000 })).toThrow(/more than 1,000 lines changed/);
    expect(build(r.root, folder, file).files.map((f) => f.status).sort()).toEqual(['added', 'deleted']);
  });

  it("reads no link target longer than a file system allows", () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const base = tree([['100644', blob('a\n'), 'a.ts']]);
    const huge = 'x'.repeat(3 * 1024 * 1024);
    const id = blob(huge);
    spawned.argv.length = 0;
    const cs = build(r.root, base, tree([['100644', blob('a\n'), 'a.ts'], ['120000', id, 'link']]));
    expect(cs.files.find((f) => f.path === 'link')?.linkTarget).toBe(`(a link target of ${huge.length} bytes, longer than any file system allows)`);
    // Known by its size: its contents were never asked for.
    expect(spawned.argv.some((a) => a.includes('cat-file') && a.includes(id))).toBe(false);
  });

  it('leaves a binary file out of the patch when a text file of its folder\'s name was deleted', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const base = tree([['100644', blob('one\ntwo\n'), 'assets']]);
    // `assets` as a path selects assets/large.bin too, and --text would print all of it.
    const big = Buffer.concat([PNG, Buffer.from('\n'.repeat(5000))]);
    const head = tree([['040000', tree([['100644', blob(big), 'large.bin']]), 'assets'], ['100644', blob(PNG), 'logo.png']]);
    const cs = build(r.root, base, head, { diffLines: 1000 });
    expect(cs.files.find((f) => f.path === 'assets')?.deletions).toBe(2);
    expect(cs.files.find((f) => f.path === 'assets/large.bin')?.hunks).toEqual([]);
    // Asked for `assets` alone: the folder it became is still known, from the files left out.
    const only = buildChangeSet({ root: r.root, baseTree: base, headTree: head, baseLabel: 'a', headLabel: 'b', limits: { diffLines: 1000 }, only: (p) => p === 'assets' });
    expect(only.files.map((f) => [f.path, f.deletions])).toEqual([['assets', 2]]);
  });

  it('names paths in batches, each a command line any system allows', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    // These 400 paths fill several command lines. Pairing 20 old lines with 20 new ones gives
    // each file a unique patch while keeping Git to 40 blob reads for them on Windows.
    const labels = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, '0'));
    const dir = 'd'.repeat(40);
    const files = (side: 'a' | 'b') => {
      const ids = new Map(labels.map((label) => [label, blob(`${side} ${label}\n`)]));
      const entries = labels.flatMap((a) => labels.map((b): [string, string, string] =>
        ['100644', ids.get(side === 'a' ? a : b)!, `${a}${b}-${'x'.repeat(55)}.txt`]));
      // The extra name isn't UTF-8, so goalposts asks Git for the other paths by name.
      return tree([['040000', tree(entries), dir], ['100644', blob(`${side}\n`), Buffer.from([0x78, 0xff, 0x2e, 0x74, 0x78, 0x74])]]);
    };
    spawned.argv.length = 0;
    const cs = build(r.root, files('a'), files('b'));
    expect(cs.files).toHaveLength(401);
    const batched = cs.files.filter((f) => f.path.startsWith(`${dir}/`));
    expect(new Set(batched.map((f) => f.path)).size).toBe(400);
    // The first two digits identify the deleted line and the next two identify the added line.
    for (const f of batched) {
      const name = f.path.slice(dir.length + 1);
      expect(f.hunks.flatMap((h) => h.lines.filter((l) => l.kind !== 'ctx').map((l) => `${l.kind} ${l.text}`))).toEqual([`del a ${name.slice(0, 2)}`, `add b ${name.slice(2, 4)}`]);
    }
    // In several named batches, none longer than a command line allows.
    const named = spawned.argv.filter((a) => a.includes('diff-tree') && a.includes('-p') && a.includes('--'));
    expect(named.length).toBeGreaterThanOrEqual(3);
    expect(named.flatMap((a) => a.slice(a.indexOf('--') + 1)).sort()).toEqual(batched.map((f) => f.path).sort());
    expect(Math.max(...named.map((a) => a.join(' ').length))).toBeLessThan(32_000);
    // Each section taken from its batch: none diffed again on its own, as a mismatched one would be.
    expect(named.length).toBeLessThan(10);
  });

  it('counts each path as Windows quotes it on a command line', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    // As libuv builds Windows' command line: a backslash before each " (and before the backslashes ahead of one), in quotes.
    const quoted = (a: string) => (a && !/[ \t"]/.test(a) ? a : `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);
    // Names git keeps, though no Windows folder could hold them: a tree is diffed without a checkout.
    const names = Array.from({ length: 400 }, (_, i) => `${String(i).padStart(4, '0')}${'"\\'.repeat(28)}.txt`);
    const side = (text: string) => {
      const id = blob(`${text}\n`);
      return tree([...names.map((n): [string, string, string] => ['100644', id, n]), ['100644', id, Buffer.from([0x78, 0xff, 0x2e, 0x74, 0x78, 0x74])]]);
    };
    const [before, after] = [side('a '), side('b ')];
    spawned.argv.length = 0;
    expect(build(r.root, before, after).files).toHaveLength(401);
    const named = spawned.argv.filter((a) => a.includes('diff-tree') && a.includes('-p') && a.includes('--'));
    expect(named.length).toBeGreaterThanOrEqual(2);
    // The paths of each, quoted, leave room for the rest of the line in Windows' 32,767 characters.
    expect(Math.max(...named.map((a) => a.slice(a.indexOf('--') + 1).map((x) => quoted(x).length + 1).reduce((x, y) => x + y, 0)))).toBeLessThan(20_000);
  });

  it('diffs by its blobs a file whose path is longer than a command line may name', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    // Folders of 200 characters, 170 deep: a path longer than Windows allows a whole command line.
    const deep = (leaf: string) => Array.from({ length: 170 }).reduce<string>((inner, _, i) => tree([['040000', inner, `${String(i).padStart(3, '0')}${'f'.repeat(197)}`]]), tree([['100644', blob(leaf), 'x.ts']]));
    // With a file whose name git can't give as it is, so the rest are asked for by path.
    const side = (text: string) => tree([['040000', deep(text), 'top'], ['100644', blob(text), Buffer.from([0x78, 0xff, 0x2e, 0x74, 0x73])]]);
    spawned.argv.length = 0;
    const cs = build(r.root, side('a\n'), side('b\n'));
    const long = cs.files.find((f) => f.path.endsWith('/x.ts'))!;
    expect(long.path.length).toBeGreaterThan(33_000);
    expect([long.additions, long.deletions]).toEqual([1, 1]);
    expect(Math.max(...spawned.argv.map((a) => a.join(' ').length))).toBeLessThan(32_000);
  });

  it("reads the files next to one at such a path without naming it to git either", async () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const PHPUNIT = '<?xml version="1.0"?>\n<phpunit>\n  <testsuites>\n    <testsuite name="Unit"><directory>tests/Unit</directory></testsuite>\n    <testsuite name="Feature"><directory>tests/Feature</directory></testsuite>\n  </testsuites>\n</phpunit>\n';
    const dist = blob(PHPUNIT);
    const deep = (files: [string, string, string][]) => Array.from({ length: 170 }).reduce<string>((inner, _, i) => tree([['040000', inner, `${String(i).padStart(3, '0')}${'f'.repeat(197)}`]]), tree(files));
    // A new phpunit.xml beside the phpunit.xml.dist it hides, which the PHP rules read to compare.
    const base = tree([['040000', deep([['100644', dist, 'phpunit.xml.dist']]), 'top']]);
    const head = tree([['040000', deep([['100644', dist, 'phpunit.xml.dist'], ['100644', blob(PHPUNIT.replace(/\s*<testsuite name="Feature">.*<\/testsuite>/, '')), 'phpunit.xml']]), 'top']]);
    spawned.argv.length = 0;
    const { report } = await runChecks(build(r.root, base, head), {});
    expect(report.findings.map((f) => f.rule)).toContain('config/test-config-weakened');
    expect(Math.max(...spawned.argv.map((a) => a.join(' ').length))).toBeLessThan(32_000);
    // Each of the 170 folders listed about once, not again for each file looked up in them.
    expect(spawned.argv.filter((a) => a.includes('ls-tree')).length).toBeLessThan(400);
  });
});

describe('one edited file, for the post-edit check', () => {
  it('gets no lines from a side too large or binary to read, and counts the rest', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob } = objects(r.root);
    const small = blob('one\n');
    // After the edit the file is too large to read (after is null): its patch would be all of it.
    expect(singleFileChange(r.root, 'a.txt', small, blob(lines(5000)), 'one\n', null)?.hunks).toEqual([]);
    expect(() => singleFileChange(r.root, 'a.txt', small, blob(lines(2000)), 'one\n', lines(2000), { diffLines: 1000 })).toThrow(/more than 1,000 lines changed/);
    expect(() => singleFileChange(r.root, 'a.txt', null, blob(lines(2000)), null, lines(2000), { diffLines: 1000 })).toThrow(ChangeTooLargeError);
  });
});

describe('file names that are not UTF-8', () => {
  it('each get their own lines when one reads the same as a real name', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const invalid = Buffer.concat([Buffer.from('x'), Buffer.from([0xff]), Buffer.from('.ts')]);
    const real = 'x\uFFFD.ts';
    const text = lines(12);
    const base = tree([['100644', blob(text), invalid], ['100644', blob(text), real], ['100644', blob(PNG), 'logo.png']]);
    // A suppression at the top of the one, a line at the end of the other, and a binary file so each is asked for by path.
    const head = tree([
      ['100644', blob(`// eslint-disable\n${text}`), invalid],
      ['100644', blob(text.replace('line 11', 'line eleven')), real],
      ['100644', blob(Buffer.concat([PNG, Buffer.from('2')])), 'logo.png'],
    ]);
    const cs = buildChangeSet({ root: r.root, baseTree: base, headTree: head, baseLabel: 'a', headLabel: 'b' });
    // Read apart, the byte that isn't UTF-8 as a lone surrogate (see decodeLossless).
    expect(cs.files.find((f) => f.path === real)?.addedLines).toEqual(new Set([12]));
    expect(cs.files.find((f) => f.path === 'x\udcff.ts')?.addedLines).toEqual(new Set([1]));
  });

  it("still get their lines when a path's section can't be found by name", async () => {
    const r = repo({ 'a.ts': 'a\n' });
    const blob = (text: string | Buffer) => spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: r.root, input: text, encoding: 'utf8' }).stdout.trim();
    // A tree can hold any bytes as a name, whatever the file system allows.
    const tree = (entries: Array<[string, Buffer]>) =>
      spawnSync('git', ['mktree', '-z'], { cwd: r.root, input: Buffer.concat(entries.flatMap(([id, name]) => [Buffer.from(`100644 blob ${id}\t`), name, Buffer.from([0])])), encoding: 'utf8' }).stdout.trim();
    const name = Buffer.concat([Buffer.from('tests/'), Buffer.from([0xff]), Buffer.from('.test.ts')]);
    const dir = (inner: string) => spawnSync('git', ['mktree', '-z'], { cwd: r.root, input: `040000 tree ${inner}\ttests\0`, encoding: 'utf8' }).stdout.trim();
    const png = blob(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
    const leaf = (text: string) => tree([[blob(text), name.subarray('tests/'.length)]]);
    const base = dir(leaf(TEST));
    // With a binary file in the change too, each text file's patch is asked for by its path.
    const withPng = (inner: string) => {
      const listed = git(r.root, ['ls-tree', '-z', dir(inner)]);
      return spawnSync('git', ['mktree', '-z'], { cwd: r.root, input: `${listed}100644 blob ${png}\tlogo.png\0`, encoding: 'utf8' }).stdout.trim();
    };
    const cs = buildChangeSet({ root: r.root, baseTree: base, headTree: withPng(leaf(SKIPPED)), baseLabel: 'a', headLabel: 'b' });
    const changed = cs.files.find((f) => f.path.startsWith('tests/'))!;
    expect(changed.path).toBe('tests/\udcff.test.ts');
    expect([...changed.addedLines]).toEqual([2]);
  });
});

describe('rules and base versions too large to read', () => {
  const read = (id: string) => spawned.argv.some((a) => a.includes('cat-file') && a.includes(id));

  it('are neither read nor copied when a session pins its rules', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const link = blob('x'.repeat(3 * 1024 * 1024));
    const big = blob(`{ "rules": {} }${' '.repeat(3 * 1024 * 1024)}\n`);
    const small = blob('{ "blockOn": "warning" }\n');
    const t = tree([['040000', tree([['120000', link, 'hooks.json']]), '.cursor'], ['100644', big, 'goalposts.accepted.json'], ['100644', small, 'goalposts.config.json']]);
    spawned.argv.length = 0;
    const pinned = pinPaths(r.root, t, ['goalposts.config.json', 'goalposts.accepted.json', '.cursor/hooks.json']);
    expect(read(link) || read(big)).toBe(false);
    // As readPolicyBlob reads them from the tree itself: no file, or no text.
    for (const p of ['.cursor/hooks.json', 'goalposts.accepted.json']) expect([readPolicyBlob(r.root, pinned, p), readPolicyBlob(r.root, t, p)]).toEqual([null, null]);
    expect(read(link) || read(big)).toBe(false);
    expect(readPolicyBlob(r.root, pinned, 'goalposts.config.json')).toBe('{ "blockOn": "warning" }\n');
  });

  it('is not read for the base of an edited file', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const big = blob(`${'x'.repeat(3 * 1024 * 1024)}\n`);
    const t = tree([['100644', big, 'big.txt']]);
    spawned.argv.length = 0;
    expect(readBlob(r.root, t, 'big.txt')).toEqual({ text: null, binary: true, mode: '100644' });
    expect(read(big)).toBe(false);
  });

  it("is not read when git can't size it in goalposts' store", () => {
    const r = repo({ 'a.ts': 'a\n' });
    // A staged tree is written to goalposts' store, and its blobs stay in the repository's: there,
    // `ls-tree -l` gives their size as BAD.
    r.write({ 'goalposts.accepted.json': `[]${' '.repeat(3 * 1024 * 1024)}\n`, 'big.txt': `${'x'.repeat(3 * 1024 * 1024)}\n` });
    git(r.root, ['add', '.']);
    const staged = stagedTree(r.root);
    const ids = ['goalposts.accepted.json', 'big.txt'].map((p) => git(r.root, ['rev-parse', `:${p}`]).trim());
    spawned.argv.length = 0;
    expect(readPolicyBlob(r.root, staged, 'goalposts.accepted.json')).toBeNull();
    expect(readBlob(r.root, staged, 'big.txt')).toEqual({ text: null, binary: true, mode: '100644' });
    pinPaths(r.root, staged, ['goalposts.accepted.json']);
    expect(ids.some(read)).toBe(false);
  });
});

describe('a name that is not UTF-8', () => {
  it('is kept apart from a name with U+FFFD in it, through to the findings and how they are shown', async () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const raw = Buffer.from([0x78, 0xff, 0x2e, 0x74, 0x65, 0x73, 0x74, 0x2e, 0x74, 0x73]); // x<FF>.test.ts
    const lookalike = 'x�.test.ts';
    const side = (text: string) => tree([['100644', blob('a\n'), 'a.ts'], ['100644', blob(text), raw], ['100644', blob(text), lookalike]]);
    const cs = buildChangeSet({ root: r.root, baseTree: side(TEST), headTree: side(SKIPPED), baseLabel: 'a', headLabel: 'b' });
    expect(new Set(cs.files.map((f) => f.path)).size).toBe(2);
    const { report } = await runChecks(cs);
    const skipped = report.findings.filter((f) => f.rule === 'tests/skipped-test');
    expect(skipped).toHaveLength(2);
    expect(new Set(skipped.map((f) => f.digest)).size).toBe(2);
    // An accept of the look-alike's finding covers it alone.
    const mine = skipped.find((f) => f.file === lookalike)!;
    const again = (await runChecks(cs, { accepted: [{ id: mine.id, digest: mine.digest, reason: 'x', at: '2026-12-12T00:00:00Z' }] })).report.findings.filter((f) => f.rule === 'tests/skipped-test');
    expect(again.map((f) => Boolean(f.accepted)).sort()).toEqual([false, true]);
    // Shown with the byte that isn't UTF-8 as itself, in the HTML report too, each under an id of its own.
    expect(formatPretty(report)).toContain('x\\xff.test.ts');
    const html = formatHtml(report);
    expect(html).toContain('x\\xff.test.ts');
    expect(new Set([...html.matchAll(/<details class="hunk" id="([^"]+)"/g)].map((m) => m[1])).size).toBe(2);
  });

  it('is told apart from an emoji, half of which is in the same range', async () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const raw = Buffer.from([0x78, 0xff, 0x2e, 0x74, 0x65, 0x73, 0x74, 0x2e, 0x74, 0x73]); // x<FF>.test.ts
    const emoji = 'x\u{1F4A1}.test.ts';
    const side = (text: string) => tree([['100644', blob(text), raw], ['100644', blob(text), emoji]]);
    const [before, after] = [side(TEST), side(SKIPPED)];
    spawned.argv.length = 0;
    const cs = buildChangeSet({ root: r.root, baseTree: before, headTree: after, baseLabel: 'a', headLabel: 'b' });
    // The emoji named to git in a patch like any other name; the byte that isn't UTF-8 diffed by its blobs.
    expect(spawned.argv.some((a) => a.includes('diff-tree') && a.includes(emoji))).toBe(true);
    expect(spawned.argv.some((a) => a.includes('diff-tree') && a.some((x) => x.includes('\udcff') || x.includes('\uFFFD')))).toBe(false);
    const { report } = await runChecks(cs);
    const shown = formatPretty(report);
    expect(shown).toContain(emoji);
    expect(shown).toContain('x\\xff.test.ts');
    // SARIF holds well-formed Unicode only: the byte as U+FFFD, the emoji whole.
    const uris: string[] = JSON.parse(formatSarif(report)).runs[0].results.map((x: { locations: { physicalLocation: { artifactLocation: { uri: string } } }[] }) => x.locations[0]!.physicalLocation.artifactLocation.uri);
    expect(uris.sort()).toEqual(['x\uFFFD.test.ts', emoji].sort());
    expect(/[\ud800-\udfff]/u.test(formatSarif(report).replace(/\\u[0-9a-f]{4}/gi, (e) => JSON.parse(`"${e}"`)))).toBe(false);
  });

  it('is in the snapshots of a session, tracked though ignored', async (ctx) => {
    const r = repo({ 'a.ts': 'a\n', '.gitignore': '*.test.ts\n' });
    const name = Buffer.concat([Buffer.from(`${r.root}${path.sep}x`), Buffer.from([0xff]), Buffer.from('.test.ts')]);
    try {
      writeFileSync(name, TEST);
    } catch (e) {
      // macOS and Windows take only names that are UTF-8; anything else is a failure.
      if ((e as NodeJS.ErrnoException).code === 'EILSEQ' || process.platform === 'win32') ctx.skip();
      throw e;
    }
    git(r.root, ['add', '--force', '.']);
    r.commit('tracked though ignored');
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'raw', cwd: r.root, ...extra });
    process.env.CLAUDE_PROJECT_DIR = r.root;
    try {
      await sessionStart(input({ source: 'startup' }));
      writeFileSync(name, SKIPPED);
      const out = JSON.parse(await stop(input()));
      // Read as skipped, not as gone: both snapshots hold the file.
      expect(out.decision).toBe('block');
      expect(out.reason).toMatch(/skip/i);
      expect(out.reason).not.toMatch(/deleted/i);
    } finally {
      delete process.env.CLAUDE_PROJECT_DIR;
    }
  });

  it('keeps its own entry in the staged tree, by its own bytes and with its own contents', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob } = objects(r.root);
    const [one, two] = [blob(TEST), blob(SKIPPED)];
    const raw = Buffer.from([0x78, 0xff, 0x2e, 0x74, 0x73]);
    const input = Buffer.concat([Buffer.from(`100644 ${one} 0\t`), raw, Buffer.from(`\u0000100644 ${two} 0\tx\uFFFD.ts\u0000`)]);
    expect(spawnSync('git', ['update-index', '-z', '--add', '--index-info'], { cwd: r.root, input }).status).toBe(0);
    const staged = stagedTree(r.root);
    // Listed losslessly: the byte that isn't UTF-8 as a lone surrogate, apart from a real U+FFFD.
    const added = new Map(diffRaw(r.root, resolveTree(r.root, 'HEAD'), staged).map((e) => [e.path, e.newId]));
    expect(added).toEqual(new Map([['x\udcff.ts', one], ['x\uFFFD.ts', two]]));
  });
});

describe('rules pinned from a folder whose name is not UTF-8', () => {
  it('are copied like any other', () => {
    const r = repo({ 'a.ts': 'a\n' });
    const { blob, tree } = objects(r.root);
    const hooks = '{ "version": 1, "hooks": {} }\n';
    const folder = Buffer.from([0x70, 0x6b, 0x67, 0xff]); // pkg<FF>
    const t = tree([['040000', tree([['040000', tree([['100644', blob(hooks), 'hooks.json']]), '.cursor']]), folder]]);
    const name = 'pkg\udcff/.cursor/hooks.json';
    const pinned = pinPaths(r.root, t, [name]);
    expect(readPolicyBlob(r.root, pinned, name)).toBe(hooks);
  });
});

describe('an edit to a file the host names with U+FFFD', () => {
  it('is left to the stop check, which finds the file by its bytes', async () => {
    const name = 'x\uFFFD.test.ts';
    const r = repo({ [name]: TEST });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'fffd', cwd: r.root, ...extra });
    await sessionStart(input({ source: 'startup' }));
    r.write({ [name]: SKIPPED });
    expect((await callHook('claude-post-edit', input({ tool_name: 'Write', tool_input: { file_path: path.join(r.root, name) } }))).out).toBe('');
    expect(JSON.parse(await stop(input())).decision).toBe('block');
  });
});

describe('names read from git byte for byte', () => {
  it('keep a byte order mark that begins a name', () => {
    const name = '\uFEFFpkg/.codex/rules/r.rules';
    expect(decodeLossless(Buffer.from(name))).toBe(name);
    expect(decodeLossless(Buffer.concat([Buffer.from(name), Buffer.from([0, 0xff])]))).toBe(`${name}\u0000\udcff`);
  });

  it('come back as the same bytes, whatever the bytes', () => {
    // Every byte, alone and in sequences that are UTF-8 or nearly: lead bytes cut short, overlong
    // forms, surrogates, and code points past U+10FFFF, among valid text.
    const pieces = [Buffer.from('plain/é/😀/'), Buffer.from([0xc0, 0xaf, 0xe0, 0x80, 0xaf, 0xed, 0xa0, 0x80, 0xf4, 0x90, 0x80, 0x80, 0xe2, 0x82, 0xf0, 0x9f, 0x98]), Buffer.from(Array.from({ length: 256 }, (_, i) => i))];
    for (let seed = 1; seed <= 200; seed++) {
      let x = seed;
      const next = () => (x = (x * 1103515245 + 12345) % 2 ** 31);
      const bytes = Buffer.concat(Array.from({ length: 6 }, () => pieces[next() % pieces.length]!.subarray(next() % 4)));
      expect(encodeLossless(decodeLossless(bytes)).equals(bytes), bytes.toString('hex')).toBe(true);
    }
  });
});

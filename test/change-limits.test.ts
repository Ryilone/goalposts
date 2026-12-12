import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildChangeSet, ChangeTooLargeError } from '../src/changeset.js';
import { callHook } from '../src/hooks/index.js';
import { git, resolveTree } from '../src/git.js';
import { repo } from './helpers.js';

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
    // Text is counted from the blobs' sizes, before any of it is read.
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

describe('file names that are not UTF-8', () => {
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
    expect(changed.path).toContain('�');
    expect([...changed.addedLines]).toEqual([2]);
  });
});

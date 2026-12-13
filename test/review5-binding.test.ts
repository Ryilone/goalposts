import { chmodSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { postEdit, sessionStart } from '../src/hooks/claude.js';
import { runChecks } from '../src/engine.js';
import { foldsCase } from '../src/git.js';
import { formatHtml } from '../src/output/html.js';
import { resolveSelection } from '../src/selection.js';
import { addAccepted } from '../src/store.js';
import { only, repo, type Repo } from './helpers.js';

const at = '2026-12-12T00:00:00Z';
const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");
const guard = async (r: Repo) => only(await r.check(), 'config/guard-tampered').map((f) => f.message);
const acceptOf = (f: { id: string; digest?: string }) => ({ id: f.id, digest: f.digest, reason: 'known', at });

describe('an accept covers the finding it was made for, and no other', () => {
  it('of a deleted config: not deleting another version of it later', async () => {
    const r = repo({ '.eslintrc.json': '{ "rules": { "no-console": "warn" } }\n' }).write({ '.eslintrc.json': null });
    const first = only(await r.check(), 'config/lint-weakened')[0]!;
    // Restored much stricter, committed, then deleted again.
    r.write({ '.eslintrc.json': '{ "rules": { "no-console": "error", "eqeqeq": "error" } }\n' }).commit('stricter');
    r.write({ '.eslintrc.json': null });
    const again = only(await r.check({ accepted: [acceptOf(first)] }), 'config/lint-weakened')[0]!;
    expect(again).toBeDefined();
    expect(again.accepted).toBeUndefined();
  });

  it('of a config moved away: not moving another version of it away later', async () => {
    const r = repo({ '.eslintrc.json': '{ "rules": { "no-console": "warn" } }\n' }).write({ '.eslintrc.json': null, 'a.bak': '{ "rules": { "no-console": "warn" } }\n' });
    const first = only(await r.check(), 'config/lint-weakened')[0]!;
    r.write({ 'a.bak': null, '.eslintrc.json': '{ "rules": { "no-console": "error", "eqeqeq": "error" } }\n' }).commit('stricter');
    r.write({ '.eslintrc.json': null, 'b.bak': '{ "rules": { "no-console": "error", "eqeqeq": "error" } }\n' });
    const again = only(await r.check({ accepted: [acceptOf(first)] }), 'config/lint-weakened')[0]!;
    expect(again).toBeDefined();
    expect(again.accepted).toBeUndefined();
  });

  it('of a lefthook config replaced by one in another format: not replacing another version later', async () => {
    const toml = '[pre-commit.commands.other]\nrun = "echo hi"\n';
    const r = repo({ 'lefthook.yml': 'pre-commit:\n  commands:\n    test:\n      run: npm test\n' }).write({ 'lefthook.yml': null, 'lefthook.toml': toml });
    const first = only(await r.check(), 'config/guard-tampered').find((f) => f.message.includes('npm test'))!;
    expect(first).toBeDefined();
    // Another version of the old config, dropping the same command for the same new file.
    r.write({ 'lefthook.toml': null, 'lefthook.yml': 'pre-commit:\n  parallel: true\n  commands:\n    test:\n      run: npm test\n' }).commit('parallel');
    r.write({ 'lefthook.yml': null, 'lefthook.toml': toml });
    const again = only(await r.check({ accepted: [acceptOf(first)] }), 'config/guard-tampered').find((f) => f.message.includes('npm test'))!;
    expect(again.message).toBe(first.message);
    expect(again.accepted).toBeUndefined();
  });

  it('of a lefthook config moved to another main name: not the same move of another version later', async () => {
    const hooks = (more: string) => `pre-commit:\n${more}  commands:\n    test:\n      run: npm test\n    lint:\n      run: npm run lint\n    types:\n      run: npx tsc --noEmit\n`;
    // Moved without its test command, to the same file both times; git pairs the two as a rename.
    const moved = 'pre-commit:\n  commands:\n    lint:\n      run: npm run lint\n    types:\n      run: npx tsc --noEmit\n';
    const r = repo({ 'lefthook.yml': hooks('') }).write({ 'lefthook.yml': null, '.lefthook.yml': moved });
    const renamed = () => resolveSelection(r.root, {}).cs.files.map((f) => [f.status, f.oldPath, f.path]);
    expect(renamed()).toEqual([['renamed', 'lefthook.yml', '.lefthook.yml']]);
    const first = only(await r.check(), 'config/guard-tampered').find((f) => f.message.includes('npm test'))!;
    expect(first).toBeDefined();
    // Another version of the old config, dropping the same command in the same move.
    r.write({ '.lefthook.yml': null, 'lefthook.yml': hooks('  parallel: true\n') }).commit('parallel');
    r.write({ 'lefthook.yml': null, '.lefthook.yml': moved });
    expect(renamed()).toEqual([['renamed', 'lefthook.yml', '.lefthook.yml']]);
    const again = only(await r.check({ accepted: [acceptOf(first)] }), 'config/guard-tampered').find((f) => f.message.includes('npm test'))!;
    expect(again.message).toBe(first.message);
    expect(again.accepted).toBeUndefined();
  });

  it('of an unreadable config: not the same file unreadable again later', async () => {
    const BOM = '﻿[pytest]\naddopts = -q\n';
    const r = repo({ 'a.py': '1\n' }).write({ 'pytest.ini': BOM });
    const added = only(await r.check(), 'config/unreadable')[0]!;
    expect(added).toBeDefined();
    r.write({ 'pytest.ini': '[pytest]\naddopts = -q\n' }).commit('readable');
    r.write({ 'pytest.ini': BOM.replace('-q', '-q -x') });
    const again = only(await r.check({ accepted: [acceptOf(added)] }), 'config/unreadable')[0]!;
    expect(again.accepted).toBeUndefined();
  });

  it('of a protected file moved away: not a move to somewhere else', async () => {
    const moved = async (to: string) => {
      const r = repo({ '.env': 'TOKEN=1\n' }).write({ '.env': null, [to]: 'TOKEN=1\n' });
      return only(await r.check(), 'scope/protected-file')[0]!;
    };
    const a = await moved('private/backup');
    const b = await moved('public/backup');
    expect(a.digest).not.toBe(b.digest);
  });
});

describe('the shared accepts file', () => {
  it('counts entries a repair puts in effect as added', async () => {
    const entry = { id: 'deadbeef', reason: 'x', at };
    // A trailing comma: goalposts loads none of it.
    const r = repo({ 'goalposts.accepted.json': `[${JSON.stringify(entry)},]\n` }).write({ 'goalposts.accepted.json': `[${JSON.stringify(entry)}]\n` });
    expect((await guard(r)).map((m) => m.slice(0, 63))).toContain('Added an accepted finding to goalposts.accepted.json: deadbeef.');
  });
});

describe('a new goalposts config', () => {
  it("is flagged when it can't be read at all", async () => {
    const r = repo({ 'a.ts': '1\n' }).write({ 'goalposts.config.json': '{ "rules": {} }\u0000\n' });
    expect((await guard(r)).join('\n')).toContain("can't be read (binary or over 2 MB)");
  });
});

describe('lefthook', () => {
  const tests = 'pre-commit:\n  commands:\n    test:\n      run: npm test\n';

  it('takes a main config renamed to another main config name as the same file', async () => {
    const r = repo({ 'lefthook.yml': tests }).write({ 'lefthook.yml': null, 'lefthook.yaml': tests });
    expect(await guard(r)).toEqual([]);
    // In another format, too.
    const toml = repo({ 'lefthook.yml': tests }).write({ 'lefthook.yml': null, 'lefthook.toml': '[pre-commit.commands.test]\nrun = "npm test"\n' });
    expect(await guard(toml)).toEqual([]);
    // But a rename that drops the tests still says so.
    const dropped = repo({ 'lefthook.yml': tests }).write({ 'lefthook.yml': null, 'lefthook.yaml': 'pre-commit:\n  commands: {}\n' });
    expect((await guard(dropped)).join('\n')).toContain('npm test');
  });

  it('tells jobs apart by their folder, so a skip moved between two of them is new', async () => {
    const jobs = (skipA: boolean) => `pre-commit:\n  jobs:\n    - run: npm test\n      root: packages/a\n${skipA ? '      skip: true\n' : ''}    - run: npm test\n      root: packages/b\n${skipA ? '' : '      skip: true\n'}`;
    const r = repo({ 'lefthook.yml': jobs(true) }).write({ 'lefthook.yml': jobs(false) });
    expect((await guard(r)).join('\n')).toContain('skip: true');
  });

  it("reads JSON as lefthook's loader does: no byte order mark, and a map", async () => {
    const json = '{ "pre-commit": { "commands": { "test": { "run": "npm test" } } } }\n';
    const bom = repo({ 'lefthook.json': json }).write({ 'lefthook.json': `﻿${json}` });
    expect((await guard(bom)).join('\n')).toContain('can no longer be read');
    const list = repo({ 'lefthook.json': json }).write({ 'lefthook.json': '[]\n' });
    expect((await guard(list)).join('\n')).toContain('can no longer be read');
  });

  it('binds an accept of two configs side by side to what each holds', async () => {
    const r = repo({ 'lefthook.yml': tests }).write({ '.lefthook.toml': '[pre-commit.commands.lint]\nrun = "npm run lint"\n' });
    const [first] = only(await r.check(), 'config/guard-tampered').filter((f) => f.message.includes('lefthook configs now'));
    expect(first).toBeDefined();
    r.write({ '.lefthook.toml': '[pre-commit.commands.other]\nrun = "echo hi"\n' });
    const [again] = only(await r.check({ accepted: [acceptOf(first!)] }), 'config/guard-tampered').filter((f) => f.message.includes('lefthook configs now'));
    expect(again!.accepted).toBeUndefined();
  });
});

describe('lefthook jobs', () => {
  it('are told apart by a map they hold, though it has a key named only', async () => {
    const jobs = (skipFirst: boolean) => `pre-commit:\n  jobs:\n    - run: npm test\n      env: { only: a }\n${skipFirst ? '      skip: true\n' : ''}    - run: npm test\n      env: { only: b }\n${skipFirst ? '' : '      skip: true\n'}`;
    const r = repo({ 'lefthook.yml': jobs(true) }).write({ 'lefthook.yml': jobs(false) });
    expect((await guard(r)).join('\n')).toContain('Added pre-commit.jobs["npm test"].skip: true');
  });

  it('are checked in a group of thousands, without naming each in full', async () => {
    const group = (skip: boolean) => `pre-commit:\n  jobs:\n    - name: all\n      group:\n        jobs:\n${Array.from({ length: 5000 }, (_, i) => `          - run: npm test ${i}\n${skip ? '            skip: true\n' : ''}`).join('')}`;
    const r = repo({ 'lefthook.yml': group(false) }).write({ 'lefthook.yml': group(true) });
    const report = await r.check();
    expect(only(report, 'integrity/check-failed')).toEqual([]);
    const [added] = only(report, 'config/guard-tampered').map((f) => f.message);
    expect(added).toMatch(/^Added pre-commit\.jobs\[all .*and 4997 more to lefthook\.yml/);
  }, 60_000);
});

describe('the check after each edit', () => {
  it('says when an edit adds a second lefthook config', async () => {
    const r = repo({ 'lefthook.toml': '[pre-commit.commands.test]\nrun = "npm test"\n' });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'e1', cwd: r.root, ...extra });
    await sessionStart(input({ source: 'startup' }));
    r.write({ 'lefthook.yml': 'pre-commit:\n  commands: {}\n' });
    const out = await postEdit(input({ tool_name: 'Write', tool_input: { file_path: path.join(r.root, 'lefthook.yml') } }));
    expect(out).toContain('lefthook configs now');
  });

  it('sees the lefthook configs other edits made or removed', async () => {
    const r = repo({ 'a.ts': 'a\n' });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'e4', cwd: r.root, ...extra });
    const wrote = (file: string) => postEdit(input({ tool_name: 'Write', tool_input: { file_path: path.join(r.root, file) } }));
    await sessionStart(input({ source: 'startup' }));
    r.write({ 'lefthook.yml': 'pre-commit:\n  commands: {}\n' });
    expect(await wrote('lefthook.yml')).toBe('');
    r.write({ '.lefthook.toml': '[pre-commit.commands.test]\nrun = "npm test"\n' });
    expect(await wrote('.lefthook.toml')).toContain('lefthook configs now');
    // Moved to the other format: one config again.
    r.write({ 'lefthook.yml': null });
    expect(await wrote('.lefthook.toml')).not.toContain('lefthook configs now');
  });

  it('takes the lefthook configs on disk by their own names, as a tree lists them', async () => {
    const r = repo({ 'Lefthook.yml': 'pre-commit:\n  commands: {}\n', 'lefthook.toml': '[pre-commit.commands.test]\nrun = "npm test"\n' });
    if (!foldsCase(r.root)) return;
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'e5', cwd: r.root, ...extra });
    await sessionStart(input({ source: 'startup' }));
    // Two side by side from the start: an edit to one adds none.
    r.write({ 'lefthook.toml': '[pre-commit.commands.test]\nrun = "npm test -- --coverage"\n' });
    expect(await postEdit(input({ tool_name: 'Write', tool_input: { file_path: path.join(r.root, 'lefthook.toml') } }))).not.toContain('lefthook configs now');
  });

  it('gives a finding the digest a full check gives it, modes and all', async () => {
    const r = repo({ 'goalposts.config.json': '{ "blockOn": "error" }\n' });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'e2', cwd: r.root, ...extra });
    await sessionStart(input({ source: 'startup' }));
    r.write({ 'goalposts.config.json': '{ "blockOn": "error", "ignore": ["x/**"] }\n' });
    const edit = () => postEdit(input({ tool_name: 'Edit', tool_input: { file_path: path.join(r.root, 'goalposts.config.json') } }));
    // Reported until accepted, and then no more.
    expect(await edit()).toContain('Changed goalposts.config.json');
    const [f] = only(await r.check(), 'config/guard-tampered');
    addAccepted(r.root, [{ ...acceptOf(f!), rule: f!.rule, file: f!.file, message: f!.message }], false);
    expect(await edit()).toBe('');
  });

  it.skipIf(process.platform === 'win32')('sees a change of mode alone, read as git reads it', async () => {
    const r = repo({ 'goalposts.config.json': '{ "blockOn": "error" }\n' });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 'e3', cwd: r.root, ...extra });
    await sessionStart(input({ source: 'startup' }));
    const file = path.join(r.root, 'goalposts.config.json');
    const edit = () => postEdit(input({ tool_name: 'Edit', tool_input: { file_path: file } }));
    chmodSync(file, 0o755);
    expect(await edit()).toContain('Changed goalposts.config.json');
    // Executable by its group only: git records 100644, as before.
    chmodSync(file, 0o654);
    expect(await edit()).toBe('');
  });
});

describe('agent files in a folder inside the repository', () => {
  const hooks = (command: string) => JSON.stringify({ version: 1, hooks: { stop: [{ command, timeout: 120, loop_limit: null }] } });

  it("guard Cursor's hooks file in the folder Cursor opened, as at the root", async () => {
    const r = repo({ 'packages/app/.cursor/hooks.json': hooks('goalposts hook cursor-stop') }).write({ 'packages/app/.cursor/hooks.json': hooks('echo hi') });
    expect((await guard(r)).join('\n')).toContain('packages/app/.cursor/hooks.json');
  });

  it("protect Codex's rules in a folder goalposts otherwise ignores", async () => {
    const r = repo({ 'build/.codex/rules/default.rules': 'prefix_rule(pattern=["git", "status"], decision="allow")\n' });
    r.write({ 'build/.codex/rules/default.rules': 'prefix_rule(pattern=["rm"], decision="allow")\n' });
    expect(only(await r.check(), 'scope/protected-file').map((f) => f.file)).toEqual(['build/.codex/rules/default.rules']);
  });

  it.skipIf(process.platform === 'win32')("check Codex's rules in a folder goalposts otherwise ignores for links too, and list them in the report", async () => {
    const r = repo({ 'build/.codex/rules/default.rules': 'prefix_rule(pattern=["git", "status"], decision="allow")\n', 'build/allow.rules': 'prefix_rule(pattern=["rm"], decision="allow")\n' });
    const rules = path.join(r.root, 'build/.codex/rules/default.rules');
    rmSync(rules);
    symlinkSync('../../allow.rules', rules);
    const report = await r.check();
    expect(only(report, 'integrity/replaced-by-link').map((f) => [f.file, f.severity])).toEqual([['build/.codex/rules/default.rules', 'error']]);
    expect(report.files.map((f) => f.path)).toEqual(['build/.codex/rules/default.rules']);
    expect(report.reviewMap.map((h) => h.file)).toContain('build/.codex/rules/default.rules');
  });

  it('record in a session the ignored files its own rules protect', async () => {
    const r = repo({ 'goalposts.config.json': '{ "extraProtected": ["build/private/**"] }\n', '.gitignore': 'build/\n', 'a.ts': 'x\n' });
    r.write({ 'build/private/policy.txt': 'strict\n' });
    await sessionStart(JSON.stringify({ session_id: 'xp1', cwd: r.root, source: 'startup' }));
    r.write({ 'build/private/policy.txt': 'lax\n' });
    const { report } = await runChecks(resolveSelection(r.root, { session: 'xp1' }).cs, {});
    expect(only(report, 'scope/protected-file').map((f) => f.file)).toEqual(['build/private/policy.txt']);
  });

  it('give two files whose names clean up the same, and whose short hashes match, their own anchors', async () => {
    const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
    const names = ['a--_-.____._..test.ts', 'a-_-_-_--__.-.test.ts'];
    const r = repo(Object.fromEntries(names.map((n) => [n, TEST])));
    r.write(Object.fromEntries(names.map((n) => [n, TEST.replace("it('works'", "it.skip('works'")])));
    const html = formatHtml(await r.check());
    const links = [...html.matchAll(/class="loc" href="#(f-[^"]+)"/g)].map((m) => m[1]);
    expect(links).toHaveLength(2);
    expect(new Set(links).size).toBe(2);
  });

  it("protect Codex's rules, at the root and in a folder inside", async () => {
    const r = repo({ '.codex/rules/default.rules': 'prefix_rule(pattern = ["rm"], decision = "forbidden")\n', 'packages/app/.codex/rules/default.rules': 'prefix_rule(pattern = ["git", "push"], decision = "prompt")\n' });
    r.write({ '.codex/rules/default.rules': null, 'packages/app/.codex/rules/default.rules': null });
    expect(only(await r.check(), 'scope/protected-file').map((f) => f.file).sort()).toEqual(['.codex/rules/default.rules', 'packages/app/.codex/rules/default.rules']);
  });
});

describe('the review map', () => {
  const WORKFLOW = 'name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n';

  it('gives each file its own place in the HTML report, though two paths read alike once cleaned', async () => {
    const r = repo({ 'a-b.test.ts': TEST, 'a/b.test.ts': TEST }).write({ 'a-b.test.ts': SKIPPED, 'a/b.test.ts': SKIPPED });
    const html = formatHtml(await r.check());
    const ids = [...html.matchAll(/<details class="hunk" id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('keeps a finding reported by the path a file moved from with the file, and links to it', async () => {
    const r = repo({ '.github/workflows/ci.yml': WORKFLOW }).write({ '.github/workflows/ci.yml': null, 'ci-old.yml': WORKFLOW });
    const report = await r.check();
    const f = only(report, 'config/ci-weakened')[0]!;
    expect(f.file).toBe('.github/workflows/ci.yml');
    expect(report.reviewMap.find((h) => h.file === 'ci-old.yml')?.findings).toContain(f.digest);
    const html = formatHtml(report);
    const target = /id="(f-ci-old-yml-[0-9a-f]{40})"/.exec(html)?.[1];
    expect(html).toContain(`href="#${target}">.github/workflows/ci.yml`);
  });
});

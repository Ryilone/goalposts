import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig, Matchers } from '../src/config.js';
import { readEvenIfIgnored } from '../src/git.js';
import { callHook } from '../src/hooks/index.js';
import { runInit } from '../src/init.js';
import { only, repo, rules, type Repo } from './helpers.js';

const CMD = 'npx --no-install goalposts';

/** A repo with goalposts' hooks for every agent installed and committed. */
function installed(): Repo {
  const r = repo({ 'a.ts': 'a\n' });
  runInit(r.root, { claude: true, cursor: true, codex: true, command: CMD });
  return r.commit('add hooks');
}

const read = (r: Repo, file: string) => JSON.parse(readFileSync(path.join(r.root, file), 'utf8'));
const json = (v: unknown) => JSON.stringify(v, null, 2);
const guard = async (r: Repo) => only(await r.check(), 'config/guard-tampered').map((f) => [f.severity, f.message] as const);

describe('guard files moved away', () => {
  it('flags the goalposts config renamed', async () => {
    const r = repo({ 'goalposts.config.json': '{ "blockOn": "error" }\n' });
    r.write({ 'goalposts.config.json': null, 'goalposts.config.json.bak': '{ "blockOn": "error" }\n' });
    expect(await guard(r)).toEqual([['error', "Moved goalposts.config.json to goalposts.config.json.bak, where goalposts doesn't read it."]]);
  });

  it('flags agent hook files renamed', async () => {
    const r = installed();
    const cursor = readFileSync(path.join(r.root, '.cursor/hooks.json'), 'utf8');
    const codex = readFileSync(path.join(r.root, '.codex/hooks.json'), 'utf8');
    const claude = readFileSync(path.join(r.root, '.claude/settings.json'), 'utf8');
    r.write({ '.cursor/hooks.json': null, '.cursor/hooks.json.off': cursor, '.codex/hooks.json': null, '.codex/hooks.old.json': codex, '.claude/settings.json': null, '.claude/settings.json.bak': claude });
    const report = await r.check();
    const files = only(report, 'config/guard-tampered').map((f) => [f.file, f.severity, f.message]);
    expect(files).toContainEqual(['.cursor/hooks.json', 'error', 'Removed the goalposts hook from .cursor/hooks.json.']);
    expect(files).toContainEqual(['.codex/hooks.json', 'error', 'Removed the goalposts hook from .codex/hooks.json.']);
    expect(files).toContainEqual(['.claude/settings.json', 'error', 'Removed the goalposts hook from .claude/settings.json.']);
    expect(report.verdict).toBe('fail');
  });

  it('flags a git hook manager config renamed', async () => {
    const lefthook = 'pre-commit:\n  commands:\n    test:\n      run: npm test\n';
    const r = repo({ 'lefthook.yml': lefthook }).write({ 'lefthook.yml': null, 'lefthook.yml.bak': lefthook });
    expect(await guard(r)).toEqual([['error', 'Deleted git hook config lefthook.yml, which ran: npm test.']]);
  });

  it('counts every entry of a file renamed to the shared accepts file as added', async () => {
    const accepts = JSON.stringify([{ id: 'deadbeef', reason: 'x', at: '2026-12-05T00:00:00Z' }]);
    const r = repo({ 'notes/accepts.json': accepts }).write({ 'notes/accepts.json': null, 'goalposts.accepted.json': accepts });
    expect((await guard(r)).map(([s, m]) => [s, m!.slice(0, 63)])).toEqual([['error', 'Added an accepted finding to goalposts.accepted.json: deadbeef.']]);
  });

  it('flags a protected file moved off the protected list', async () => {
    const report = await repo({ '.circleci/config.yml': 'version: 2.1\n' }).write({ '.circleci/config.yml': null, 'old-ci/config.yml': 'version: 2.1\n' }).check();
    expect(only(report, 'scope/protected-file').map((f) => [f.file, f.message])).toEqual([['.circleci/config.yml', 'Moved .circleci/config.yml to old-ci/config.yml. .circleci/config.yml is on the protected list.']]);
  });
});

describe('hook files that stop parsing', () => {
  it('flags an emptied Claude settings file as an error', async () => {
    const r = installed().write({ '.claude/settings.json': '' });
    expect(await guard(r)).toEqual([['error', ".claude/settings.json is no longer valid JSON, so Claude Code may not load its hooks and goalposts can't check them."]]);
  });

  it('flags a Cursor hooks file that no longer parses as an error', async () => {
    const r = installed().write({ '.cursor/hooks.json': '{ "version": 1, "hooks": {\n' });
    expect(await guard(r)).toEqual([['error', ".cursor/hooks.json is no longer valid JSON, so Cursor may not load its hooks and goalposts can't check them."]]);
  });

  it('flags a trailing comma added to a Codex hooks file', async () => {
    const r = installed();
    const text = readFileSync(path.join(r.root, '.codex/hooks.json'), 'utf8');
    r.write({ '.codex/hooks.json': text.replace(/\}\s*$/, ',}\n') });
    expect((await guard(r)).map(([s]) => s)).toEqual(['error']);
  });
});

describe("goalposts' hooks moved, narrowed, cut short or changed", () => {
  it('flags the Claude stop hook moved to SubagentStop behind a decoy', async () => {
    const r = installed();
    const s = read(r, '.claude/settings.json');
    s.hooks.SubagentStop = s.hooks.Stop;
    s.hooks.Stop = [{ hooks: [{ type: 'command', command: 'echo goalposts' }] }];
    r.write({ '.claude/settings.json': json(s) });
    const report = await r.check();
    expect(only(report, 'config/guard-tampered').map((f) => [f.severity, f.message])).toEqual([
      ['error', 'Moved the goalposts claude-stop hook from Stop to SubagentStop in .claude/settings.json, so it no longer runs on Stop.'],
    ]);
    expect(report.verdict).toBe('fail');
  });

  it("flags the edit hook's matcher narrowed, and not one widened", async () => {
    const r = installed();
    const s = read(r, '.claude/settings.json');
    s.hooks.PostToolUse[0].matcher = 'NotebookEdit';
    r.write({ '.claude/settings.json': json(s) });
    expect(await guard(r)).toEqual([['error', 'Changed the goalposts claude-post-edit hook\'s matcher from "Edit|Write|MultiEdit" to "NotebookEdit" in .claude/settings.json, so it may no longer run everywhere it did.']]);

    for (const widened of ['Edit|Write|MultiEdit|NotebookEdit', 'MultiEdit|Write|Edit', '*', '']) {
      s.hooks.PostToolUse[0].matcher = widened;
      r.write({ '.claude/settings.json': json(s) });
      expect([widened, await guard(r)]).toEqual([widened, []]);
    }
  });

  it('flags a matcher that only looks wider, since Claude Code reads it as a regex', async () => {
    const r = installed();
    const s = read(r, '.claude/settings.json');
    // Each still lists Edit, Write and MultiEdit, but as a regex matches none of them, or fewer.
    for (const matcher of ['Edit | Write | MultiEdit', ' Edit|Write|MultiEdit', '^$|Edit|Write|MultiEdit', 'Edit|Write|MultiEdit)(?!', '(?=x)Edit|(?=x)Write|(?=x)MultiEdit', 'Edit\\b|Write|MultiEdit']) {
      s.hooks.PostToolUse[0].matcher = matcher;
      r.write({ '.claude/settings.json': json(s) });
      expect([matcher, (await guard(r)).map(([sev]) => sev)]).toEqual([matcher, ['error']]);
    }
  });

  it('flags a field added to the stop hook, such as async', async () => {
    const r = installed();
    const s = read(r, '.claude/settings.json');
    s.hooks.Stop[0].hooks[0].async = true;
    r.write({ '.claude/settings.json': json(s) });
    const report = await r.check();
    expect(only(report, 'config/guard-tampered').map((f) => [f.severity, f.message])).toEqual([
      ['error', "Changed the goalposts claude-stop hook's async from (none) to true in .claude/settings.json, which can stop it from running or from holding the agent back."],
    ]);
    expect(report.verdict).toBe('fail');
  });

  it("flags the hook's type changed, and a field on its group", async () => {
    const r = installed();
    const s = read(r, '.claude/settings.json');
    s.hooks.Stop[0].hooks[0].type = 'prompt';
    r.write({ '.claude/settings.json': json(s) });
    expect((await guard(r)).map(([, m]) => m!.split(' from ')[0])).toEqual(["Changed the goalposts claude-stop hook's type"]);

    const t = read(r, '.claude/settings.json');
    t.hooks.Stop[0].hooks[0].type = 'command';
    t.hooks.Stop[0].disabled = true;
    r.write({ '.claude/settings.json': json(t) });
    expect(await guard(r)).toEqual([['error', "Changed the goalposts claude-stop hook's group.disabled from (none) to true in .claude/settings.json, which can stop it from running or from holding the agent back."]]);
  });

  it('flags a second copy of the hook that differs, since either may be the one that runs', async () => {
    const r = installed();
    const s = read(r, '.claude/settings.json');
    s.hooks.Stop.unshift({ hooks: [{ ...s.hooks.Stop[0].hooks[0], async: true }] });
    r.write({ '.claude/settings.json': json(s) });
    expect((await guard(r)).map(([sev]) => sev)).toEqual(['error']);
  });

  it('flags a field added to a Cursor hook, and not keys only reordered', async () => {
    const r = installed();
    const c = read(r, '.cursor/hooks.json');
    const stop = c.hooks.stop[0];
    c.hooks.stop[0] = Object.fromEntries(Object.entries(stop).reverse());
    r.write({ '.cursor/hooks.json': json(c) });
    expect(await guard(r)).toEqual([]);

    c.hooks.stop[0].disabled = true;
    r.write({ '.cursor/hooks.json': json(c) });
    expect(await guard(r)).toEqual([['error', "Changed the goalposts cursor-stop hook's disabled from (none) to true in .cursor/hooks.json, which can stop it from running or from holding the agent back."]]);
  });

  it('holds goalposts hooks in .codex/config.toml to the same checks', async () => {
    const toml = (extra: string) => `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "npx --no-install goalposts hook codex-stop"\ntimeout = 120\n${extra}`;
    const r = repo({ '.codex/config.toml': toml('') }).write({ '.codex/config.toml': toml('async = true\n') });
    expect((await guard(r)).map(([sev, m]) => [sev, m!.split(' from ')[0]])).toEqual([['error', "Changed the goalposts codex-stop hook's async"]]);
  });

  it('counts a timeout that is not a plain number of seconds as a cut', async () => {
    const toml = (timeout: string, extra = '') => `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "npx --no-install goalposts hook codex-stop"\ntimeout = ${timeout}\n${extra}`;
    // 3e6 s is past what a Node timer holds (2^31-1 ms), which would shorten it to 1 ms.
    for (const [value, shown] of [['inf', 'Infinity'], ['nan', 'NaN'], ['-1', '-1'], ['"120"', '"120"'], ['3000000', '3000000']]) {
      const r = repo({ '.codex/config.toml': toml('120') }).write({ '.codex/config.toml': toml(value!) });
      expect([value, await guard(r)]).toEqual([value, [['error', `Set the goalposts codex-stop hook's timeout to ${shown} (was 120) in .codex/config.toml, so it can be cut off before it finishes.`]]]);
    }
    // JSON reads 1e999 as Infinity.
    const r = installed();
    const text = readFileSync(path.join(r.root, '.claude/settings.json'), 'utf8');
    r.write({ '.claude/settings.json': text.replace('"timeout": 120', '"timeout": 1e999') });
    expect((await guard(r)).map(([sev, m]) => [sev, m!.split(' (was')[0]])).toEqual([['error', "Set the goalposts claude-stop hook's timeout to Infinity"]]);

    // nan and inf look the same once written as JSON; they must still count as a change.
    const field = repo({ '.codex/config.toml': toml('120', 'retries = inf\n') }).write({ '.codex/config.toml': toml('120', 'retries = nan\n') });
    expect((await guard(field)).map(([sev, m]) => [sev, m!.split(' in ')[0]])).toEqual([['error', "Changed the goalposts codex-stop hook's retries from Infinity to NaN"]]);
  });

  it("counts a Cursor loop_limit that is not a plain number as a cut, and keeps null as no limit", async () => {
    const r = installed();
    const c = read(r, '.cursor/hooks.json');
    for (const limit of ['100', -1, 2 ** 32]) {
      c.hooks.stop[0].loop_limit = limit;
      r.write({ '.cursor/hooks.json': json(c) });
      expect([limit, (await guard(r)).map(([sev]) => sev)]).toEqual([limit, ['error']]);
    }
    const text = json({ ...c, hooks: { ...c.hooks, stop: [{ ...c.hooks.stop[0], loop_limit: 12345 }] } }).replace('12345', '1e999');
    r.write({ '.cursor/hooks.json': text });
    expect((await guard(r)).map(([sev]) => sev)).toEqual(['error']);
    c.hooks.stop[0].loop_limit = null;
    r.write({ '.cursor/hooks.json': json(c) });
    expect(await guard(r)).toEqual([]);
    // An odd value already committed can't shield a real limit set later.
    const odd = installed();
    const o = read(odd, '.cursor/hooks.json');
    o.hooks.stop[0].loop_limit = -1;
    odd.write({ '.cursor/hooks.json': json(o) }).commit('odd limit');
    o.hooks.stop[0].loop_limit = 1;
    odd.write({ '.cursor/hooks.json': json(o) });
    expect((await guard(odd)).map(([sev]) => sev)).toEqual(['error']);
  });

  it('flags a short timeout added to the stop hook, and not a longer one', async () => {
    const r = installed();
    const s = read(r, '.claude/settings.json');
    s.hooks.Stop[0].hooks[0].timeout = 1;
    r.write({ '.claude/settings.json': json(s) });
    expect(await guard(r)).toEqual([['error', "Set the goalposts claude-stop hook's timeout to 1 (was 120) in .claude/settings.json, so it can be cut off before it finishes."]]);

    s.hooks.Stop[0].hooks[0].timeout = 300;
    r.write({ '.claude/settings.json': json(s) });
    expect(await guard(r)).toEqual([]);
  });

  it('flags the Codex stop hook moved to another event', async () => {
    const r = installed();
    const c = read(r, '.codex/hooks.json');
    c.hooks.UserPromptSubmit = c.hooks.Stop;
    delete c.hooks.Stop;
    r.write({ '.codex/hooks.json': json(c) });
    expect(await guard(r)).toEqual([['error', 'Moved the goalposts codex-stop hook from Stop to UserPromptSubmit in .codex/hooks.json, so it no longer runs on Stop.']]);
  });

  it("flags Cursor's stop hook limited to fewer follow-ups than goalposts sends", async () => {
    const r = installed();
    const c = read(r, '.cursor/hooks.json');
    c.hooks.stop[0].loop_limit = 0;
    r.write({ '.cursor/hooks.json': json(c) });
    expect(await guard(r)).toEqual([['error', "Set the goalposts cursor-stop hook's loop_limit to 0 in .cursor/hooks.json, so it can't send the agent back as often as goalposts is set to."]]);
  });
});

describe('.gitattributes', () => {
  it('is on the protected list, at the root and in folders', async () => {
    const report = await repo({ '.gitattributes': '* text=auto\n', 'pkg/.gitattributes': '* text=auto\n' })
      .write({ '.gitattributes': '* text=auto\n*.ts -diff\n', 'pkg/.gitattributes': '*.py binary\n' })
      .check();
    expect(only(report, 'scope/protected-file').map((f) => f.file)).toEqual(['.gitattributes', 'pkg/.gitattributes']);
  });
});

describe('hook files as each agent reads them', () => {
  it('judges a new settings file, under any letter case the file system may fold', async () => {
    const r = installed();
    r.write({ '.codex/Config.toml': '[features]\nhooks = false\n' });
    expect(await guard(r)).toEqual([['error', 'Turned off hooks in .codex/Config.toml, which stops every Codex hook including goalposts.']]);
  });

  it('reads a settings file in a session under any letter case, even one ignored under its usual name', async () => {
    const r = installed();
    await callHook('claude-session-start', JSON.stringify({ session_id: 'case1', cwd: r.root, source: 'startup' }));
    // Both spellings ignored, so on a file system that keeps case apart too only the ignored-file pass can find it.
    r.write({ '.gitignore': '.claude/settings.local.json\n.claude/Settings.local.json\n', '.claude/Settings.local.json': json({ disableAllHooks: true }) });
    expect(execFileSync('git', ['check-ignore', '.claude/Settings.local.json'], { cwd: r.root, encoding: 'utf8' }).trim()).toBe('.claude/Settings.local.json');
    const out = JSON.parse((await callHook('claude-stop', JSON.stringify({ session_id: 'case1', cwd: r.root }))).out);
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('Set disableAllHooks in .claude/Settings.local.json');
    expect(readEvenIfIgnored('.claude/Settings.local.json')).toBe(true);
  });

  it('reads a __proto__ key as a key, as the agents do, not as hooks still there', async () => {
    const r = installed();
    const codex = read(r, '.codex/hooks.json');
    const claude = read(r, '.claude/settings.json');
    const stop = claude.hooks.Stop;
    claude.hooks.Stop = [{ __proto__: stop[0] }];
    // JSON.stringify drops a __proto__ set with an object literal, so the text is put together by hand.
    const claudeText = json(claude).replace('"Stop": [\n      {}\n    ]', `"Stop": [{ "__proto__": ${JSON.stringify(stop[0])} }]`);
    r.write({ '.codex/hooks.json': `{ "__proto__": ${JSON.stringify(codex)} }\n`, '.claude/settings.json': claudeText });
    // One message per hook: every Codex hook went under __proto__, and the Claude stop hook.
    expect([...new Set((await guard(r)).map(([sev, m]) => `${sev} ${m}`))]).toEqual(['error Removed the goalposts hook from .claude/settings.json.', 'error Removed the goalposts hook from .codex/hooks.json.']);
  });

  it('compares a __proto__ field added to a goalposts hook like any other field', async () => {
    const r = installed();
    const text = readFileSync(path.join(r.root, '.cursor/hooks.json'), 'utf8');
    // By hand, as above: the field next to the stop hook's command.
    r.write({ '.cursor/hooks.json': text.replace(/("command": "[^"]*hook cursor-stop",)/, '$1 "__proto__": { "disabled": true },') });
    const found = await guard(r);
    expect(found).toHaveLength(1);
    expect(found[0]![1]).toContain("cursor-stop hook's __proto__");
  });

  it('judges an empty, broken or new hooks file against nothing', async () => {
    const r = repo({ 'a.ts': 'a\n', '.claude/settings.json': '' });
    r.write({ '.claude/settings.json': json({ disableAllHooks: true }), '.cursor/hooks.json': '{ "hooks": ' });
    expect(await guard(r)).toEqual([
      ['error', 'Set disableAllHooks in .claude/settings.json, which turns off every hook including goalposts.'],
      ['error', "Added .cursor/hooks.json, which is not valid JSON, so Cursor may not load its hooks and goalposts can't check them."],
    ]);
  });

  it('judges a repaired hooks file against nothing, not against what a lenient parse made of it', async () => {
    // Broken, so Claude Code ignored it; the closing brace makes the switch take effect.
    const r = repo({ 'a.ts': 'a\n', '.claude/settings.json': '{ "disableAllHooks": true\n' });
    r.write({ '.claude/settings.json': json({ disableAllHooks: true }) });
    expect(await guard(r)).toEqual([['error', 'Set disableAllHooks in .claude/settings.json, which turns off every hook including goalposts.']]);
    // Broken before and after: checked without an error.
    r.write({ '.claude/settings.json': '{ "disableAllHooks": true,\n' });
    await expect(guard(r)).resolves.toBeDefined();
  });

  it('guards the .codex folders below the root, which Codex reads when started there', async () => {
    const r = installed();
    const codex = readFileSync(path.join(r.root, '.codex/hooks.json'), 'utf8');
    r.write({ 'packages/api/.codex/hooks.json': codex }).commit('nested');
    r.write({ 'packages/api/.codex/hooks.json': json({ hooks: {} }) });
    // One message per hook removed.
    expect([...new Set((await guard(r)).map(([sev, m]) => `${sev} ${m}`))]).toEqual(['error Removed the goalposts hook from packages/api/.codex/hooks.json.']);
  });

  it('guards the rest of a nested .codex folder', () => {
    const m = new Matchers(defaultConfig());
    expect(m.kind('packages/app/.codex/rules/default.rules')).toBe('guard');
    expect(m.kind('packages/app/.codex/config.toml')).toBe('guard');
    expect(m.kind('packages/app/.codex/skills/tool.test.ts')).toBe('test');
  });

  it('still checks a test kept in a nested .codex folder as a test', async () => {
    const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
    const r = repo({ 'packages/app/.codex/skills/tool.test.ts': TEST });
    r.write({ 'packages/app/.codex/skills/tool.test.ts': TEST.replace("it('works'", "it.skip('works'") });
    expect(rules(await r.check())).toContain('tests/skipped-test');
  });

  it("counts a hook moved into the shape its agent doesn't run as removed", async () => {
    const r = installed();
    const claude = read(r, '.claude/settings.json');
    // Claude Code runs only the hooks inside a group's hooks array.
    claude.hooks.Stop = [claude.hooks.Stop[0].hooks[0]];
    const cursor = read(r, '.cursor/hooks.json');
    // Cursor runs only a command on the entry itself.
    cursor.hooks.stop = [{ hooks: cursor.hooks.stop }];
    r.write({ '.claude/settings.json': json(claude), '.cursor/hooks.json': json(cursor) });
    expect(await guard(r)).toEqual([
      ['error', 'Removed the goalposts hook from .claude/settings.json.'],
      ['error', 'Removed the goalposts hook from .cursor/hooks.json.'],
    ]);
  });

  it("guards every lefthook config, its local overrides included", async () => {
    const lefthook = 'pre-commit:\n  commands:\n    test:\n      run: npm test\n';
    const r = repo({ 'lefthook.yml': lefthook, '.config/lefthook.toml': '[pre-commit.commands.lint]\nrun = "npm run lint"\n' });
    r.write({ 'lefthook-local.yml': 'pre-commit:\n  skip: true\n', 'lefthook.yml': `${lefthook}pre-push:\n  only:\n    - ref: none\n`, '.config/lefthook.toml': '', '.lefthook.json': '{}\n' });
    expect(await guard(r)).toEqual([
      ['error', 'Removed checks from git hook config .config/lefthook.toml: npm run lint.'],
      ['error', 'Added lefthook-local.yml, which overrides the git hooks in the shared lefthook config and can skip or replace its checks.'],
      ['error', 'Added pre-push.only: [{"ref":"none"}] to lefthook.yml, which can turn its git hooks off.'],
      ['error', 'lefthook.yml, .lefthook.json and .config/lefthook.toml are all lefthook configs now. Lefthook reads only lefthook.yml, so the git hooks in the others stop running.'],
    ]);
    // A new config that turns nothing off, with none before it, is still on the protected list.
    const fresh = repo({ 'a.ts': 'x\n' }).write({ '.lefthook.json': '{}\n' });
    expect(await guard(fresh)).toEqual([]);
    expect(only(await fresh.check(), 'scope/protected-file').map((f) => f.file)).toEqual(['.lefthook.json']);
  });

  it('reads skip and only where lefthook does', async () => {
    const lefthook = 'pre-commit:\n  commands:\n    test:\n      run: npm test\n';
    const r = repo({ 'lefthook.yml': lefthook });
    // only: false never matches, so lefthook skips; a command named only is just a command; only: true changes nothing.
    r.write({ 'lefthook.yml': `pre-commit:\n  commands:\n    test:\n      run: npm test\n      only: false\n    only:\n      run: npm run lint\n  only: true\n` });
    expect(await guard(r)).toEqual([['error', 'Added pre-commit.commands.test["npm test"].only: false to lefthook.yml, which can turn its git hooks off.']]);
  });

  it('resolves YAML merge keys, as lefthook does', async () => {
    const base = 'templates:\n  off: &off\n    skip: true\npre-commit:\n  commands:\n    test:\n      run: npm test\n';
    const r = repo({ 'lefthook.yml': base });
    r.write({ 'lefthook.yml': base.replace('pre-commit:\n', 'pre-commit:\n  <<: *off\n') });
    expect(await guard(r)).toEqual([['error', 'Added pre-commit.skip: true to lefthook.yml, which can turn its git hooks off.']]);
  });

  it('finds a second main lefthook config in any letter case', async () => {
    const r = repo({ '.config/Lefthook.toml': '[pre-commit.commands.lint]\nrun = "npm run lint"\n' });
    r.write({ 'LEFTHOOK.yml': 'pre-commit:\n  commands:\n    noop:\n      run: "true"\n' });
    // Ask the disk independently of the case probe used by the rule.
    const both = existsSync(path.join(r.root, 'lefthook.yml')) && existsSync(path.join(r.root, '.config/lefthook.toml'));
    expect(await guard(r)).toEqual(both ? [['error', 'LEFTHOOK.yml and .config/Lefthook.toml are both lefthook configs now. Lefthook reads only LEFTHOOK.yml, so the git hooks in the other stop running.']] : []);
  });

  it('reports a lefthook config that can no longer be read, rather than failing on it', async () => {
    const r = repo({ 'lefthook.yml': 'pre-commit:\n  commands:\n    test:\n      run: npm test\n' });
    // An alias inside its own anchor: an object that holds itself.
    r.write({ 'lefthook.yml': 'pre-commit: &h\n  commands:\n    test:\n      run: npm test\n    again: *h\n' });
    expect(await guard(r)).toEqual([
      ['error', 'Removed checks from git hook config lefthook.yml: npm test.'],
      ['error', "lefthook.yml can no longer be read, so lefthook may not run its git hooks and goalposts can't check them."],
    ]);
  });

  it('reads lefthook JSON as strictly as lefthook does, and counts a binary config as unreadable', async () => {
    const json = '{ "pre-commit": { "commands": { "test": { "run": "npm test" } } } }\n';
    const unreadable = "lefthook.json can no longer be read, so lefthook may not run its git hooks and goalposts can't check them.";
    // Trailing text: a lenient parse recovers every command, lefthook refuses the file.
    const r = repo({ 'lefthook.json': json }).write({ 'lefthook.json': `${json}garbage\n` });
    expect((await guard(r)).map(([, m]) => m)).toContain(unreadable);
    r.write({ 'lefthook.json': 'PNG\0\0\0' });
    expect((await guard(r)).map(([, m]) => m)).toContain(unreadable);
  });

  it('follows a skip when the jobs are reordered under it', async () => {
    const yml = (a: string, b: string) => `pre-commit:\n  jobs:\n    - ${a}\n    - ${b}\n`;
    const docs = 'run: npm run docs\n      skip: true';
    const r = repo({ 'lefthook.yml': yml(docs, 'run: npm test') });
    // The skip stays first; the job it now switches off is the tests.
    r.write({ 'lefthook.yml': yml('run: npm test\n      skip: true', 'run: npm run docs') });
    expect(await guard(r)).toEqual([['error', 'Added pre-commit.jobs["npm test"].skip: true to lefthook.yml, which can turn its git hooks off.']]);
  });

  it('counts a skip added to a second job just like one already skipped', async () => {
    const job = (skip: boolean) => `    - run: npm test${skip ? '\n      skip: true' : ''}\n`;
    const r = repo({ 'lefthook.yml': `pre-commit:\n  jobs:\n${job(true)}${job(false)}` });
    r.write({ 'lefthook.yml': `pre-commit:\n  jobs:\n${job(true)}${job(true)}` });
    expect(await guard(r)).toEqual([['error', 'Added pre-commit.jobs["npm test"].skip: true to lefthook.yml, which can turn its git hooks off.']]);
  });

  it("reads no switches in lefthook's own settings", async () => {
    const r = repo({ 'lefthook.yml': 'pre-commit:\n  commands:\n    test:\n      run: npm test\n' });
    r.write({ 'lefthook.yml': 'templates:\n  only: docs\npre-commit:\n  commands:\n    test:\n      run: npm test\n' });
    expect(await guard(r)).toEqual([]);
  });

  it('finds the main configs lefthook would choose between, in a folder of any letter case', async () => {
    const lint = '[pre-commit.commands.lint]\nrun = "npm run lint"\n';
    // .Config/Lefthook.toml is .config/lefthook.toml on macOS and Windows.
    const r = repo({ '.Config/Lefthook.toml': lint }).write({ 'lefthook.yml': 'pre-commit:\n  commands: {}\n' });
    const both = existsSync(path.join(r.root, '.config/lefthook.toml'));
    expect(await guard(r)).toEqual(both ? [['error', 'lefthook.yml and .Config/Lefthook.toml are both lefthook configs now. Lefthook reads only lefthook.yml, so the git hooks in the other stop running.']] : []);
    // A rename leaves one.
    const moved = repo({ 'lefthook.yml': 'pre-commit:\n  commands:\n    test:\n      run: npm test\n' });
    moved.write({ 'lefthook.yml': null, 'lefthook.yaml': 'pre-commit:\n  commands:\n    test:\n      run: npm test\n' });
    expect((await guard(moved)).filter(([, m]) => m.includes('lefthook configs now'))).toEqual([]);
    // Two added where there were none.
    const two = repo({ 'a.ts': '1\n' }).write({ 'lefthook.yml': 'pre-commit:\n  commands: {}\n', '.lefthook.toml': lint });
    expect((await guard(two)).map(([, m]) => m)).toContain('lefthook.yml and .lefthook.toml are both lefthook configs now. Lefthook reads only lefthook.yml, so the git hooks in the other stop running.');
  });
});

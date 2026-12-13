import { describe, expect, it } from 'vitest';
import { defaultConfig, Matchers } from '../src/config.js';
import { checkEdit, startSession } from '../src/hooks/session.js';
import { only, repo } from './helpers.js';

describe('the paths a check covers', () => {
  it('reports each end of a move that lies outside the task', async () => {
    const names = [
      ['a/in.txt', 'b/in.txt'],
      ['b/out.txt', 'a/out.txt'],
      ['b/prev.txt', 'b/next.txt'],
      ['a/prev.txt', 'a/next.txt'],
    ] as const;
    const r = repo(Object.fromEntries(names.map(([from]) => [from, from])));
    for (const [from, to] of names) r.write({ [from]: null, [to]: from });
    const report = await r.check({ scope: ['a/**'] });
    expect(report.files.filter((f) => f.status === 'renamed')).toHaveLength(4);
    expect(only(report, 'scope/outside-task').map((f) => [f.file, f.side])).toEqual([
      ['b/in.txt', 'new'],
      ['b/next.txt', 'new'],
      ['b/out.txt', 'old'],
      ['b/prev.txt', 'old'],
    ]);
  });

  it('checks packages and test sources whose folder happens to have an output name', async () => {
    const go = 'internal/build/add_test.go';
    const java = 'src/test/java/com/acme/dist/AddTest.java';
    const rust = 'src/coverage/mod.rs';
    const files = {
      [go]: 'package build\nimport "testing"\nfunc TestAdd(t *testing.T) { if 1 + 1 != 2 { t.Fatal("sum") } }\n',
      [java]: 'class AddTest { @Test void sum() { assertEquals(2, 1 + 1); } }\n',
      [rust]: '#[cfg(test)] mod tests { #[test] fn sum() { assert_eq!(1 + 1, 2); } }\n',
    };
    const report = await repo(files).write({
      [go]: files[go].replace('if 1', 't.Skip("later"); if 1'),
      [java]: files[java].replace('@Test', '@Disabled @Test'),
      [rust]: files[rust].replace('#[test]', '#[ignore] #[test]'),
    }).check();
    expect(only(report, 'tests/skipped-test').map((f) => f.file).sort()).toEqual([go, java, rust].sort());
  });

  it('keeps dependencies, ordinary output and explicitly ignored paths out of checks', () => {
    const config = defaultConfig();
    config.ignore.push('app/generated/**', '**/coverage/**');
    const m = new Matchers(config);
    expect(m.isIgnored('app/dist/real_test.go')).toBe(false);
    expect(m.isIgnored('app/generated/build/real_test.go')).toBe(true);
    expect(m.isIgnored('app/coverage/real_test.go')).toBe(true);
    expect(m.isIgnored('node_modules/pkg/build/real_test.go')).toBe(true);
    expect(m.isIgnored('dist/output.test.js')).toBe(true);
    expect(m.isIgnored('build/generated.txt')).toBe(true);
  });

  it('warns when an explicit output-folder exclusion would now cover tests too', async () => {
    const r = repo({ 'app/build/add_test.go': 'package build\n' });
    const report = await r.write({ 'goalposts.config.json': '{"ignore":["**/build/**"]}\n' }).check();
    expect(only(report, 'config/guard-tampered').map((f) => f.message).join(' ')).toContain('ignores **/build/**');
  });

  it('reports changes to the code a local action runs even inside dist', async () => {
    const file = '.github/actions/test/dist/index.js';
    const report = await repo({ [file]: 'run();\n' }).write({ [file]: 'return;\n' }).check();
    expect(only(report, 'scope/protected-file').map((f) => f.file)).toEqual([file]);
  });

  it('checks a protected hook in an output folder immediately after an edit', async () => {
    const file = 'build/app/.codex/config.toml';
    const toml = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "npx --no-install goalposts hook codex-stop"\n';
    const r = repo({ [file]: toml });
    const ref = { root: r.root, id: 'check-protected', agent: 'codex' };
    startSession(ref);
    r.write({ [file]: toml + 'async = true\n' });
    expect(await checkEdit(ref, file)).toContain("codex-stop hook's async");
  });
});

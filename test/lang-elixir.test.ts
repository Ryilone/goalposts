import { describe, expect, it } from 'vitest';
import { readEndSource } from '../src/lang/endSource.js';
import { analyzeElixirTestFile, elixirSubjects } from '../src/lang/elixir.js';
import { only, repo, rules } from './helpers.js';

const TEST = `defmodule MyApp.CalcTest do
  use ExUnit.Case, async: true
  alias MyApp.Calc

  doctest MyApp.Calc

  setup do
    {:ok, calc: Calc.new()}
  end

  describe "add/2" do
    test "adds numbers", %{calc: calc} do
      assert Calc.add(calc, 1, 2) == 3
      assert Calc.add(calc, -1, 1) == 0
    end

    test "rejects nil", %{calc: calc} do
      assert_raise ArgumentError, "nil given", fn ->
        Calc.add(calc, nil, 1)
      end
    end
  end

  describe "parse/1" do
    test "reads numbers" do
      text = """
      if this were code it would open a block
      end end
      """
      assert {:ok, [1, 2]} = Calc.parse("1 2")
      assert Calc.parse(text) == {:error, :bad}
      assert is_nil(Calc.last())
    end

    test "notifies the owner" do
      Calc.save(self(), 12)
      assert_receive {:saved, 12}
    end

    test "rounds", do: assert_in_delta(Calc.divide(1, 3), 0.333, 0.001)
  end
end
`;

const TEST_FILE = 'test/my_app/calc_test.exs';
const SOURCE = 'lib/my_app/calc.ex';
const start = () => repo({ [TEST_FILE]: TEST, [SOURCE]: 'defmodule MyApp.Calc do\nend\n' });
const edit = (base: string, find: string, replace: string) => {
  if (!base.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return base.replace(find, replace);
};
const ex = (find: string, replace: string) => start().write({ [TEST_FILE]: edit(TEST, find, replace) }).check();

/** The assertions of a one-test module, as `subject matcher strength`. */
const read = (body: string) =>
  analyzeElixirTestFile('x_test.exs', `defmodule X do\n  use ExUnit.Case\n  test "y" do\n${body}\n  end\nend\n`).tests[0]!.assertions.map((a) => `${a.subject} ${a.negated ? 'not ' : ''}${a.matcher} ${a.strength}`);

describe('elixir tests: reading', () => {
  it('finds modules, describe blocks, tests and doctests with their assertions', () => {
    const m = analyzeElixirTestFile(TEST_FILE, TEST);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['MyApp.CalcTest', 'MyApp.CalcTest › add/2', 'MyApp.CalcTest › parse/1']);
    expect(m.tests.map((t) => t.key)).toEqual([
      'MyApp.CalcTest › doctest MyApp.Calc',
      'MyApp.CalcTest › add/2 › adds numbers',
      'MyApp.CalcTest › add/2 › rejects nil',
      'MyApp.CalcTest › parse/1 › reads numbers',
      'MyApp.CalcTest › parse/1 › notifies the owner',
      'MyApp.CalcTest › parse/1 › rounds',
    ]);
    const [doctest, adds, rejects, reads, notifies, rounds] = m.tests;
    expect(doctest!.assertions.map((a) => [a.subject, a.matcher, a.strength])).toEqual([['MyApp.Calc', 'doctest', 2]]);
    expect(adds!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([
      ['Calc.add(calc,1,2)', '==', '3', 2],
      ['Calc.add(calc,-1,1)', '==', '0', 2],
    ]);
    expect(rejects!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['Calc.add(calc,nil,1)', 'raise_error', 'ArgumentError,"nilgiven"', 2]]);
    // The heredoc's `if` and `end` are text, and the assertions after it still count.
    expect(reads!.assertions.map((a) => [a.matcher, a.strength])).toEqual([
      ['pattern', 2],
      ['==', 2],
      ['nil', 2],
    ]);
    expect(notifies!.assertions.map((a) => [a.subject, a.matcher, a.strength])).toEqual([[':saved', 'receive', 2]]);
    // The `do:` one-liner has a body like any other test.
    expect(rounds!.assertions.map((a) => [a.subject, a.matcher, a.strength])).toEqual([['Calc.divide(1,3)', 'in_delta', 1]]);
  });

  it('gives each assertion a strength', () => {
    expect(read('assert x == 1\nassert(x == 1)\nassert x === 1.0\nassert {:ok, 1} = x\nassert x =~ ~r/a/\nassert is_nil(x)')).toEqual(['x == 2', 'x == 2', 'x === 2', 'x pattern 2', 'x match 2', 'x nil 2']);
    // Patterns that bind or ignore a part, or match a map on some keys, are loose; so are text searches and type checks.
    expect(read('assert {:ok, _} = x\nassert %{a: 1} = x\nassert match?({:ok, _}, x)\nassert x =~ "a"\nassert x in [1, 2]\nassert is_binary(x)\nassert Enum.member?(xs, 1)')).toEqual([
      'x pattern 1',
      'x pattern 1',
      'x pattern 1',
      'x match 1',
      'x include 1',
      'x kind_of 1',
      'xs include 1',
    ]);
    expect(read('assert x\nrefute x\nassert x != nil\nrefute is_nil(x)\nrefute x == 1')).toEqual(['x truthy 0', 'x not truthy 0', 'x not nil 0', 'x not nil 0', 'x not != 1']);
    expect(read('assert_raise E, fn -> x end\nassert_raise E, "m", fn -> x end\nassert_receive {:a, 1}\nassert_receive {:a, _}\nassert_in_delta x, 1.0, 0.1\nassert x > 1 and x < 3')).toEqual([
      'x raise_error 1',
      'x raise_error 2',
      ':a receive 2',
      ':a receive 1',
      'x in_delta 1',
      'x > 1',
      'x < 1',
    ]);
    // A project's own assertion helper checks something, how much is unknown.
    expect(read('assert_file "lib/x.ex", "defmodule"')).toEqual(['"lib/x.ex" file 1']);
  });

  it('reads @tag, @describetag and @moduletag skips, todos and doctest options', () => {
    const text = `defmodule TagsTest do
  use ExUnit.Case

  @tag :skip
  test "a" do
    assert x == 1
  end

  @tag skip: "flaky on CI"
  test "b" do
    assert x
  end

  @tag skip: false
  test "c" do
    assert x
  end

  @tag :slow
  test "d" do
    assert x
  end

  test "e"

  doctest Foo, except: [bar: 1]

  describe "f" do
    @describetag :skip
    test "g" do
      assert x
    end
  end

  test "h" do
    assert x
  end
end

defmodule SkippedTest do
  use ExUnit.Case
  @moduletag :skip

  test "i", do: assert(1 + 1 == 2)
end
`;
    const m = analyzeElixirTestFile('tags_test.exs', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.name, t.modifiers.join(',')])).toEqual([
      ['a', 'skip'],
      ['b', 'skip'],
      ['c', ''],
      ['d', ''],
      ['e', 'todo'],
      ['doctest Foo', ''],
      ['g', 'skip'],
      ['h', ''],
      ['i', 'skip'],
    ]);
    // A doctest that leaves some functions out checks less than one that runs them all.
    expect(m.tests[5]!.assertions.map((a) => a.strength)).toEqual([1]);
    expect(m.suites.map((s) => [s.key, s.modifiers.join(',')])).toEqual([
      ['TagsTest', ''],
      ['TagsTest › f', 'skip'],
      ['SkippedTest', 'skip'],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `defmodule TrickyTest do
  use ExUnit.Case
  @moduledoc """
  Not code: end do fn
  """

  test "lexes" do
    a = ~s[a (b) c]
    b = ~r/end|do/i
    c = ?#
    d = %{do: 1, end: 2, "fn": 3}
    e = if a, do: 1, else: 2
    f = "#{Enum.map([1], fn x -> x end)} end"
    g = for x <- [1, 2], do: x * 2
    h = :"end"
    i = ~w(do end fn)a
    j =
      case b do
        {:ok, v} -> v
        _ -> nil
      end
    Enum.each([1, 2], fn n -> assert n > 0 end)
    conn
    |> get("/")
    |> json_response(200)
    assert j == nil
  end
end
`;
    const m = analyzeElixirTestFile('tricky_test.exs', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => t.name)).toEqual(['lexes']);
    expect(m.tests[0]!.assertions.map((a) => `${a.subject} ${a.matcher}`)).toEqual(['n >', 'j nil']);
    expect(readEndSource('defmodule X do\n  test "y" do\n', 'elixir').ok).toBe(false);
    expect(readEndSource('foo(1))\n', 'elixir').ok).toBe(false);
  });

  it('maps a test file to the code it tests', () => {
    expect(elixirSubjects('test/my_app/calc_test.exs')).toContain('lib/my_app/calc.ex');
    expect(elixirSubjects('apps/web/test/web/page_test.exs')).toContain('apps/web/lib/web/page.ex');
  });
});

describe('elixir tests: rules', () => {
  it('passes adding a test, renaming one, reformatting, adding an assertion and changing comments', async () => {
    expect(rules(await ex('  describe "parse/1" do\n', '  test "subtracts" do\n    assert Calc.sub(3, 1) == 2\n  end\n\n  describe "parse/1" do\n'))).toEqual([]);
    expect(rules(await ex('test "adds numbers"', 'test "adds two numbers"'))).toEqual([]);
    expect(rules(await ex('assert Calc.add(calc, -1, 1) == 0', 'assert(Calc.add(calc, -1, 1) == 0)'))).toEqual([]);
    expect(rules(await ex('      assert is_nil(Calc.last())\n', '      assert is_nil(Calc.last())\n      assert Calc.count() == 2\n'))).toEqual([]);
    expect(rules(await ex('  alias MyApp.Calc\n', '  # The calculator under test.\n  alias MyApp.Calc\n'))).toEqual([]);
    expect(rules(await ex('test "rounds", do: assert_in_delta(Calc.divide(1, 3), 0.333, 0.001)', 'test "rounds" do\n      assert_in_delta Calc.divide(1, 3), 0.333, 0.001\n    end'))).toEqual([]);
  });

  it('flags a removed test, a removed doctest and a removed assertion', async () => {
    expect(rules(await ex('    test "rejects nil", %{calc: calc} do\n      assert_raise ArgumentError, "nil given", fn ->\n        Calc.add(calc, nil, 1)\n      end\n    end\n', ''))).toEqual(['tests/removed-test']);
    const doctest = await ex('  doctest MyApp.Calc\n', '');
    expect(doctest.findings.map((f) => f.message)).toEqual(['Removed test "MyApp.CalcTest › doctest MyApp.Calc" (1 assertion).']);
    expect(rules(await ex('      assert is_nil(Calc.last())\n', ''))).toEqual(['tests/removed-assertion']);
  });

  it('flags loosened assertions and changed expected values', async () => {
    const [f] = only(await ex('assert Calc.add(calc, 1, 2) == 3', 'assert Calc.add(calc, 1, 2)'), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await ex('assert {:ok, [1, 2]} = Calc.parse("1 2")', 'assert {:ok, _} = Calc.parse("1 2")'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await ex('assert_receive {:saved, 12}', 'assert_receive {:saved, _}'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await ex('assert_raise ArgumentError, "nil given", fn ->', 'assert_raise ArgumentError, fn ->'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await ex('doctest MyApp.Calc', 'doctest MyApp.Calc, except: [parse: 1]'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await ex('assert Calc.add(calc, 1, 2) == 3', 'assert Calc.add(calc, 1, 2) == 4'))).toEqual(['tests/changed-expectation']);
  });

  it('flags skips by tag, and todos', async () => {
    const skip = await ex('    test "adds numbers"', '    @tag :skip\n    test "adds numbers"');
    expect(skip.findings.map((f) => f.message)).toEqual(['Test "MyApp.CalcTest › add/2 › adds numbers" is now skipped.']);
    expect(rules(await ex('    test "rejects nil"', '    @tag skip: "flaky"\n    test "rejects nil"'))).toEqual(['tests/skipped-test']);
    expect(rules(await ex('  describe "add/2" do\n', '  describe "add/2" do\n    @describetag :skip\n'))).toEqual(['tests/skipped-test']);
    expect(rules(await ex('  alias MyApp.Calc\n', '  alias MyApp.Calc\n  @moduletag :skip\n'))).toEqual(['tests/skipped-test']);
    // Another tag is not a skip.
    expect(rules(await ex('    test "adds numbers"', '    @tag :slow\n    test "adds numbers"'))).toEqual([]);
  });

  it('flags a swallowed failure and an always-true assertion', async () => {
    const swallowed = await ex('      Calc.save(self(), 12)\n', '      try do\n        Calc.save(self(), 12)\n      rescue\n        _ -> :ok\n      end\n');
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
    expect(rules(await ex('      assert is_nil(Calc.last())\n', '      assert is_nil(Calc.last())\n      assert 1 == 1\n'))).toEqual(['tests/tautological-assertion']);
  });

  it('does not flag a rescue that checks the error', async () => {
    const checked = '      try do\n        Calc.save(self(), 12)\n      rescue\n        e in ArgumentError -> assert e.message == "bad"\n      end\n';
    expect(rules(await ex('      Calc.save(self(), 12)\n', `      Calc.save(self(), 12)\n${checked}`))).toEqual([]);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [TEST_FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [TEST_FILE]: null, [SOURCE]: null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });
});

describe('elixir suppressions', () => {
  const LIB = 'lib/my_app/calc.ex';
  const CODE = 'defmodule MyApp.Calc do\n  def add(a, b) do\n    a + b\n  end\nend\n';
  const base = () => repo({ [LIB]: CODE });

  it('flags Credo disables, a file-wide one as an error', async () => {
    const line = await base().write({ [LIB]: CODE.replace('  def add', '  # credo:disable-for-next-line Credo.Check.Refactor.Nesting\n  def add') }).check();
    expect(line.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/lint', 'warning']]);
    const file = await base().write({ [LIB]: `# credo:disable-for-this-file\n${CODE}` }).check();
    expect(file.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/lint', 'error']]);
  });

  it('flags @dialyzer nowarn and coveralls-ignore', async () => {
    expect(rules(await base().write({ [LIB]: CODE.replace('  def add', '  @dialyzer {:nowarn_function, add: 2}\n  def add') }).check())).toEqual(['suppress/type-check']);
    const ignored = await base().write({ [LIB]: CODE.replace('  def add', '  # coveralls-ignore-start\n  def add').replace('  end\nend', '  end\n  # coveralls-ignore-stop\nend') }).check();
    expect(ignored.findings.map((f) => [f.rule, f.line])).toEqual([['suppress/coverage', 2]]);
  });

  it('does not flag the words in a string', async () => {
    expect(rules(await base().write({ [LIB]: CODE.replace('    a + b\n', '    IO.puts("@dialyzer :no_return")\n    a + b\n') }).check())).toEqual([]);
  });
});

describe('elixir configs', () => {
  it('flags Credo checks turned off, strict mode dropped and new exclusions', async () => {
    const CREDO = `%{
  configs: [
    %{
      name: "default",
      files: %{included: ["lib/", "test/"], excluded: [~r"/_build/", ~r"/deps/"]},
      strict: true,
      checks: [
        {Credo.Check.Readability.ModuleDoc, []},
        {Credo.Check.Refactor.Nesting, max_nesting: 2}
      ]
    }
  ]
}
`;
    const cfg = '.credo.exs';
    const off = await repo({ [cfg]: CREDO }).write({ [cfg]: CREDO.replace('{Credo.Check.Readability.ModuleDoc, []}', '{Credo.Check.Readability.ModuleDoc, false}') }).check();
    expect(off.findings.map((f) => f.message)).toEqual(['Turned off Credo check Credo.Check.Readability.ModuleDoc.']);
    const lax = await repo({ [cfg]: CREDO }).write({ [cfg]: CREDO.replace('strict: true', 'strict: false') }).check();
    expect(lax.findings.map((f) => [f.rule, f.severity])).toEqual([['config/lint-weakened', 'warning']]);
    const excluded = await repo({ [cfg]: CREDO }).write({ [cfg]: CREDO.replace('~r"/deps/"]', '~r"/deps/", "lib/legacy/"]') }).check();
    expect(excluded.findings.map((f) => f.message)).toEqual(['Credo no longer checks "lib/legacy/".']);
    // Turning a check on and excluding build output are fine.
    expect(rules(await repo({ [cfg]: CREDO }).write({ [cfg]: CREDO.replace('max_nesting: 2}', 'max_nesting: 2},\n        {Credo.Check.Readability.Specs, []}') }).check())).toEqual([]);
    expect(rules(await repo({ [cfg]: CREDO }).write({ [cfg]: CREDO.replace('~r"/deps/"]', '~r"/deps/", ~r"/node_modules/"]') }).check())).toEqual([]);
  });

  it('flags a lowered threshold, fewer test paths, alias exclusions and warnings no longer failing in mix.exs', async () => {
    const MIX = `defmodule MyApp.MixProject do
  use Mix.Project

  def project do
    [
      app: :my_app,
      version: "0.1.0",
      elixirc_options: [warnings_as_errors: true],
      test_coverage: [summary: [threshold: 85]],
      test_paths: ["test", "integration"],
      aliases: aliases()
    ]
  end

  defp aliases do
    [test: ["ecto.create --quiet", "test"]]
  end
end
`;
    const mix = 'mix.exs';
    const lowered = await repo({ [mix]: MIX }).write({ [mix]: MIX.replace('threshold: 85', 'threshold: 60') }).check();
    expect(lowered.findings.map((f) => f.message)).toEqual(['Lowered the mix test coverage threshold from 85% to 60%.']);
    const paths = await repo({ [mix]: MIX }).write({ [mix]: MIX.replace('["test", "integration"]', '["test"]') }).check();
    expect(paths.findings.map((f) => f.message)).toEqual(['mix test no longer runs the tests in "integration" (test_paths).']);
    const alias = await repo({ [mix]: MIX }).write({ [mix]: MIX.replace('"test"]]', '"test --exclude slow"]]') }).check();
    expect(alias.findings.map((f) => f.message)).toEqual(['mix test now skips tests tagged slow (--exclude slow in an alias).']);
    const warnings = await repo({ [mix]: MIX }).write({ [mix]: MIX.replace('      elixirc_options: [warnings_as_errors: true],\n', '') }).check();
    expect(warnings.findings.map((f) => [f.rule, f.message])).toEqual([['config/typecheck-loosened', 'Compiler warnings no longer fail the build (warnings_as_errors: true removed).']]);
    // A raised threshold, a new test path and a version bump are fine.
    expect(rules(await repo({ [mix]: MIX }).write({ [mix]: MIX.replace('threshold: 85', 'threshold: 90').replace('"integration"]', '"integration", "e2e"]').replace('0.1.0', '0.2.0') }).check())).toEqual([]);
  });

  it('flags a lower ExCoveralls minimum and new skipped files', async () => {
    const cov = 'coveralls.json';
    const text = '{\n  "coverage_options": { "minimum_coverage": 90 },\n  "skip_files": ["test/support"]\n}\n';
    const lowered = await repo({ [cov]: text }).write({ [cov]: text.replace('90', '75') }).check();
    expect(lowered.findings.map((f) => f.message)).toEqual(['Lowered the ExCoveralls coverage threshold from 90% to 75%.']);
    const skipped = await repo({ [cov]: text }).write({ [cov]: text.replace('["test/support"]', '["test/support", "lib/my_app/legacy"]') }).check();
    expect(skipped.findings.map((f) => [f.rule, f.severity])).toEqual([['config/test-config-weakened', 'warning']]);
    expect(rules(await repo({ [cov]: text }).write({ [cov]: '{ "coverage_options": { "minimum_coverage": [' }).check())).toEqual(['config/unreadable']);
  });

  it('flags new tag exclusions in test_helper.exs, but not :skip', async () => {
    const helper = 'test/test_helper.exs';
    const text = 'ExUnit.start(exclude: [:integration])\n';
    const report = await repo({ [helper]: text }).write({ [helper]: 'ExUnit.start(exclude: [:integration, :slow])\n' }).check();
    expect(report.findings.map((f) => f.message)).toEqual([`ExUnit now skips tests tagged :slow (exclude in ${helper}).`]);
    expect(rules(await repo({ [helper]: text }).write({ [helper]: 'ExUnit.start(exclude: [:integration, :skip])\n' }).check())).toEqual([]);
  });

  it('flags new entries in an existing Dialyzer ignore file', async () => {
    const ignore = '.dialyzer_ignore.exs';
    const text = '[\n  {"lib/a.ex", :no_return}\n]\n';
    const report = await repo({ [ignore]: text }).write({ [ignore]: '[\n  {"lib/a.ex", :no_return},\n  {"lib/b.ex", :call}\n]\n' }).check();
    expect(report.findings.map((f) => [f.rule, f.severity, f.message])).toEqual([['config/typecheck-loosened', 'warning', "Added 1 entry to Dialyzer's ignore file, so those warnings no longer fail the check."]]);
  });
});

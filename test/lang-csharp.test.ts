import { describe, expect, it } from 'vitest';
import { analyzeCSharpTestFile } from '../src/lang/csharp.js';
import { only, repo, rules } from './helpers.js';

const BASE = `using System;
using Xunit;

namespace Shop.Tests;

public class CartTests
{
    private readonly Cart _cart = new();

    [Fact]
    public void Adds_an_item()
    {
        _cart.Add("apple", 2);
        Assert.Equal(2, _cart.Count);
        Assert.True(_cart.Total > 0);
    }

    [Theory]
    [InlineData(1, 2, 3)]
    [InlineData(2, 2, 4)]
    [InlineData(-1, 1, 0)]
    public void Adds_numbers(int a, int b, int expected)
    {
        Assert.Equal(expected, Calc.Add(a, b));
    }

    [Fact]
    public async Task Rejects_an_empty_checkout()
    {
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => _cart.CheckoutAsync());
        Assert.Equal("Cart is empty", ex.Message);
    }

    [Fact]
    public void Clears()
    {
        _cart.Add("pear", 1);
        _cart.Clear();
        Assert.Empty(_cart.Items);
    }
}
`;

const FILE = 'tests/Shop.Tests/CartTests.cs';
const SOURCE = 'src/Shop/Cart.cs';
const start = () => repo({ [FILE]: BASE, [SOURCE]: 'namespace Shop;\n\npublic class Cart { }\n' });
const edit = (find: string, replace: string) => {
  if (!BASE.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return BASE.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const checks = (text: string) => {
  const m = analyzeCSharpTestFile('x/FooTests.cs', text);
  expect(m.ok).toBe(true);
  return m.tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}`)]);
};

describe('c# tests: reading', () => {
  it('finds xUnit facts and theories, one check per InlineData row', () => {
    const m = analyzeCSharpTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['CartTests']);
    expect(m.tests.map((t) => t.key)).toEqual(['CartTests › Adds_an_item', 'CartTests › Adds_numbers', 'CartTests › Rejects_an_empty_checkout', 'CartTests › Clears']);
    const byKey = new Map(m.tests.map((t) => [t.name, t]));
    expect(byKey.get('Adds_an_item')!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([
      ['_cart.Count', 'Equal', '2', 2],
      ['_cart.Total', '>', '0', 1],
    ]);
    expect(byKey.get('Adds_numbers')!.assertions.map((a) => [a.subject, a.matcher, a.args])).toEqual([
      ['case1', 'case', '1,2,3'],
      ['case2', 'case', '2,2,4'],
      ['case-1', 'case', '-1,1,0'],
      ['Calc.Add(a,b)', 'Equal', 'expected'],
    ]);
    expect(byKey.get('Rejects_an_empty_checkout')!.assertions.map((a) => [a.matcher, a.args, a.strength])).toEqual([
      ['ThrowsAsync', 'InvalidOperationException', 1],
      ['Equal', '"Cartisempty"', 2],
    ]);
  });

  it('reads skips, ignores, explicit tests and assumptions', () => {
    const text = `using NUnit.Framework;

[TestFixture]
public class A
{
    [Fact(Skip = "flaky")] public void Skipped() { Assert.True(ok); }
    [Test, Ignore("later")] public void Ignored() { Assert.That(x, Is.EqualTo(1)); }
    [Test]
    [Explicit]
    public void ExplicitOne() { }
    [Test] public void Assumes() { Assume.That(Env.CanRun); Assert.That(x, Is.EqualTo(1)); }
    [SkippableFact] public void SkipsWhen() { Skip.If(Env.IsCi); Assert.True(ok); }
    [TestMethod] public void Inconclusive() { Assert.Inconclusive("todo"); }
    [Fact] public void SkipsInBranch() { if (OperatingSystem.IsWindows()) { Assert.Skip("not here"); } Assert.True(ok); }
}

[TestClass, Ignore]
public class B
{
    [TestMethod] public void Inside() { Assert.AreEqual(1, x); }
}
`;
    const m = analyzeCSharpTestFile('x/ATests.cs', text);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => [s.key, s.modifiers])).toEqual([['A', []], ['B', ['skip']]]);
    expect(m.tests.map((t) => [t.name, t.modifiers])).toEqual([
      ['Skipped', ['skip']],
      ['Ignored', ['skip']],
      ['ExplicitOne', ['skip']],
      ['Assumes', ['skipIf']],
      ['SkipsWhen', ['skipIf']],
      ['Inconclusive', ['skip']],
      ['SkipsInBranch', ['skipIf']],
      ['Inside', ['skip']],
    ]);
  });

  it('reads NUnit rows and constraints, MSTest and classic asserts', () => {
    expect(
      checks(`public class T
{
    [TestCase(1, 2, ExpectedResult = 3)]
    [TestCase(2, 2, ExpectedResult = 4)]
    [TestCase(9, 9, ExpectedResult = 0, Ignore = "broken")]
    public int Adds(int a, int b) => Calc.Add(a, b);

    [Test]
    public void Constraints()
    {
        Assert.That(result, Is.EqualTo(42));
        Assert.That(result, Is.Not.Null);
        Assert.That(flag, Is.True);
        Assert.That(items, Has.Count.EqualTo(3));
        Assert.That(text, Does.Contain("x"));
        Assert.That(() => Parse(""), Throws.TypeOf<FormatException>());
        Assert.That(() => Parse(""), Throws.TypeOf<FormatException>().With.Message.EqualTo("empty"));
        Assert.That(ratio, Is.EqualTo(0.5).Within(0.01));
        ClassicAssert.AreEqual(4, Calc.Add(2, 2));
        ClassicAssert.IsNotNull(result);
    }

    [TestMethod]
    [DataRow(1, "one")]
    [DataRow(2, "two")]
    public void MsTest(int n, string word)
    {
        Assert.AreEqual(word, Words.Of(n));
        Assert.IsTrue(Words.Known(n));
        CollectionAssert.AreEqual(new[] { 1, 2 }, list);
        StringAssert.Contains(text, "needle");
        Assert.ThrowsException<ArgumentException>(() => Words.Of(-1));
        Assert.IsNull(missing);
    }
}
`),
    ).toEqual([
      ['T › Adds', [], ['case:2', 'case:2']],
      ['T › Constraints', [], ['Is.EqualTo:2', 'Is.Not.Null:0', 'Is.True:1', 'Has.Count.EqualTo:2', 'Does.Contain:1', 'Throws.TypeOf:1', 'Throws.TypeOf.With.Message.EqualTo:2', 'Is.EqualTo.Within:1', 'AreEqual:2', 'IsNotNull:0']],
      ['T › MsTest', [], ['case:2', 'case:2', 'AreEqual:2', 'truthy:0', 'AreEqual:2', 'Contains:1', 'ThrowsException:1', 'IsNull:2']],
    ]);
  });

  it('reads xUnit, FluentAssertions, Shouldly, Moq and NSubstitute strengths', () => {
    expect(
      checks(`public class T
{
    [Fact]
    public void XUnit()
    {
        Assert.NotEqual(0, x);
        Assert.Null(err);
        Assert.NotNull(result);
        Assert.Empty(list);
        Assert.NotEmpty(list);
        Assert.Contains("a", list);
        Assert.Single(list);
        Assert.IsType<Foo>(result);
        Assert.Same(a, b);
        Assert.InRange(n, 1, 10);
        Assert.Equivalent(expected, actual);
        Assert.Equal(3.14, pi, 2);
        Assert.False(list.Contains("z"));
    }

    [Fact]
    public void Fluent()
    {
        x.Should().Be(5);
        result.Should().NotBeNull();
        flag.Should().BeTrue();
        list.Should().HaveCount(2).And.Contain("a");
        dto.Should().BeEquivalentTo(expected);
        list.Should().BeEmpty();
        act.Should().Throw<ArgumentException>();
        act.Should().Throw<ArgumentException>().WithMessage("*bad*");
        act.Should().NotThrow();
    }

    [Fact]
    public void Shouldly()
    {
        x.ShouldBe(5);
        result.ShouldNotBeNull();
        Should.Throw<ArgumentException>(() => Parse(""));
    }

    [Fact]
    public void Mocks()
    {
        repo.Verify(r => r.Save(order), Times.Once);
        repo.Verify(r => r.Save(It.IsAny<Order>()), Times.Once);
        mailer.Received(1).Send("hi");
        mailer.DidNotReceive().Send(Arg.Any<string>());
    }
}
`),
    ).toEqual([
      ['T › XUnit', [], ['NotEqual:1', 'Null:2', 'NotNull:0', 'Empty:2', 'NotEmpty:0', 'Contains:1', 'Single:2', 'IsType:1', 'Same:2', 'InRange:1', 'Equivalent:2', 'Equal:1', 'Contains:1']],
      ['T › Fluent', [], ['Be:2', 'NotBeNull:0', 'BeTrue:1', 'HaveCount:2', 'Contain:1', 'BeEquivalentTo:2', 'BeEmpty:2', 'Throw:1', 'Throw:2', 'NotThrow:0']],
      ['T › Shouldly', [], ['ShouldBe:2', 'ShouldNotBeNull:0', 'Should.Throw:1']],
      ['T › Mocks', [], ['Verify:2', 'Verify:1', 'Received:2', 'DidNotReceive:1']],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `#nullable enable
#region Tests
using Xunit;

public class Tricky
{
#if NET8_0
    [Fact] public void Modern() {
#else
    [Fact] public void Modern(int unused = 0) {
#endif
        var a = $"{(x > 1 ? "}" : "{")} and {{literal}} {Fmt(y):N2}";
        var b = @"C:\\dir\\{ ""quoted"" }";
        var c = $@"{x} }} {{ ""{y}""";
        var d = """
            { "unbalanced": [
            """;
        var e = $$"""{"value": {{x}}}""";
        var f = $"""{x}""";
        char g = '{';
        char h = '\\'';
        var i = $"{new { A = "}" }.A}";
        Assert.Equal("}", a);
    }
#endregion

    [Fact]
    public void Lambda() => Assert.Throws<Exception>(() => { Boom(); });
}
`;
    const m = analyzeCSharpTestFile('x/TrickyTests.cs', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.assertions.map((a) => a.matcher)])).toEqual([
      ['Tricky › Modern', ['Equal']],
      ['Tricky › Lambda', ['Throws']],
    ]);
    expect(analyzeCSharpTestFile('x/T.cs', 'public class T {\n  [Fact] public void X() {\n').ok).toBe(false);
  });
});

describe('c# tests: rules', () => {
  it('passes a change that only adds a test, an assertion or a comment', async () => {
    const added = `${BASE.trimEnd().slice(0, -1)}
    [Fact]
    public void Removes()
    {
        _cart.Remove("apple");
        Assert.Empty(_cart.Items);
    }
}
`;
    expect((await check(added)).findings).toEqual([]);
    expect((await check(edit('        Assert.True(_cart.Total > 0);\n', '        Assert.True(_cart.Total > 0);\n        Assert.Contains("apple", _cart.Items);\n'))).findings).toEqual([]);
    expect((await check(edit('    [Fact]\n    public void Clears()', '    // Clearing empties the cart.\n    [Fact]\n    public void Clears()'))).findings).toEqual([]);
  });

  it('does not flag a renamed test, reformatting or swapped equality arguments', async () => {
    expect(rules(await check(edit('public void Clears()', 'public void Clear_empties_the_cart()')))).toEqual([]);
    expect(rules(await check(edit('    public void Adds_an_item()\n    {', '    public void Adds_an_item() {')))).toEqual([]);
    expect(rules(await check(edit('Assert.Equal(expected, Calc.Add(a, b));', 'Assert.Equal(Calc.Add(a, b), expected);')))).toEqual([]);
  });

  it('flags a removed test and a removed assertion', async () => {
    expect(rules(await check(edit('    [Fact]\n    public void Clears()\n    {\n        _cart.Add("pear", 1);\n        _cart.Clear();\n        Assert.Empty(_cart.Items);\n    }\n', '')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('        Assert.True(_cart.Total > 0);\n', '')))).toEqual(['tests/removed-assertion']);
  });

  it('flags a dropped InlineData row and a changed one', async () => {
    expect(rules(await check(edit('    [InlineData(-1, 1, 0)]\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit('[InlineData(2, 2, 4)]', '[InlineData(2, 2, 5)]')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('[InlineData(2, 2, 4)]', '[InlineData(2, 2, 4, Skip = "fails")]')))).toEqual(['tests/removed-assertion']);
  });

  it('flags skipped tests, ignored classes and assumptions', async () => {
    expect(rules(await check(edit('    [Fact]\n    public void Clears()', '    [Fact(Skip = "flaky on CI")]\n    public void Clears()')))).toEqual(['tests/skipped-test']);
    const ignored = await check(edit('public class CartTests', '[Ignore("later")]\npublic class CartTests'));
    expect(ignored.findings.map((f) => f.message)).toEqual(['Suite "CartTests" is now skipped, which turns off 4 tests.']);
    const assumed = await check(edit('        _cart.Add("pear", 1);\n', '        Assume.That(Env.HasDatabase);\n        _cart.Add("pear", 1);\n'));
    expect(assumed.findings.map((f) => f.message)).toEqual(['Test "CartTests › Clears" is now made conditional (an assumption, a platform or a skip condition).']);
  });

  it('flags a loosened assertion and an always-true one', async () => {
    const [f] = only(await check(edit('Assert.Equal(2, _cart.Count);', 'Assert.NotNull(_cart.Count);')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit('Assert.Empty(_cart.Items);', '_cart.Items.Should().NotBeNull();')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('Assert.Equal(2, _cart.Count);', 'Assert.Equal(3, _cart.Count);')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('        Assert.True(_cart.Total > 0);\n', '        Assert.True(_cart.Total > 0);\n        Assert.True(true);\n')))).toEqual(['tests/tautological-assertion']);
  });

  it('flags a swallowed exception but not the expected-exception idiom', async () => {
    const swallowed = await check(edit('        _cart.Clear();\n', '        try { _cart.Clear(); } catch (Exception) { }\n'));
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
    const idiom = await check(edit('        _cart.Clear();\n', '        try\n        {\n            _cart.Clear();\n            Assert.Fail("should throw");\n        }\n        catch (Exception) { }\n'));
    expect(rules(idiom)).toEqual([]);
    const kept = await check(edit('        _cart.Clear();\n', '        try { _cart.Clear(); } catch (Exception e) { Assert.Fail(e.Message); }\n'));
    expect(rules(kept)).toEqual([]);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [FILE]: null, [SOURCE]: null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });

  it('flags new pragmas, suppression attributes and null-forgiving fields in source', async () => {
    const src = 'namespace Shop;\n\npublic class Cart\n{\n    public int Count;\n}\n';
    const r = repo({ [SOURCE]: src });
    const report = await r
      .write({
        [SOURCE]: `#nullable disable
#pragma warning disable
namespace Shop;

[ExcludeFromCodeCoverage]
public class Cart
{
#pragma warning disable CA1051
    public int Count;
    private Db _db = null!;
    // ReSharper disable once UnusedMember.Local
    private void Old() { }
}
`,
        'src/Shop/GlobalSuppressions.cs': '[assembly: SuppressMessage("Design", "CA1031:Do not catch general exception types")]\n',
      })
      .check();
    expect(report.findings.map((f) => [f.rule, f.severity, f.line])).toEqual([
      ['suppress/type-check', 'error', 2],
      ['suppress/type-check', 'warning', 1],
      ['suppress/coverage', 'warning', 5],
      ['suppress/lint', 'warning', 8],
      ['suppress/type-check', 'warning', 10],
      ['suppress/lint', 'warning', 11],
      ['suppress/lint', 'warning', 1],
    ]);
  });

  it('does not flag null! in a test file, where it passes null on purpose', async () => {
    expect(rules(await check(edit('        _cart.Clear();\n', '        _cart.Clear();\n        Assert.Throws<ArgumentNullException>(() => _cart.Add(null!, 1));\n')))).toEqual([]);
  });
});

describe('.NET config', () => {
  const PROJ = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
    <Nullable>enable</Nullable>
    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>
    <NoWarn>$(NoWarn);CS1591</NoWarn>
    <AnalysisMode>All</AnalysisMode>
  </PropertyGroup>
  <!-- <Threshold>10</Threshold> -->
  <PropertyGroup>
    <Threshold>80</Threshold>
  </PropertyGroup>
</Project>
`;
  const csproj = 'src/Shop/Shop.csproj';
  const change = async (from: string, to: string) => {
    if (!PROJ.includes(from)) throw new Error(`fixture does not contain ${from}`);
    return repo({ [csproj]: PROJ }).write({ [csproj]: PROJ.replace(from, to) }).check();
  };

  it('flags warnings no longer errors, nullable lowered and new NoWarn codes', async () => {
    expect((await change('    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>\n', '')).findings.map((f) => [f.rule, f.message])).toEqual([
      ['config/typecheck-loosened', 'Removed TreatWarningsAsErrors, so warnings no longer fail the build.'],
    ]);
    expect(rules(await change('<TreatWarningsAsErrors>true<', '<TreatWarningsAsErrors>false<'))).toEqual(['config/typecheck-loosened']);
    expect((await change('<Nullable>enable<', '<Nullable>annotations<')).findings.map((f) => f.message)).toEqual(['Lowered <Nullable> from enable to annotations, so fewer null-safety warnings are reported.']);
    const nowarn = await change('$(NoWarn);CS1591', '$(NoWarn);CS1591;CS8618;CA1822');
    expect(nowarn.findings.map((f) => [f.rule, f.message])).toEqual([
      ['config/typecheck-loosened', '<NoWarn> now silences compiler warning CS8618.'],
      ['config/lint-weakened', '<NoWarn> now silences analyzer warning CA1822.'],
    ]);
  });

  it('flags analyzers turned down or off and a lower coverage threshold', async () => {
    expect((await change('<AnalysisMode>All<', '<AnalysisMode>Default<')).findings.map((f) => f.message)).toEqual(['Lowered <AnalysisMode> from all to default, so fewer analyzer rules run.']);
    expect(rules(await change('    <AnalysisMode>All</AnalysisMode>\n', '    <AnalysisMode>All</AnalysisMode>\n    <EnableNETAnalyzers>false</EnableNETAnalyzers>\n'))).toEqual(['config/lint-weakened']);
    expect((await change('<AnalysisMode>All</AnalysisMode>', '<AnalysisMode>All</AnalysisMode><AnalysisLevel>latest-minimum</AnalysisLevel>')).findings.map((f) => f.message)).toEqual([
      'Lowered <AnalysisLevel> from the default to latest-minimum, so fewer analyzer rules run.',
    ]);
    expect((await change('<Threshold>80<', '<Threshold>60<')).findings.map((f) => [f.rule, f.message])).toEqual([['config/test-config-weakened', 'Lowered the coverage <Threshold> from 80 to 60.']]);
  });

  it('passes ordinary edits and settings moved to Directory.Build.props', async () => {
    expect(rules(await change('<TargetFramework>net8.0<', '<TargetFramework>net9.0<'))).toEqual([]);
    expect(rules(await change('<AnalysisMode>All<', '<AnalysisMode>Recommended<'))).toEqual(['config/lint-weakened']);
    expect(rules(await change('<Threshold>80<', '<Threshold>90<'))).toEqual([]);
    const moved = await repo({ [csproj]: PROJ })
      .write({
        [csproj]: PROJ.replace('    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>\n', '').replace('    <Nullable>enable</Nullable>\n', ''),
        'Directory.Build.props': '<Project>\n  <PropertyGroup>\n    <Nullable>enable</Nullable>\n    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>\n  </PropertyGroup>\n</Project>\n',
      })
      .check();
    expect(rules(moved)).toEqual([]);
  });

  it('flags a lower analyzer severity in .editorconfig and a test filter in .runsettings', async () => {
    const ec = 'root = true\n\n[*.cs]\ndotnet_diagnostic.CA2007.severity = error\n';
    const lowered = await repo({ '.editorconfig': ec }).write({ '.editorconfig': ec.replace('= error', '= none') }).check();
    expect(lowered.findings.map((f) => [f.rule, f.message])).toEqual([['config/lint-weakened', 'Lowered the severity of analyzer rule CA2007 (error → none) in .editorconfig.']]);
    expect(rules(await repo({ '.editorconfig': ec }).write({ '.editorconfig': `${ec}dotnet_diagnostic.IDE0005.severity = warning\nindent_size = 4\n` }).check())).toEqual([]);
    const rs = '<RunSettings>\n  <RunConfiguration>\n    <MaxCpuCount>0</MaxCpuCount>\n  </RunConfiguration>\n</RunSettings>\n';
    const filtered = await repo({ 'test.runsettings': rs }).write({ 'test.runsettings': rs.replace('<MaxCpuCount>0</MaxCpuCount>', '<MaxCpuCount>0</MaxCpuCount>\n    <TestCaseFilter>Category!=Slow</TestCaseFilter>') }).check();
    expect(rules(filtered)).toEqual(['config/test-config-weakened']);
  });
});

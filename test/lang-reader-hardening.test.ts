import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { analyzeElixirTestFile, ELIXIR_SUPPRESSIONS } from '../src/lang/elixir.js';
import { readEndSource } from '../src/lang/endSource.js';
import { analyzePhpTestFile } from '../src/lang/php.js';
import { analyzeRubyTestFile } from '../src/lang/ruby.js';
import { suppressRules } from '../src/rules/suppress.js';
import type { FileChange } from '../src/types.js';

function changedFile(path: string, after: string, before = ''): FileChange {
  return {
    path,
    status: 'modified',
    before,
    after,
    binary: false,
    hunks: [],
    addedLines: new Set(after.split('\n').map((_, i) => i + 1)),
    deletedLines: new Set(),
    additions: after.split('\n').length,
    deletions: 0,
  };
}

async function suppressionDrafts(path: string, after: string) {
  return suppressRules.run({
    files: [changedFile(path, after)],
    m: { isTest: () => false },
  } as never);
}

describe('Ruby, PHP and Elixir reader hardening', () => {
  it('normalizes quoted and braced RSpec metadata', () => {
    const m = analyzeRubyTestFile('x_spec.rb', `describe "x" do
  it "quoted", :"skip" do
    expect(1).to eq(1)
  end
  it "hash", { "skip": true } do
    expect(1).to eq(1)
  end
  it "double splat", **{ skip: true } do
    expect(1).to eq(1)
  end
  it "false", { skip: false } do
    expect(1).to eq(1)
  end
end
`);
    expect(m.tests.map((t) => [t.name, t.modifiers])).toEqual([
      ['quoted', ['skip']],
      ['hash', ['skip']],
      ['double splat', ['skip']],
      ['false', []],
    ]);
  });

  it('models Minitest discovery bases and visibility changes', () => {
    const m = analyzeRubyTestFile('x_test.rb', `class BaseTest < Minitest::Test
  private
  def test_hidden
    assert true
  end
end

class RebasedTest < Object
  def test_not_collected
    assert true
  end
end

class NamedPrivateTest < Minitest::Test
  def test_named
    assert true
  end
  private :test_named
end
`);
    expect(m.tests.map((t) => [t.name, t.modifiers])).toEqual([
      ['test_hidden', ['skip']],
      ['test_not_collected', ['skip']],
      ['test_named', ['skip']],
    ]);
  });

  it('recognizes Ruby skip exceptions and unconditional raises', () => {
    const m = analyzeRubyTestFile('x_spec.rb', `describe "x" do
  it "skip" do
    raise Minitest::Skip
  end
  it "pending" do
    raise RSpec::Core::PendingExampleFixedError
  end
  it "raises" do
    raise RuntimeError
    expect(1).to eq(1)
  end
end
`);
    expect(m.tests.map((t) => [t.name, t.modifiers, t.earlyReturns])).toEqual([
      ['skip', ['skip'], []],
      ['pending', ['skip'], []],
      ['raises', [], [9]],
    ]);
  });

  it('recognizes the extra conditional Ruby skip forms', () => {
    const m = analyzeRubyTestFile('x_test.rb', `describe "x" do
  it "one" do
    skip_until ready?
  end
  it "two" do
    omit_if flaky?
  end
  it "three" do
    pend_unless stable?
  end
end
`);
    expect(m.tests.map((t) => t.modifiers)).toEqual([['skip'], ['skipIf'], ['skipIf']]);
  });

  it('marks abstract and rebased PHPUnit classes as undiscoverable', () => {
    const m = analyzePhpTestFile('XTest.php', `<?php
abstract class AbstractTest extends TestCase {
  public function testA() { $this->assertTrue(true); }
}
class RebasedTest extends Object {
  public function testB() { $this->assertTrue(true); }
}
`);
    expect(m.suites.map((s) => [s.name, s.modifiers])).toEqual([
      ['AbstractTest', ['skip']],
      ['RebasedTest', ['skip']],
    ]);
    expect(m.tests.map((t) => [t.name, t.modifiers])).toEqual([
      ['testA', ['skip']],
      ['testB', ['skip']],
    ]);
  });

  it('recognizes PHPUnit skip exceptions and direct throws', () => {
    const m = analyzePhpTestFile('XTest.php', `<?php
class XTest extends TestCase {
  public function testSkip() {
    throw new \\PHPUnit\\Framework\\SkippedWithMessageException('later');
  }
  public function testIncomplete() {
    throw new \\PHPUnit\\Framework\\IncompleteTestError('later');
  }
  public function testRaise() {
    throw new RuntimeException('broken');
    $this->assertTrue(true);
  }
}
`);
    expect(m.tests.map((t) => [t.name, t.modifiers, t.earlyReturns])).toEqual([
      ['testSkip', ['skip'], []],
      ['testIncomplete', ['skip'], []],
      ['testRaise', [], [10]],
    ]);
  });

  it('rejects ambiguous PHP tags and keeps comments inside interpolation balanced', () => {
    expect(analyzePhpTestFile('x.php', `<? echo 'short'; class XTest extends TestCase {}`).ok).toBe(false);
    expect(analyzePhpTestFile('x.php', `<?PHP class XTest extends TestCase {}`).ok).toBe(false);
    expect(analyzePhpTestFile('x.php', `<?php\f class XTest extends TestCase {}`).ok).toBe(false);
    const m = analyzePhpTestFile('x.php', `<?php
class XTest extends TestCase {
  public function testInterpolation() {
    $value = "{$object /* a } quote \\" */ ->name}";
    $this->markTestSkipped('later');
    $this->assertTrue(true);
  }
}
`);
    expect(m.ok).toBe(true);
    expect(m.tests[0]?.modifiers).toEqual(['skip']);
    expect(m.tests[0]?.assertions.map((a) => a.matcher)).toEqual(['truthy']);
  });

  it('recognizes quoted, keyword and tuple ExUnit skip tags', () => {
    const m = analyzeElixirTestFile('x_test.exs', `defmodule XTest do
  use ExUnit.Case
  @tag :"skip"
  test "atom" do
    assert true
  end
  @tag "skip": true
  test "string key" do
    assert true
  end
  @tag [{:skip, true}]
  test "tuple" do
    assert true
  end
  @tag [{:skip, false}]
  test "false tuple" do
    assert true
  end
  @tag reason: :skip
  test "value atom" do
    assert true
  end
  @tag reason: "skip"
  test "value string" do
    assert true
  end
end
`);
    expect(m.tests.map((t) => [t.name, t.modifiers])).toEqual([
      ['atom', ['skip']],
      ['string key', ['skip']],
      ['tuple', ['skip']],
      ['false tuple', []],
      ['value atom', []],
      ['value string', []],
    ]);
  });

  it('matches Ruby lexical boundaries for BOMs, heredocs and begin comments', () => {
    const bom = analyzeRubyTestFile('x_spec.rb', `\ufeff=begin
it "commented" do
  expect(1).to eq(1)
end
=end
`);
    expect(bom.ok).toBe(true);
    expect(bom.tests).toHaveLength(0);
    expect(readEndSource('x = <<LABEL\ntext\nLABEL \nassert x\n', 'ruby').ok).toBe(false);
    expect(readEndSource('=begin\ncomment\n=end.\n', 'ruby').ok).toBe(false);
    expect(readEndSource('=begin\ncomment\n=end-x\n', 'ruby').ok).toBe(false);
  });

  it('keeps suppression scans linear on long files', async () => {
    const count = 8_000;
    const nocov = Array.from({ length: count }, (_, i) => `# :nocov: ${i}`).join('\n');
    const start = performance.now();
    const drafts = await suppressionDrafts('lib/large.rb', nocov);
    const elapsed = performance.now() - start;
    expect(drafts.filter((d) => d.rule === 'suppress/coverage')).toHaveLength(count / 2);
    expect(elapsed).toBeLessThan(500);

    const disables = Array.from({ length: count }, () => '# rubocop:disable Style/Foo').join('\n');
    const second = performance.now();
    const lint = await suppressionDrafts('lib/large.rb', disables);
    expect(performance.now() - second).toBeLessThan(500);
    expect(lint.filter((d) => d.severity === 'error')).toHaveLength(count);
  });

  it('keeps Ruby character-literal lookaheads bounded', () => {
    const qs = `describe "x" do\n  it "y" do\n    ${Array.from({ length: 400 }, () => 'foo ?{').join(' ')}\n  end\nend\n`;
    let probes = 0;
    const original = RegExp.prototype.test;
    const spy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, input: string) {
      if (this.source === '\\s:\\s') probes++;
      return original.call(this, input);
    });
    try {
      expect(readEndSource(qs, 'ruby').ok).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(probes).toBe(0);
  });

  it('does not let an unterminated Ruby argument literal consume following lines', () => {
    const slashes = `describe "x" do\n  it "y" do\n    foo /#{\n  end\nend\n`;
    expect(readEndSource(slashes, 'ruby').ok).toBe(false);
  });

  it('walks blank lines with a bounded number of whitespace probes', () => {
    const readCountingWhitespace = (count: number) => {
      const blankLines = `value =\n${Array.from({ length: count }, () => ' '.repeat(8)).join('\n')}\n1\n`;
      let probes = 0;
      const original = RegExp.prototype.test;
      const spy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, input: string) {
        if (this.source === '\\s') probes++;
        return original.call(this, input);
      });
      try {
        return { source: readEndSource(blankLines, 'ruby'), probes };
      } finally {
        spy.mockRestore();
      }
    };
    const { source, probes } = readCountingWhitespace(80);
    expect(source.ok).toBe(true);
    expect(probes).toBeLessThanOrEqual(3 * readCountingWhitespace(40).probes);
  });

  it('keeps Ruby brace classification correct with unmatched closers', () => {
    const braces = `describe "x" do\n  it "y" do\n    ${Array.from({ length: 40 }, () => ') {').join(' ')}\n  end\nend\n`;
    expect(readEndSource(braces, 'ruby').ok).toBe(false);
  });

  it('keeps the Dialyzer suppression expression bounded on a long separator run', () => {
    const re = ELIXIR_SUPPRESSIONS.find((p) => p.rule === 'suppress/type-check')!.re;
    const line = `@dialyzer${' '.repeat(3_000)}x`;
    const start = performance.now();
    expect(re.test(line)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1_500);
  });
});

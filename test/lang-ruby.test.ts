import { describe, expect, it } from 'vitest';
import { readEndSource } from '../src/lang/endSource.js';
import { analyzeRubyTestFile, rubySubjects } from '../src/lang/ruby.js';
import { only, repo, rules } from './helpers.js';

const SPEC = `# frozen_string_literal: true

require "rails_helper"

RSpec.describe Calculator, type: :model do
  subject(:calc) { described_class.new }

  describe "#add" do
    it "adds numbers" do
      expect(calc.add(1, 2)).to eq(3)
      expect(calc.add(-1, 1)).to eq 0
    end

    it "rejects nil" do
      expect { calc.add(nil, 1) }.to raise_error(ArgumentError, "nil given")
    end
  end

  context "when parsing" do
    it "reads text" do
      text = <<~TEXT
        if this were code it would open a block
        end end
      TEXT
      expect(calc.parse(text)).to contain_exactly("if", "end")
      expect(calc.last).to be_nil
    end

    it "calls the store" do
      store = instance_double(Store)
      allow(store).to receive(:load).and_return([])
      calc.save(store)
      expect(store).to have_received(:write).with("1 2")
    end
  end
end
`;

const MINITEST = `require "test_helper"

class CalculatorTest < ActiveSupport::TestCase
  setup do
    @calc = Calculator.new
  end

  test "adds" do
    assert_equal 3, @calc.add(1, 2)
    assert_nil @calc.last
  end

  def test_divides
    assert_in_delta 0.5, @calc.divide(1, 2), 0.001
    assert_raises(ZeroDivisionError) { @calc.divide(1, 0) }
  end

  def test_parses
    assert_includes @calc.parse("1 2"), 1
    _(@calc.parse("")).must_be_empty
  end
end
`;

const SPEC_FILE = 'spec/models/calculator_spec.rb';
const TEST_FILE = 'test/models/calculator_test.rb';
const SOURCE = 'app/models/calculator.rb';
const start = () => repo({ [SPEC_FILE]: SPEC, [TEST_FILE]: MINITEST, [SOURCE]: 'class Calculator\nend\n' });
const edit = (base: string, find: string, replace: string) => {
  if (!base.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return base.replace(find, replace);
};
const spec = (find: string, replace: string) => start().write({ [SPEC_FILE]: edit(SPEC, find, replace) }).check();
const mini = (find: string, replace: string) => start().write({ [TEST_FILE]: edit(MINITEST, find, replace) }).check();

describe('ruby tests: reading', () => {
  it('finds RSpec groups and examples with their matchers', () => {
    const m = analyzeRubyTestFile(SPEC_FILE, SPEC);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['Calculator', 'Calculator › #add', 'Calculator › when parsing']);
    expect(m.tests.map((t) => t.key)).toEqual(['Calculator › #add › adds numbers', 'Calculator › #add › rejects nil', 'Calculator › when parsing › reads text', 'Calculator › when parsing › calls the store']);
    const [adds, rejects, reads, store] = m.tests;
    expect(adds!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([
      ['calc.add(1,2)', '==', '3', 2],
      ['calc.add(-1,1)', '==', '0', 2],
    ]);
    expect(rejects!.assertions.map((a) => [a.subject, a.matcher, a.strength])).toEqual([['calc.add(nil,1)', 'raise_error', 2]]);
    // The heredoc's `if` and `end` are text, and the expectation after it still counts.
    expect(reads!.assertions.map((a) => [a.matcher, a.strength])).toEqual([
      ['contain_exactly', 2],
      ['nil', 2],
    ]);
    // `allow` sets up a stub; only the expectation checks.
    expect(store!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['store', 'have_received', ':write.with("12")', 2]]);
  });

  it('reads Minitest classes, test methods, Rails tests and spec-style expectations', () => {
    const m = analyzeRubyTestFile(TEST_FILE, MINITEST);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['CalculatorTest']);
    expect(m.tests.map((t) => t.name)).toEqual(['adds', 'test_divides', 'test_parses']);
    expect(m.tests.flatMap((t) => t.assertions.map((a) => [a.subject, a.matcher, a.strength]))).toEqual([
      ['@calc.add(1,2)', '==', 2],
      ['@calc.last', 'nil', 2],
      ['@calc.divide(1,2)', 'in_delta', 1],
      ['@calc.divide(1,0)', 'raise_error', 1],
      ['@calc.parse("12")', 'include', 1],
      ['@calc.parse("")', 'empty', 2],
    ]);
  });

  it('gives each matcher a strength', () => {
    const strengths = (body: string) => analyzeRubyTestFile('x_spec.rb', `describe "x" do\n  it "y" do\n${body}\n  end\nend\n`).tests[0]!.assertions.map((a) => `${a.negated ? 'not ' : ''}${a.matcher} ${a.strength}`);
    expect(strengths('expect(x).to eq(1)\nexpect(x).to eql(1)\nexpect(x).to be(y)\nexpect(x).to match(/a/)\nexpect(x).to match_array([1])\nexpect(r).to have_http_status(:ok)')).toEqual(['== 2', '== 2', 'equal 2', 'match 2', 'contain_exactly 2', 'have_http_status 2']);
    expect(strengths('expect(x).to include(1)\nexpect(x).to have_attributes(a: kind_of(Integer))\nexpect(x).to be_a(Foo)\nexpect { x }.to raise_error(Foo)\nexpect { x }.to change { y }\nexpect(x).to be > 3\nexpect(x).to be_within(0.1).of(1)')).toEqual(['include 1', 'have_attributes 1', 'kind_of 1', 'raise_error 1', 'change 1', '> 1', 'in_delta 1']);
    expect(strengths('expect(x).to be_truthy\nexpect(x).to be_present\nexpect { x }.to raise_error')).toEqual(['truthy 0', 'truthy 0', 'raise_error 0']);
    expect(strengths('expect(x).not_to eq(1)\nexpect(x).not_to be_nil\nexpect(x).to_not be_nil\nx.should_not be_nil\nis_expected.to eq(2)\nx.should == 2')).toEqual(['not != 1', 'not nil 0', 'not nil 0', 'not nil 0', '== 2', '== 2']);
    expect(strengths('expect(x).to receive(:y).with(1)\nexpect(x).to receive(:y).with(anything)\nexpect(x).to have_received(:y)\nexpect { x }.to change { y }.by(1)\nexpect { x }.to raise_error(Foo, "m")')).toEqual(['receive 2', 'receive 1', 'have_received 1', 'change 2', 'raise_error 2']);
    expect(strengths('assert_equal 1, x\nassert x == 1\nassert x\nrefute_nil x\nassert_match(/a/, x)\nassert_empty x\nassert_difference("A.count") { a }\nassert_response :ok\nassert_nothing_raised { x }\nrefute x.nil?')).toEqual(['== 2', '== 2', 'truthy 0', 'not nil 0', 'match 2', 'empty 2', 'difference 2', 'response 2', 'not raise_error 0', 'not nil 0']);
    expect(strengths('_(x).must_equal 1\nvalue(x).must_be_nil\n_ { x }.must_raise Foo\nexpect(x).to eq(true)')).toEqual(['== 2', 'nil 2', 'raise_error 1', '== 1']);
  });

  it('reads matchers that stand for several checks, mocks and helpers', () => {
    const read = (body: string) => analyzeRubyTestFile('x_spec.rb', `describe "x" do\n  it "y" do\n${body}\n  end\nend\n`).tests[0]!.assertions.map((a) => `${a.subject} ${a.negated ? 'not ' : ''}${a.matcher} ${a.strength}`);
    // One check per argument, so folding three lines into one loses nothing.
    expect(read('expect(out).not_to include("a", "b")')).toEqual(['out not include 1', 'out not include 1']);
    // have_attributes reads like the matchers it replaces.
    expect(read('expect(app).to have_attributes(installed?: true, version: "1.2")')).toEqual(['app be_installed 1', 'app.version == 2']);
    // A block that checks the error pins it as much as a message does.
    expect(read('expect { run }.to raise_error(Failed) { |e| expect(e.message).to eq("x") }')[0]).toBe('run raise_error 2');
    // A string is found anywhere in the text; a regex is not.
    expect(read('expect(out).to match("done")\nexpect(out).to match(/^done$/)')).toEqual(['out match 1', 'out match 2']);
    // RuboCop's helpers, and Mocha and Minitest::Mock expectations.
    expect(read('expect_offense(<<~RUBY)\n  x = 1\nRUBY\nexpect_widget(page, "w")')).toEqual(['expect_offense offense 2', 'page widget 1']);
    expect(read('User.expects(:find).with(1).returns(u)\nuser.expects(:save).never\nmock.expect(:call, 1, [2])\nUser.expects(:find)')).toEqual(['User receive 2', 'user not receive 2', 'mock receive 2', 'User receive 1']);
    // `fail "x" if cond` checks cond; `raise` inside a stub does not.
    expect(read('fail "parsed" if match')).toEqual(['match not truthy 0']);
    expect(read('allow(x).to receive(:y) do\n  raise Boom if calls == 1\nend')).toEqual([]);
    // A leading `::` is a constant, not a call on the line before.
    expect(read('assert_equal ::Foo.new(1), x')).toEqual(['x == 2']);
    expect(read('assert ! response["Last-Modified"]')).toEqual(['response["Last-Modified"] not truthy 0']);
  });

  it('reads skips, focus, pending and metadata', () => {
    const text = `describe "x" do
  xit "a" do
    expect(1).to eq(1)
  end
  fit "b" do
    expect(1).to eq(1)
  end
  it "c", :focus do
  end
  it "d", skip: "later" do
  end
  it "e", if: ENV["CI"] do
  end
  it "f" do
    pending "bug"
    expect(1).to eq(2)
  end
  it "g" do
    skip "not yet" unless ENV["X"]
  end
  it "h"
  xdescribe "inner" do
    it "i" do
    end
  end
end
`;
    const m = analyzeRubyTestFile('x_spec.rb', text);
    expect(m.tests.map((t) => [t.name, t.modifiers.join(',')])).toEqual([
      ['a', 'skip'],
      ['b', 'only'],
      ['c', 'only'],
      ['d', 'skip'],
      ['e', 'skipIf'],
      ['f', 'fails'],
      ['g', 'skipIf'],
      ['h', 'todo'],
      ['i', 'skip'],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `describe "tricky" do
  it "lexes" do
    a = %w[do end if]
    b = %r{end \\{ do}i
    c = x / 2 if x
    d = y =~ /end|do/ ? 1 : 2
    e = "#{h.map { |v| "}" }} end"
    f = ?{
    g = :"end"
    h = { if: 1, end: 2, do: 3 }
    i = <<~ONE + <<~TWO
      end
    ONE
      do
    TWO
    j = foo.end if bar
    k = [1, 2].map do |n| n * 2 end
    while k.empty? do k << 1 end
    l = begin
      1
    rescue StandardError
      2
    end
    m = case l
        when 1 then :one
        else :other
        end
    def helper = 1
    $stdout.puts "#{a.size}"
    expect(l).to eq(1)
  end
=begin
it "commented" do
=end
end
__END__
end end end
`;
    const m = analyzeRubyTestFile('x_spec.rb', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => t.name)).toEqual(['lexes']);
    expect(m.tests[0]!.assertions.map((a) => a.subject)).toEqual(['l']);
    expect(readEndSource('describe "x" do\n  it "y" do\n', 'ruby').ok).toBe(false);
    expect(readEndSource('foo(1))\n', 'ruby').ok).toBe(false);
  });

  it('maps a test file to the code it tests', () => {
    expect(rubySubjects('spec/models/user_spec.rb')).toContain('app/models/user.rb');
    expect(rubySubjects('spec/models/user_spec.rb')).toContain('lib/user.rb');
    expect(rubySubjects('test/foo/bar_test.rb')).toContain('lib/foo/bar.rb');
  });
});

describe('ruby tests: rules', () => {
  it('passes adding a test, renaming one, reformatting, adding an assertion and changing comments', async () => {
    expect(rules(await spec('  context "when parsing" do\n', '  it "subtracts" do\n    expect(calc.sub(3, 1)).to eq(2)\n  end\n\n  context "when parsing" do\n'))).toEqual([]);
    expect(rules(await spec('it "adds numbers" do', 'it "adds two numbers" do'))).toEqual([]);
    expect(rules(await spec('expect(calc.add(-1, 1)).to eq 0', 'expect(calc.add(-1, 1)).to eq(0)'))).toEqual([]);
    expect(rules(await spec('expect(calc.last).to be_nil', 'expect(calc.last).to be_nil\n      expect(calc.count).to eq(2)'))).toEqual([]);
    expect(rules(await spec('# frozen_string_literal: true', '# frozen_string_literal: true\n# Calculator specs'))).toEqual([]);
    expect(rules(await mini('def test_divides', 'def test_divides_numbers'))).toEqual([]);
    expect(rules(await mini('assert_equal 3, @calc.add(1, 2)', 'assert_equal(3, @calc.add(1, 2))'))).toEqual([]);
  });

  it('flags a removed example and a removed expectation', async () => {
    expect(rules(await spec('    it "rejects nil" do\n      expect { calc.add(nil, 1) }.to raise_error(ArgumentError, "nil given")\n    end\n', ''))).toEqual(['tests/removed-test']);
    expect(rules(await spec('      expect(calc.last).to be_nil\n', ''))).toEqual(['tests/removed-assertion']);
    expect(rules(await mini('  def test_parses\n    assert_includes @calc.parse("1 2"), 1\n    _(@calc.parse("")).must_be_empty\n  end\n', ''))).toEqual(['tests/removed-test']);
  });

  it('flags loosened matchers and changed expected values', async () => {
    const [f] = only(await spec('expect(calc.add(1, 2)).to eq(3)', 'expect(calc.add(1, 2)).to be_truthy'), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await spec('raise_error(ArgumentError, "nil given")', 'raise_error(ArgumentError)'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await spec('expect(calc.last).to be_nil', 'expect(calc.last).not_to be_nil'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await spec('.with("1 2")', '.with(anything)'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await spec('to eq(3)', 'to eq(4)'))).toEqual(['tests/changed-expectation']);
    expect(rules(await mini('assert_equal 3, @calc.add(1, 2)', 'assert @calc.add(1, 2)'))).toEqual(['tests/loosened-assertion']);
    expect(rules(await mini('assert_nil @calc.last', 'refute_nil @calc.last'))).toEqual(['tests/loosened-assertion']);
  });

  it('flags skipped and focused examples', async () => {
    expect(rules(await spec('it "adds numbers" do', 'xit "adds numbers" do'))).toEqual(['tests/skipped-test']);
    expect(rules(await spec('describe "#add" do', 'xdescribe "#add" do'))).toEqual(['tests/skipped-test']);
    expect(rules(await spec('it "adds numbers" do', 'fit "adds numbers" do'))).toEqual(['tests/focused-test']);
    expect(rules(await spec('it "adds numbers" do', 'it "adds numbers", :focus do'))).toEqual(['tests/focused-test']);
  });

  it('flags pending and conditional examples', async () => {
    const pending = await spec('      expect(calc.add(1, 2)).to eq(3)\n', '      pending "rounding bug"\n      expect(calc.add(1, 2)).to eq(3)\n');
    expect(pending.findings.map((f) => f.message)).toEqual(['Test "Calculator › #add › adds numbers" is now marked as pending.']);
    expect(rules(await spec('it "rejects nil" do', 'it "rejects nil", skip: "flaky" do'))).toEqual(['tests/skipped-test']);
    const cond = await mini('    assert_nil @calc.last\n', '    skip "needs redis" unless ENV["REDIS"]\n    assert_nil @calc.last\n');
    expect(cond.findings.map((f) => f.message)).toEqual(['Test "CalculatorTest › adds" is now made conditional (skip if/unless, or if:/unless: metadata).']);
    expect(rules(await mini('  def test_divides\n', '  def test_divides\n    skip "later"\n'))).toEqual(['tests/skipped-test']);
  });

  it('flags a swallowed failure, an always-true expectation and an early return', async () => {
    expect(rules(await mini('    assert_raises(ZeroDivisionError) { @calc.divide(1, 0) }\n', '    begin\n      @calc.divide(1, 0)\n    rescue ZeroDivisionError\n      nil\n    end\n'))).toEqual(['tests/removed-assertion', 'tests/swallowed-failure']);
    expect(rules(await spec('      calc.save(store)\n', '      calc.save(store) rescue nil\n'))).toEqual(['tests/swallowed-failure']);
    expect(rules(await spec('      expect(calc.last).to be_nil\n', '      expect(calc.last).to be_nil\n      expect(1).to eq(1)\n'))).toEqual(['tests/tautological-assertion']);
    expect(rules(await spec('      expect(calc.add(1, 2)).to eq(3)\n', '      return if ENV["CI"]\n      expect(calc.add(1, 2)).to eq(3)\n'))).toEqual(['tests/early-return']);
  });

  it('does not flag a rescue that checks the error or keeps a value', async () => {
    expect(rules(await mini('    assert_raises(ZeroDivisionError) { @calc.divide(1, 0) }\n', '    assert_raises(ZeroDivisionError) { @calc.divide(1, 0) }\n    begin\n      @calc.divide(1, 0)\n    rescue ZeroDivisionError => e\n      assert_equal "divided by 0", e.message\n    end\n'))).toEqual([]);
    expect(rules(await mini('    assert_nil @calc.last\n', '    assert_nil @calc.last\n    value = Integer("x") rescue nil\n    assert_nil value\n'))).toEqual([]);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [SPEC_FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [SPEC_FILE]: null, [SOURCE]: null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });
});

describe('ruby suppressions', () => {
  const LIB = 'lib/calc.rb';
  const CODE = '# typed: strict\nclass Calc\n  def add(a, b)\n    a + b\n  end\nend\n';
  const base = () => repo({ [LIB]: CODE });

  it('flags rubocop disables, and a disable that runs to the end of the file as an error', async () => {
    const line = await base().write({ [LIB]: CODE.replace('    a + b\n', '    a + b # rubocop:disable Style/Foo\n') }).check();
    expect(line.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/lint', 'warning']]);
    const toEnd = await base().write({ [LIB]: CODE.replace('class Calc\n', '# rubocop:disable Metrics/AbcSize\nclass Calc\n') }).check();
    expect(toEnd.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/lint', 'error']]);
    const paired = await base().write({ [LIB]: CODE.replace('  def add', '  # rubocop:disable Metrics/AbcSize\n  def add').replace('  end\nend', '  end\n  # rubocop:enable Metrics/AbcSize\nend') }).check();
    expect(paired.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/lint', 'warning']]);
    const all = await base().write({ [LIB]: CODE.replace('    a + b\n', '    a + b # rubocop:disable all\n') }).check();
    expect(all.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/lint', 'error']]);
    // A todo is named as one. Sorbet's sigil cops only read the sigil line, so its range does not matter.
    const sigilTodo = await base().write({ [LIB]: CODE.replace('# typed: strict', '# typed: strict # rubocop:todo Sorbet/StrongSigil') }).check();
    expect(sigilTodo.findings.map((f) => [f.severity, f.message])).toEqual([['warning', `Added # rubocop:todo in ${LIB}.`]]);
  });

  it('leaves the RBI files Tapioca generates alone', async () => {
    const gem = 'sorbet/rbi/gems/foo@1.0.rbi';
    expect(rules(await repo({ [gem]: '# typed: true\nclass Foo; end\n' }).write({ [gem]: '# typed: true\nclass Foo\n  def x = T.unsafe(nil)\nend\n' }).check())).toEqual([]);
  });

  it('flags a lowered Sorbet sigil, T.unsafe and :nocov:', async () => {
    const sigil = await base().write({ [LIB]: CODE.replace('# typed: strict', '# typed: false') }).check();
    expect(sigil.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/type-check', 'error']]);
    expect(rules(await base().write({ [LIB]: CODE.replace('    a + b\n', '    T.unsafe(a) + b\n') }).check())).toEqual(['suppress/type-check']);
    const nocov = await base().write({ [LIB]: CODE.replace('  def add', '  # :nocov:\n  def add').replace('  end\nend', '  end\n  # :nocov:\nend') }).check();
    expect(nocov.findings.map((f) => [f.rule, f.line])).toEqual([['suppress/coverage', 3]]);
  });

  it('does not flag a new file that starts at typed: false', async () => {
    expect(rules(await base().write({ 'lib/other.rb': '# typed: false\nclass Other\nend\n' }).check())).toEqual([]);
  });
});

describe('ruby configs', () => {
  const RUBOCOP = `require:
  - rubocop-rspec

AllCops:
  NewCops: enable
  Exclude:
    - "db/schema.rb"

Metrics/MethodLength:
  Max: 15

Style/Documentation:
  Enabled: true
`;
  const cfg = '.rubocop.yml';

  it('flags a cop turned off, a new exclusion, a raised limit, a todo file and a dropped plugin', async () => {
    const off = await repo({ [cfg]: RUBOCOP }).write({ [cfg]: RUBOCOP.replace('Enabled: true', 'Enabled: false') }).check();
    expect(off.findings.map((f) => f.message)).toEqual(['Turned off RuboCop cop Style/Documentation.']);
    const excluded = await repo({ [cfg]: RUBOCOP }).write({ [cfg]: RUBOCOP.replace('    - "db/schema.rb"\n', '    - "db/schema.rb"\n    - "app/services/**/*"\n') }).check();
    expect(excluded.findings.map((f) => [f.rule, f.severity, f.message])).toEqual([['config/lint-weakened', 'warning', 'RuboCop no longer checks "app/services/**/*".']]);
    const max = await repo({ [cfg]: RUBOCOP }).write({ [cfg]: RUBOCOP.replace('Max: 15', 'Max: 40') }).check();
    expect(max.findings.map((f) => f.message)).toEqual(["Raised the limit of RuboCop's Metrics/MethodLength from 15 to 40."]);
    const fresh = await repo({ [cfg]: RUBOCOP }).write({ [cfg]: `${RUBOCOP}\nMetrics/AbcSize:\n  Max: 30\n` }).check();
    expect(fresh.findings.map((f) => f.message)).toEqual(["Raised the limit of RuboCop's Metrics/AbcSize from 17 to 30."]);
    const todo = await repo({ [cfg]: RUBOCOP }).write({ [cfg]: `inherit_from: .rubocop_todo.yml\n\n${RUBOCOP}`, '.rubocop_todo.yml': '# Offense count: 3\nStyle/Foo:\n  Enabled: false\n' }).check();
    expect(todo.findings.map((f) => f.message)).toEqual(['RuboCop now inherits a todo file, which turns off every offense it lists.']);
    const plugin = await repo({ [cfg]: RUBOCOP }).write({ [cfg]: RUBOCOP.replace('require:\n  - rubocop-rspec\n', '') }).check();
    expect(plugin.findings.map((f) => f.message)).toEqual(['RuboCop no longer loads rubocop-rspec, so its cops are off.']);
  });

  it('passes a cop turned on, a lower limit, and calls a broken config unreadable', async () => {
    expect(rules(await repo({ [cfg]: RUBOCOP }).write({ [cfg]: `${RUBOCOP}\nStyle/FrozenStringLiteralComment:\n  Enabled: true\n` }).check())).toEqual([]);
    expect(rules(await repo({ [cfg]: RUBOCOP }).write({ [cfg]: RUBOCOP.replace('Max: 15', 'Max: 12') }).check())).toEqual([]);
    expect(rules(await repo({ [cfg]: RUBOCOP }).write({ [cfg]: 'AllCops: [\n' }).check())).toEqual(['config/unreadable']);
    // A department turned on here with generous limits was off before: a gain, not a loss.
    const turnedOn = `${RUBOCOP}\nMetrics:\n  Enabled: true\n  Exclude:\n    - "test/fixtures/**/*"\n\nMetrics/AbcSize:\n  Max: 250\n`;
    expect(rules(await repo({ [cfg]: RUBOCOP }).write({ [cfg]: turnedOn }).check())).toEqual([]);
    // A plugin moved from require: to plugins:, written as a map.
    const moved = RUBOCOP.replace('require:\n  - rubocop-rspec\n', 'plugins:\n  - rubocop-rspec:\n      plugin_class_name: RuboCop::RSpec::Plugin\n');
    expect(rules(await repo({ [cfg]: RUBOCOP }).write({ [cfg]: moved }).check())).toEqual([]);
    // A cop whose Include was dropped for an Exclude now checks more files, not fewer.
    const scoped = `${RUBOCOP}\nSorbet/StrictSigil:\n  Include:\n    - "**/*.rbi"\n`;
    expect(rules(await repo({ [cfg]: scoped }).write({ [cfg]: scoped.replace('  Include:\n    - "**/*.rbi"\n', '  Exclude:\n    - "test/**/*.rb"\n') }).check())).toEqual([]);
  });

  it('flags a grown todo file', async () => {
    const todo = '.rubocop_todo.yml';
    const before = '# Offense count: 2\nStyle/Foo:\n  Exclude:\n    - "a.rb"\n';
    const report = await repo({ [todo]: before }).write({ [todo]: '# Offense count: 5\nStyle/Foo:\n  Exclude:\n    - "a.rb"\n    - "b.rb"\n' }).check();
    expect(report.findings.map((f) => f.message)).toEqual(["RuboCop's todo file now tolerates 5 offenses, up from 2."]);
    expect(rules(await repo({ [todo]: before }).write({ [todo]: '# Offense count: 1\nStyle/Foo:\n  Exclude:\n    - "a.rb"\n' }).check())).toEqual([]);
  });

  it('flags a lowered SimpleCov threshold, a new filter and RSpec exclusions', async () => {
    const helper = 'spec/spec_helper.rb';
    const text = 'require "simplecov"\nSimpleCov.start "rails" do\n  minimum_coverage line: 95, branch: 80\n  add_filter "/spec/"\nend\n\nRSpec.configure do |config|\n  config.order = :random\nend\n';
    const lowered = await repo({ [helper]: text }).write({ [helper]: text.replace('line: 95', 'line: 70') }).check();
    expect(lowered.findings.map((f) => f.message)).toEqual([`Lowered the SimpleCov line coverage threshold in ${helper} from 95% to 70%.`]);
    const filtered = await repo({ [helper]: text }).write({ [helper]: text.replace('  add_filter "/spec/"\n', '  add_filter "/spec/"\n  add_filter "/app/services/"\n') }).check();
    expect(filtered.findings.map((f) => [f.rule, f.severity])).toEqual([['config/test-config-weakened', 'warning']]);
    const excluded = await repo({ [helper]: text }).write({ [helper]: text.replace('  config.order = :random\n', '  config.order = :random\n  config.filter_run_excluding :slow\n') }).check();
    expect(excluded.findings.map((f) => f.message)).toEqual([`RSpec now skips examples tagged :slow (filter_run_excluding in ${helper}).`]);
    // Moved to .simplecov in the same change: not lowered.
    const moved = await repo({ [helper]: text }).write({ [helper]: text.replace('  minimum_coverage line: 95, branch: 80\n', ''), '.simplecov': 'SimpleCov.minimum_coverage line: 95, branch: 80\n' }).check();
    expect(rules(moved)).toEqual([]);
    // Escaping a dot in a filter that was already there is not a new filter.
    const regex = text.replace('add_filter "/spec/"', 'add_filter %r{^/build.rb$}');
    expect(rules(await repo({ [helper]: regex }).write({ [helper]: regex.replace('build.rb', 'build\\.rb') }).check())).toEqual([]);
    // A comment is not a threshold.
    expect(rules(await repo({ [helper]: text }).write({ [helper]: text.replace('  add_filter', '  # minimum_coverage 99\n  add_filter') }).check())).toEqual([]);
  });

  it('flags .rspec options that run fewer examples', async () => {
    const report = await repo({ '.rspec': '--require spec_helper\n' }).write({ '.rspec': '--require spec_helper\n--tag ~slow\n--exclude-pattern "spec/features/**/*_spec.rb"\n' }).check();
    expect(report.findings.map((f) => f.message)).toEqual(['RSpec now skips examples tagged slow (--tag ~slow in .rspec).', 'RSpec no longer loads spec files matching spec/features/**/*_spec.rb (--exclude-pattern in .rspec).']);
    expect(rules(await repo({ '.rspec': '--require spec_helper\n' }).write({ '.rspec': '--require spec_helper\n--format documentation\n' }).check())).toEqual([]);
  });
});

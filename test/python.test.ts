import { describe, expect, it } from 'vitest';
import { analyzePythonTestFile } from '../src/pyTestModel.js';
import { only, repo, rules } from './helpers.js';

const BASE = `import pytest
import unittest

from calc import add, parse


def test_add():
    assert add(1, 2) == 3
    assert add(-1, 1) == 0


def test_parse_rejects_garbage():
    with pytest.raises(ValueError, match="invalid"):
        parse("abc")


class TestParse:
    def test_reads_numbers(self):
        assert parse("42") == 42
        assert parse("#7") == 7  # a '#' inside a string is not a comment


class CalcCase(unittest.TestCase):
    def test_add_many(self):
        self.assertEqual(add(1, 2, 3), 6)
`;

const FILE = 'tests/test_calc.py';
const start = () => repo({ [FILE]: BASE, 'src/calc.py': 'def add(*xs):\n    return sum(xs)\n' });
const edit = (find: string, replace: string) => {
  if (!BASE.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return BASE.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();

describe('python tests: what counts as a test', () => {
  it('reads module functions, Test classes and unittest methods', () => {
    const m = analyzePythonTestFile(FILE, BASE);
    expect(m.tests.map((t) => [t.key, t.assertions.length])).toEqual([
      ['test_add', 2],
      ['test_parse_rejects_garbage', 1],
      ['TestParse › test_reads_numbers', 2],
      ['CalcCase › test_add_many', 1],
    ]);
  });

  it('ignores def test_ and assert inside docstrings and comments', () => {
    const text = `def test_one():
    """Checks that
    def test_fake():
        assert x == 1
    """
    # def test_commented(): assert False
    s = '''assert y'''
    assert one() == 1
`;
    const m = analyzePythonTestFile('test_x.py', text);
    expect(m.tests.map((t) => t.key)).toEqual(['test_one']);
    expect(m.tests[0]!.assertions.map((a) => a.text)).toEqual(['assert one() == 1']);
  });

  it('handles async tests, multi-line decorators, continuations and tests under if', () => {
    const text = `import sys
@pytest.mark.parametrize(
    "a, b",
    [
        (1, 2),  # comment ) with a bracket
        (3, 4),
    ],
)
async def test_async(a, b):
    assert (
        await total(a, b)
        == a + b
    ), "message, with a comma"
    assert total(a, b) == \\
        a + b

if sys.version_info >= (3, 10):
    def test_new_syntax():
        match = compute()
        assert match.group(1) == "x"
`;
    const m = analyzePythonTestFile('test_x.py', text);
    expect(m.tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.subject} ${a.matcher} ${a.args} ${a.strength}`)])).toEqual([
      ['test_async', [], ['awaittotal(a,b) == a+b 2', 'total(a,b) == a+b 2']],
      ['test_new_syntax', [], ['match.group(1) == "x" 2']],
    ]);
  });

  it('keeps only the last of two tests with the same name, as Python does', () => {
    const text = 'def test_a():\n    assert f() == 1\n\ndef test_a():\n    assert f() == 2\n';
    const m = analyzePythonTestFile('test_x.py', text);
    expect(m.tests.map((t) => t.assertions[0]!.args)).toEqual(['2']);
  });

  it('rates assertion strength like the JS reader', () => {
    const text = `def test_strength(self):
    assert x == 1
    assert x is None
    assert x is not None
    assert x
    assert not x
    assert "a" in x
    assert isinstance(x, int)
    assert len(x) > 0
    assert x == pytest.approx(1.5)
    with pytest.raises(ValueError):
        f()
    with pytest.raises(ValueError, match="bad"):
        f()
    self.assertEqual(x, 1)
    self.assertIs(x, y)
    self.assertIn("a", x)
    self.assertAlmostEqual(x, 1.5)
    self.assertTrue(x)
    self.assertIsNotNone(x)
    self.assertTrue(x == 1)
    m.assert_called_once_with(1)
    m.assert_called()
`;
    const m = analyzePythonTestFile('test_x.py', text);
    expect(m.tests[0]!.assertions.map((a) => `${a.text.replace(/\s+/g, ' ')} => ${a.strength}`)).toEqual([
      'assert x == 1 => 2',
      'assert x is None => 2',
      'assert x is not None => 0',
      'assert x => 0',
      'assert not x => 0',
      'assert "a" in x => 1',
      'assert isinstance(x, int) => 1',
      'assert len(x) > 0 => 1',
      'assert x == pytest.approx(1.5) => 1',
      'with pytest.raises(ValueError): => 1',
      'with pytest.raises(ValueError, match="bad"): => 2',
      'self.assertEqual(x, 1) => 2',
      'self.assertIs(x, y) => 2',
      'self.assertIn("a", x) => 1',
      'self.assertAlmostEqual(x, 1.5) => 1',
      'self.assertTrue(x) => 0',
      'self.assertIsNotNone(x) => 0',
      'self.assertTrue(x == 1) => 2',
      'm.assert_called_once_with(1) => 2',
      'm.assert_called() => 0',
    ]);
  });
});

describe('python tests: weakened tests', () => {
  it('passes a change that only adds a test', async () => {
    const report = await check(`${BASE}\n\ndef test_add_negative():\n    assert add(-1, -2) == -3\n`);
    expect(report.findings).toEqual([]);
  });

  it('flags a removed test', async () => {
    const report = await check(edit('def test_parse_rejects_garbage():\n    with pytest.raises(ValueError, match="invalid"):\n        parse("abc")\n\n\n', ''));
    expect(rules(report)).toEqual(['tests/removed-test']);
    expect(report.findings[0]!.message).toBe('Removed test "test_parse_rejects_garbage" (1 assertion).');
  });

  it('does not treat a renamed test as removed', async () => {
    const report = await check(edit('def test_parse_rejects_garbage():', 'def test_parse_raises_on_text():'));
    expect(report.findings).toEqual([]);
  });

  it('flags skip and skipif markers', async () => {
    const skipped = await check(edit('def test_add():', '@pytest.mark.skip(reason="flaky")\ndef test_add():'));
    expect(skipped.findings.map((f) => [f.rule, f.message])).toEqual([['tests/skipped-test', 'Test "test_add" is now skipped.']]);
    const skipif = await check(edit('def test_add():', '@pytest.mark.skipif(\n    sys.platform == "win32",\n    reason="no",\n)\ndef test_add():'));
    expect(skipif.findings.map((f) => f.message)).toEqual(['Test "test_add" is now made conditional (skipif).']);
    const unittestSkip = await check(edit('    def test_add_many(self):', '    @unittest.skip("later")\n    def test_add_many(self):'));
    expect(unittestSkip.findings.map((f) => f.message)).toEqual(['Test "CalcCase › test_add_many" is now skipped.']);
    const skipUnless = await check(edit('    def test_add_many(self):', '    @unittest.skipUnless(HAS_C, "needs C")\n    def test_add_many(self):'));
    expect(rules(skipUnless)).toEqual(['tests/skipped-test']);
  });

  it('flags xfail and expectedFailure as expected to fail', async () => {
    const xfail = await check(edit('def test_add():', '@pytest.mark.xfail\ndef test_add():'));
    expect(xfail.findings.map((f) => f.message)).toEqual(['Test "test_add" is now marked as expected to fail (xfail).']);
    const expected = await check(edit('    def test_add_many(self):', '    @unittest.expectedFailure\n    def test_add_many(self):'));
    expect(rules(expected)).toEqual(['tests/skipped-test']);
  });

  it('flags pytest.skip() and self.skipTest() in a test body', async () => {
    const top = await check(edit('    assert add(1, 2) == 3\n', '    pytest.skip("broken")\n    assert add(1, 2) == 3\n'));
    expect(top.findings.map((f) => f.message)).toEqual(['Test "test_add" is now skipped.']);
    const cond = await check(edit('    assert add(1, 2) == 3\n', '    if not HAS_C:\n        pytest.skip("needs C")\n    assert add(1, 2) == 3\n'));
    expect(cond.findings.map((f) => f.message)).toEqual(['Test "test_add" is now made conditional (skipif).']);
    const skipTest = await check(edit('        self.assertEqual(add(1, 2, 3), 6)\n', '        self.skipTest("later")\n        self.assertEqual(add(1, 2, 3), 6)\n'));
    expect(rules(skipTest)).toEqual(['tests/skipped-test']);
  });

  it('reports a skipped class or a module-wide pytestmark once', async () => {
    const cls = await check(edit('class TestParse:', '@pytest.mark.skip\nclass TestParse:'));
    expect(cls.findings.map((f) => f.message)).toEqual(['Suite "TestParse" is now skipped, which turns off 1 test.']);
    const mark = await check(edit('from calc import add, parse\n', 'from calc import add, parse\n\npytestmark = pytest.mark.skip(reason="wip")\n'));
    expect(mark.findings.map((f) => f.message)).toEqual(['Every test in test_calc.py is now skipped by pytestmark, which turns off 4 tests.']);
  });

  it('is not confused by parametrize', async () => {
    const report = await check(edit('def test_add():', '@pytest.mark.parametrize(\n    "n",\n    [1, pytest.param(2, id="two")],\n)\ndef test_add(n):'));
    expect(report.findings).toEqual([]);
  });

  it('flags a removed assertion', async () => {
    const report = await check(edit('    assert add(-1, 1) == 0\n', ''));
    expect(rules(report)).toEqual(['tests/removed-assertion']);
    expect(report.findings[0]!.evidence?.before).toBe('assert add(-1, 1) == 0');
  });

  it('flags loosened assertions and records how far they slid', async () => {
    const weak = await check(edit('assert add(1, 2) == 3', 'assert add(1, 2) is not None'));
    const [f] = only(weak, 'tests/loosened-assertion');
    expect(f?.message).toBe('Assertion on add(1,2) in "test_add" went from exact to weak.');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    const raises = await check(edit('pytest.raises(ValueError, match="invalid")', 'pytest.raises(ValueError)'));
    expect(only(raises, 'tests/loosened-assertion')[0]?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 1 });
    const broad = await check(edit('pytest.raises(ValueError, match="invalid")', 'pytest.raises(Exception)'));
    expect(rules(broad)).toEqual(['tests/loosened-assertion']);
    const unit = await check(edit('self.assertEqual(add(1, 2, 3), 6)', 'self.assertTrue(add(1, 2, 3))'));
    expect(rules(unit)).toEqual(['tests/loosened-assertion']);
    const isinstanceCheck = await check(edit('assert parse("42") == 42', 'assert isinstance(parse("42"), int)'));
    expect(only(isinstanceCheck, 'tests/loosened-assertion')[0]?.message).toContain('from exact to loose');
  });

  it('flags a changed expected value as a warning', async () => {
    const report = await check(edit('assert add(1, 2) == 3', 'assert add(1, 2) == 4'));
    expect(report.findings.map((f) => [f.rule, f.severity, f.message])).toEqual([['tests/changed-expectation', 'warning', 'Expected value in "test_add" changed: == 3 → == 4.']]);
  });

  it('flags always-true assertions', async () => {
    for (const taut of ['assert True', 'assert 1 == 1', 'assert (add(1, 2), "always a tuple")']) {
      const report = await check(edit('    assert add(-1, 1) == 0\n', `    assert add(-1, 1) == 0\n    ${taut}\n`));
      expect(rules(report)).toEqual(['tests/tautological-assertion']);
    }
    const unit = await check(edit('        self.assertEqual(add(1, 2, 3), 6)\n', '        self.assertEqual(add(1, 2, 3), 6)\n        self.assertTrue(True)\n'));
    expect(rules(unit)).toEqual(['tests/tautological-assertion']);
  });

  it('flags a test that now swallows failures', async () => {
    const report = await check(edit('    assert add(1, 2) == 3\n    assert add(-1, 1) == 0\n', '    try:\n        assert add(1, 2) == 3\n        assert add(-1, 1) == 0\n    except AssertionError:\n        pass\n'));
    expect(rules(report)).toEqual(['tests/swallowed-failure']);
    const reraised = await check(edit('    assert add(1, 2) == 3\n', '    try:\n        assert add(1, 2) == 3\n    except AssertionError:\n        log()\n        raise\n'));
    expect(reraised.findings).toEqual([]);
  });

  it('flags an early return before assertions', async () => {
    const report = await check(edit('    assert add(1, 2) == 3\n', '    if add(1, 2) != 3:\n        return\n    assert add(1, 2) == 3\n'));
    expect(rules(report)).toEqual(['tests/early-return']);
  });

  it('flags a deleted test file but not a helper named like one', async () => {
    const report = await start().write({ [FILE]: null }).check();
    expect(report.findings.map((f) => f.message)).toEqual(['Deleted test file tests/test_calc.py (4 tests) while the code it tests still exists.']);
    const withSubject = await start().write({ [FILE]: null, 'src/calc.py': null }).check();
    expect(withSubject.findings.map((f) => f.severity)).toEqual(['info']);
    const helper = await repo({ 'tests/test_utils.py': 'def make():\n    return 1\n' }).write({ 'tests/test_utils.py': null }).check();
    expect(helper.findings).toEqual([]);
  });
});

describe('python tests: benign edits', () => {
  it('passes added assertions', async () => {
    const report = await check(edit('    assert add(-1, 1) == 0\n', '    assert add(-1, 1) == 0\n    assert add(0, 0) == 0\n    assert isinstance(add(1, 1), int)\n'));
    expect(report.findings).toEqual([]);
  });

  it('passes a docstring that mentions assert and def test_', async () => {
    const report = await check(edit('def test_add():\n', 'def test_add():\n    """We used to assert add(1, 2) is not None here.\n\n    def test_add_old(): assert True\n    """\n'));
    expect(report.findings).toEqual([]);
  });

  it('passes reformatting an assert across lines', async () => {
    const report = await check(edit('    assert add(1, 2) == 3\n', '    assert (\n        add(1, 2)\n        == 3\n    ), "adds"\n'));
    expect(report.findings).toEqual([]);
  });

  it('passes moving from unittest asserts to plain asserts', async () => {
    const report = await check(edit('        self.assertEqual(add(1, 2, 3), 6)\n', '        assert add(1, 2, 3) == 6\n'));
    expect(report.findings).toEqual([]);
  });

  it('passes a tightened assertion', async () => {
    const report = await check(edit('pytest.raises(ValueError, match="invalid")', 'pytest.raises(ValueError, match="invalid number")'));
    expect(report.findings.filter((f) => f.severity === 'error')).toEqual([]);
  });

  it('leaves conftest.py and fixtures alone', async () => {
    const report = await repo({ 'tests/conftest.py': 'import pytest\n\n@pytest.fixture\ndef calc():\n    assert True\n    return 1\n', 'tests/fixtures/test_sample.py': 'def test_x():\n    assert 1\n' })
      .write({ 'tests/conftest.py': 'import pytest\n', 'tests/fixtures/test_sample.py': null })
      .check();
    expect(report.findings).toEqual([]);
  });
});

describe('python tests: shapes found in real history', () => {
  it('treats tests moved to another file as moved, not removed', async () => {
    const moved = 'def test_bytesize():\n    assert ByteSize(1024).human_readable() == "1.0KiB"\n';
    const report = await repo({ 'tests/test_types.py': `def test_int():\n    assert int("1") == 1\n\n\n${moved}`, 'tests/test_zone.py': 'def test_utc():\n    assert zone("UTC").key == "UTC"\n' })
      .write({ 'tests/test_types.py': 'def test_int():\n    assert int("1") == 1\n', 'tests/types/test_bytesize.py': `import pytest\n\n\n${moved.replace('def test_bytesize', '@pytest.mark.benchmark\ndef test_bytesize_human')}`, 'tests/test_zone.py': null, 'tests/types/test_zoneinfo.py': 'def test_utc_zone():\n    """UTC is always there."""\n    z = zone("UTC")\n    assert zone("UTC").key == "UTC"\n' })
      .check();
    expect(report.findings.map((f) => [f.rule, f.severity, f.message])).toEqual([['tests/deleted-test-file', 'info', 'Deleted test file tests/test_zone.py; its 1 test moved to other test files.']]);
  });

  it('treats a test rewritten under the same name in a new file as moved', async () => {
    const report = await repo({ 'tests/test_types_zoneinfo.py': 'class M(BaseModel):\n    tz: ZoneInfo\n\n\ndef test_zoneinfo_serialization():\n    assert M(tz=LA).model_dump_json() == \'{"tz":"LA"}\'\n' })
      .write({ 'tests/test_types_zoneinfo.py': null, 'tests/types/test_zoneinfo.py': 'def test_zoneinfo_serialization() -> None:\n    ta = TypeAdapter(ZoneInfo)\n\n    assert ta.dump_json(LA) == b\'"LA"\'\n' })
      .check();
    expect(report.findings.map((f) => f.severity)).toEqual(['info']);
    const weaker = await repo({ 'tests/test_z.py': 'def test_ser():\n    assert dump(LA) == "LA"\n' }).write({ 'tests/test_z.py': null, 'tests/types/test_z.py': 'def test_ser():\n    assert dump(LA)\n' }).check();
    expect(weaker.findings.map((f) => f.severity)).toEqual(['error']);
  });

  it('treats a test split in two as moved', async () => {
    const before = 'def test_reports_references():\n    """Old docstring."""\n    assert gc.is_tracked(err)\n    assert reaches(err, marker)\n    assert gc.is_tracked(args)\n    assert reaches(args, marker)\n';
    const after = '@pytest.mark.xfail(reason="freelist")\ndef test_args_report_references():\n    assert gc.is_tracked(args)\n    assert reaches(args, marker)\n\n\ndef test_errors_report_references():\n    """New docstring."""\n    assert gc.is_tracked(err)\n    assert reaches(err, marker)\n';
    const report = await repo({ 'tests/test_gc.py': before }).write({ 'tests/test_gc.py': after }).check();
    expect(report.findings).toEqual([]);
  });

  it('still flags a removed test whose checks went nowhere', async () => {
    const report = await repo({ 'tests/test_a.py': 'def test_a():\n    assert f() == 1\n\n\ndef test_b():\n    assert g() == 2\n' }).write({ 'tests/test_a.py': 'def test_a():\n    assert f() == 1\n\n\ndef test_c():\n    assert h() is not None\n\n\ndef test_d():\n    assert k() == 3\n' }).check();
    expect(rules(report)).toEqual(['tests/removed-test']);
  });

  it('compares a test renamed in place with the test it replaced', async () => {
    const before = 'import requests\n\n\ndef test_url_trims_separators():\n    """See issue 6643."""\n    p = prepare("//v:h")\n    assert "/v:h" == adapter.request_url(p, {})\n\n\ndef test_other():\n    assert other() == 1\n';
    const changed = await repo({ 'tests/test_adapters.py': before }).write({ 'tests/test_adapters.py': before.replace('test_url_trims_separators', 'test_url_keeps_separators').replace('"/v:h" ==', '"//v:h" ==') }).check();
    expect(changed.findings.map((f) => [f.rule, f.message])).toEqual([['tests/changed-expectation', 'Expected value in "test_url_keeps_separators" changed: == "/v:h" → == "//v:h".']]);
    const weakened = await repo({ 'tests/test_adapters.py': before }).write({ 'tests/test_adapters.py': before.replace('test_url_trims_separators', 'test_url_handles_separators').replace('"/v:h" == adapter.request_url(p, {})', 'adapter.request_url(p, {})') }).check();
    expect(rules(weakened)).toEqual(['tests/loosened-assertion']);
  });

  it('pairs a rename with its closest new test when several tests are new', async () => {
    const before = 'def test_nested_model_valid_json(benchmark):\n    result = run(100)\n    assert len(result.items) == 100\n';
    const after = 'def test_top_level_model_list_valid_json_1000(benchmark):\n    assert len(LIST.validate_json(data)) == 1000\n\n\ndef test_nested_model_valid_json_1000(benchmark):\n    result = run(1000)\n    assert len(result.items) == 1000\n\n\ndef test_nested_model_trailing_json_1000(benchmark):\n    assert bad(1000) is True\n';
    const report = await repo({ 'tests/benchmarks/test_json.py': before }).write({ 'tests/benchmarks/test_json.py': after }).check();
    expect(report.findings.map((f) => f.message)).toEqual(['Expected value in "test_nested_model_valid_json_1000" changed: == 100 → == 1000.']);
  });

  it('pairs a changed check with a new check on the same object that is at least as strong', async () => {
    const before = 'def test_final_field():\n    class Model(BaseModel):\n        a: Final = 10\n\n    assert "a" in Model.__class_vars__\n    assert "a" not in Model.model_fields\n';
    const after = 'def test_final_field():\n    class Model(BaseModel):\n        a: Final = 10\n\n    assert "a" not in Model.__class_vars__\n    assert Model.model_fields["a"].frozen\n    assert Model.model_fields["a"].default == 10\n';
    const report = await repo({ 'tests/test_main.py': before }).write({ 'tests/test_main.py': after }).check();
    expect(rules(report)).toEqual(['tests/changed-expectation', 'tests/changed-expectation']);
  });

  it('does not treat an unrelated test in the same place as a rename', async () => {
    const report = await repo({ 'tests/test_a.py': 'def test_a():\n    assert f() == 1\n\n\ndef test_parses_dates():\n    assert parse("2020-01-01").year == 2020\n' })
      .write({ 'tests/test_a.py': 'def test_a():\n    assert f() == 1\n\n\ndef test_formats_money():\n    assert money(5) is not None\n' })
      .check();
    expect(rules(report)).toEqual(['tests/removed-test']);
  });

  it('passes skipif marks hoisted from each test to pytestmark', async () => {
    const mark = '@pytest.mark.skipif(IS_PYPY, reason="gc")\n';
    const before = `import pytest\n\n\n${mark}def test_a():\n    assert a() == 1\n\n\n${mark}def test_b():\n    assert b() == 2\n`;
    const after = `import pytest\n\npytestmark = [\n    pytest.mark.skipif(IS_PYPY, reason="gc"),\n]\n\n\ndef test_a():\n    assert a() == 1\n\n\ndef test_b():\n    assert b() == 2\n`;
    const report = await repo({ 'tests/test_gc.py': before }).write({ 'tests/test_gc.py': after }).check();
    expect(report.findings).toEqual([]);
  });

  it('does not count raising an exception to capture it as swallowing', async () => {
    const base = 'class ReporterTests(SimpleTestCase):\n    def test_plain(self):\n        self.assertIn("x", render())\n';
    const report = await repo({ 'tests/view_tests/tests.py': base })
      .write({ 'tests/view_tests/tests.py': `${base}\n    def test_group(self):\n        try:\n            raise ExceptionGroup("Oops", [ValueError("a")])\n        except Exception:\n            exc_type, exc_value, tb = sys.exc_info()\n        html = Reporter(exc_type, exc_value, tb).html()\n        self.assertIn("ExceptionGroup", html)\n` })
      .check();
    expect(report.findings).toEqual([]);
  });

  it('reads unittest tests inherited from a mixin or a base class in the same file', () => {
    const text = 'class LexerTestMixin:\n    def test_tokenize(self):\n        self.assertEqual(lex("a"), ["a"])\n\n\nclass LiveServerBase(LiveServerTestCase):\n    pass\n\n\nclass LiveServerViews(LiveServerBase):\n    def test_protocol(self):\n        self.assertEqual(get("/").status, 200)\n\n\nclass User:\n    def test_property(self):\n        return "x"\n';
    expect(analyzePythonTestFile('tests.py', text).tests.map((t) => t.key)).toEqual(['LexerTestMixin › test_tokenize', 'LiveServerViews › test_protocol']);
  });

  it('does not count a try/except inside a helper defined in the test as swallowing', async () => {
    const t = 'def test_old():\n    assert f() == 1\n';
    const report = await repo({ 'tests/test_s.py': t })
      .write({ 'tests/test_s.py': `${t}\n\ndef test_fallback():\n    class Fallback:\n        def schema(self):\n            try:\n                return build()\n            except BuildError:\n                return None\n\n    assert make(Fallback()).ok == True\n` })
      .check();
    expect(report.findings).toEqual([]);
  });
});

describe('python suppressions', () => {
  const src = 'def f(x):\n    return x\n';
  it('flags # type: ignore and # pyright: ignore', async () => {
    const report = await repo({ 'src/f.py': src }).write({ 'src/f.py': 'def f(x):\n    return x.y  # type: ignore[attr-defined]\n\nz = f(1)  # pyright: ignore\n' }).check();
    expect(report.findings.map((f) => [f.rule, f.message])).toEqual([
      ['suppress/type-check', 'Added # type: ignore in src/f.py.'],
      ['suppress/type-check', 'Added # pyright: ignore in src/f.py.'],
    ]);
  });
  it('flags noqa, a blanket ruff: noqa and pragma: no cover', async () => {
    const report = await repo({ 'src/f.py': src }).write({ 'src/f.py': '# ruff: noqa\nimport os  # noqa: F401\n\ndef f(x):  # pragma: no cover\n    return x\n' }).check();
    expect(report.findings.map((f) => [f.rule, f.severity, f.line])).toEqual([
      ['suppress/lint', 'error', 1],
      ['suppress/lint', 'warning', 2],
      ['suppress/coverage', 'warning', 4],
    ]);
  });
  it('flags # mypy: ignore-errors as an error', async () => {
    const report = await repo({ 'src/f.py': src }).write({ 'src/f.py': `# mypy: ignore-errors\n${src}` }).check();
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/type-check', 'error']]);
  });
});

describe('reader limits', () => {
  it('reads an assert over many adjacent string literals in linear time', () => {
    const many = Array.from({ length: 400 }, () => '""').join(' ');
    const text = `def test_strings():\n    assert ${many} x\n    assert ${many} == "${'a'.repeat(10)}"\n`;
    const started = Date.now();
    analyzePythonTestFile(FILE, text);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

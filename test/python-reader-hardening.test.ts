import { describe, expect, it } from 'vitest';
import { analyzePythonTestFile } from '../src/pyTestModel.js';
import { parsePython } from '../src/pySource.js';

describe('Python reader collection boundaries', () => {
  it('honors form-feed indentation and rejects unsupported coding cookies', () => {
    const text = 'def wrapper():\n\fdef test_visible():\n    assert value == 1\n';
    expect(analyzePythonTestFile('test_reader.py', text).tests.map((t) => t.key)).toEqual(['test_visible']);
    expect(parsePython('# coding: utf-7\ndef test_hidden():\n    assert True\n').ok).toBe(false);
    expect(parsePython('# coding: latin-1\ndef test_readable():\n    assert True\n').ok).toBe(true);
  });

  it('does not let a quote in an f-string format spec hide a module skip', () => {
    const text = 'value = f"{item:{width!s} \'quoted\'}"\npytest.skip("dependency unavailable")\n\ndef test_kept():\n    assert value\n';
    const model = analyzePythonTestFile('test_reader.py', text);
    expect(model.suites.find((s) => s.key === '(this file)')?.modifiers).toContain('skip');
    expect(model.tests.map((t) => t.key)).toEqual(['test_kept']);
  });

  it('handles conversion format specs and escaped braces as literal f-string text', () => {
    const text = 'value = f"{item!s:\'quoted\'}}}"\n\ndef test_kept():\n    assert value\n';
    expect(analyzePythonTestFile('test_reader.py', text).tests.map((t) => t.key)).toEqual(['test_kept']);
  });

  it('counts only reachable assertions in the test callable', () => {
    const text = `def test_reachability():
    def helper():
        assert never == 1
    if False:
        assert dead == 1
    if platform_enabled:
        assert conditional == 1
    assert live == 1
    return
    assert unreachable == 1
`;
    const test = analyzePythonTestFile('test_reader.py', text).tests[0]!;
    expect(test.assertions.map((a) => a.subject)).toEqual(['conditional', 'live']);
    expect((test.assertions[0] as typeof test.assertions[number] & { conditional?: boolean }).conditional).toBe(true);
  });

  it('matches pytest class eligibility and final bindings', () => {
    const text = `class Helper:
    def test_not_collected(self):
        assert False

class HelperTest:
    def test_also_not_collected(self):
        assert False

class TestWithInit:
    def __init__(self):
        pass
    def test_not_collected(self):
        assert False

class TestDisabled:
    __test__ = False
    def test_not_collected(self):
        assert False

def test_removed():
    assert False
test_removed = None

def test_deleted():
    assert False
del test_deleted

def test_marked_false():
    assert False
test_marked_false.__test__ = False

class TestKept:
    def test_live(self):
        assert True

class TestRebound:
    def test_removed(self):
        assert False
TestRebound = None

class TestQualified:
    def test_removed(self):
        assert False
TestQualified.test_removed = None
`;
    expect(analyzePythonTestFile('test_reader.py', text).tests.map((t) => t.key)).toEqual(['TestKept › test_live']);
  });

  it('skips constant-false module blocks and propagates setup skips', () => {
    const text = `import pytest

if False:
    def test_dead():
        assert False
for item in ():
    def test_also_dead():
        assert False

class TestSetup:
    def setUp(self):
        self.skipTest("later")
    def test_live(self):
        assert True

@pytest.fixture(autouse=True)
def stop_everything():
    optional = pytest.importorskip("optional")
`;
    const model = analyzePythonTestFile('test_reader.py', text);
    expect(model.tests.map((t) => t.key)).toEqual(['TestSetup › test_live']);
    expect(model.tests[0]!.modifiers).toContain('skip');
    expect(model.suites.find((s) => s.key === '(this file)')?.modifiers).toContain('skip');
  });

  it('marks tests under a live-but-unknown module condition as conditional', () => {
    const text = `if platform_enabled:
    def test_conditional():
        assert value
`;
    const test = analyzePythonTestFile('test_reader.py', text).tests[0]!;
    expect(test.modifiers).toContain('skipIf');
    expect((test as typeof test & { conditional?: boolean }).conditional).toBe(true);
    expect(test.assertions[0]).toMatchObject({ conditional: true });
  });
});

describe('Python reader expression cost', () => {
  it('handles deeply parenthesised conditions without rescanning each layer', () => {
    const depth = 50000;
    const text = `def test_deep():\n    assert ${'('.repeat(depth)}value${')'.repeat(depth)}\n`;
    const started = Date.now();
    const model = analyzePythonTestFile('test_reader.py', text);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(model.ok).toBe(true);
    expect(model.tests[0]?.assertions).toHaveLength(1);
  });
});

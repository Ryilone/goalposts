import { describe, expect, it } from 'vitest';
import { only, repo } from './helpers.js';

describe('conditional execution reported for the whole change', () => {
  it('warns when an assertion moves into an optional branch or loop', async () => {
    const before = 'def test_sum():\n    assert total == 5\n    assert count == 2\n';
    const after = 'def test_sum():\n    if ready:\n        assert total == 5\n    for result in results:\n        assert count == 2\n';
    const report = await repo({ 'test_sum.py': before }).write({ 'test_sum.py': after }).check();
    const changed = only(report, 'tests/loosened-assertion');
    expect(changed.map((f) => f.line)).toEqual([3, 5]);
    for (const finding of changed) expect(finding.message).toContain('conditional');
  });

  it('keeps the unconditional copy when the same assertion is also conditional', async () => {
    const before = 'def test_sum():\n    assert total == 5\n';
    const after = 'def test_sum():\n    if ready:\n        assert total == 5\n    assert total == 5\n';
    const report = await repo({ 'test_sum.py': before }).write({ 'test_sum.py': after }).check();
    expect(only(report, 'tests/loosened-assertion')).toEqual([]);
    const restored = await repo({ 'test_sum.py': 'def test_sum():\n    if ready:\n        assert total == 5\n' })
      .write({ 'test_sum.py': before }).check();
    expect(only(restored, 'tests/loosened-assertion')).toEqual([]);
  });

  it('reports a newly version-gated Python test as one conditional test', async () => {
    const before = 'def test_sum():\n    assert total == 5\n    assert count == 2\n';
    const after = 'if sys.version_info >= (3, 13):\n    def test_sum():\n        assert total == 5\n        assert count == 2\n';
    const report = await repo({ 'test_sum.py': before }).write({ 'test_sum.py': after }).check();
    expect(only(report, 'tests/skipped-test')).toHaveLength(1);
    expect(only(report, 'tests/loosened-assertion')).toEqual([]);
  });

  it('reports a new Go TestMain that prevents an unchanged sibling test from running', async () => {
    const existing = 'package sum\nfunc TestSum(t *testing.T) { if sum() != 5 { t.Fatal("sum") } }\n';
    const edit = 'package sum\n\nfunc TestMain(runner *testing.M) { os.Exit(0) }\n';
    const root = repo({ 'sum_test.go': existing }).write({ 'main_test.go': edit });
    const findings = only(await root.check(), 'tests/skipped-test');
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ file: 'main_test.go', line: 3, message: expect.stringContaining('TestMain') });
  });

  it('recognizes the actual parameter type and name of TestMain', async () => {
    const file = 'sum_test.go';
    const before = 'package sum\nfunc TestSum(t *testing.T) { t.Error("sum") }\n';
    const after = before + 'func TestMain(runner *testing.M) { os.Exit(runner.Run()) }\n';
    const report = await repo({ [file]: before }).write({ [file]: after }).check();
    expect(only(report, 'tests/skipped-test')).toEqual([]);
    const ordinary = await repo({ [file]: before }).write({ [file]: before + 'func TestMain(t *testing.T) { t.Error("main") }\n' }).check();
    expect(only(ordinary, 'tests/skipped-test')).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { analyzeGoTestFile } from '../src/lang/go.js';
import { only, repo, rules } from './helpers.js';

const BASE = `package calc

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestAdd(t *testing.T) {
	got := Add(1, 2)
	if got != 3 {
		t.Errorf("Add(1, 2) = %d, want 3", got) // a brace in a comment: {
	}
}

func TestParse(t *testing.T) {
	v, err := Parse("42")
	if err != nil {
		t.Fatal(err)
	}
	assert.Equal(t, 42, v)
	r := '{'
	_ = r
	_ = \`raw } string\`
}

func TestDivide(t *testing.T) {
	tests := []struct {
		name string
		a, b int
		want int
	}{
		{"whole", 6, 3, 2},
		{"rounds down", 7, 2, 3},
		{"negative", -6, 3, -2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			require.Equal(t, tt.want, Divide(tt.a, tt.b))
		})
	}
}

func TestErrors(t *testing.T) {
	t.Run("zero", func(t *testing.T) {
		_, err := SafeDivide(1, 0)
		require.ErrorIs(t, err, ErrZero)
	})
	t.Run("wrapped", func(t *testing.T) {
		if !errors.Is(Wrap(ErrZero), ErrZero) {
			t.Fatal("not wrapped")
		}
	})
}

func ExampleAdd() {
	fmt.Println(Add(2, 2))
	// Output: 4
}
`;

const FILE = 'calc/calc_test.go';
const start = () => repo({ [FILE]: BASE, 'calc/calc.go': 'package calc\n\nfunc Add(a, b int) int { return a + b }\n' });
const edit = (find: string, replace: string) => {
  if (!BASE.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return BASE.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();

describe('go tests: reading', () => {
  it('finds test functions, literal-named subtests and examples', () => {
    const m = analyzeGoTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => t.key)).toEqual(['TestAdd', 'TestParse', 'TestDivide', 'TestErrors › zero', 'TestErrors › wrapped', 'TestErrors', 'ExampleAdd']);
    const byKey = new Map(m.tests.map((t) => [t.key, t]));
    expect(byKey.get('TestAdd')!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['got', '==', '3', 2]]);
    expect(byKey.get('TestParse')!.assertions.map((a) => [a.subject, a.matcher, a.strength])).toEqual([['err', '==', 2], ['v', 'Equal', 2]]);
    // Each row of the table is a check; the dynamic-name subtest's assertion stays with its test.
    expect(byKey.get('TestDivide')!.assertions.map((a) => a.matcher)).toEqual(['case', 'case', 'case', 'Equal']);
    expect(byKey.get('TestErrors › wrapped')!.assertions.map((a) => [a.matcher, a.strength])).toEqual([['equal', 2]]);
    expect(byKey.get('ExampleAdd')!.assertions.map((a) => [a.matcher, a.args])).toEqual([['Output', '4']]);
  });

  it('reads testify suites, gomega and ginkgo', () => {
    const text = `package x_test

import (
	. "github.com/onsi/ginkgo/v2"
	. "github.com/onsi/gomega"
)

func (s *StoreSuite) TestGet() {
	s.Require().NoError(s.store.Put("a", 1))
	s.Equal(1, s.store.Get("a"))
}

var _ = Describe("Store", func() {
	It("gets", func() {
		Expect(store.Get("a")).To(Equal(1))
		Expect(err).NotTo(HaveOccurred())
	})
	PIt("is pending", func() {})
})
`;
    const m = analyzeGoTestFile('x_test.go', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.matcher}:${a.strength}`)])).toEqual([
      ['StoreSuite.TestGet', [], ['NoError:2', 'Equal:2']],
      ['Store › gets', [], ['Equal:2', 'HaveOccurred:2']],
      ['Store › is pending', ['skip'], []],
    ]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = 'package x\n\nfunc TestX(t *testing.T) {\n\ts := "}" + `{` + string(\'}\')\n\t/* { */\n\tif s == "" { t.Fatal() }\n}\n';
    expect(analyzeGoTestFile('x_test.go', text).ok).toBe(true);
    expect(analyzeGoTestFile('x_test.go', 'package x\n\nfunc TestX(t *testing.T) {\n').ok).toBe(false);
  });
});

describe('go tests: rules', () => {
  it('passes a change that only adds a test', async () => {
    const report = await check(`${BASE}\nfunc TestSub(t *testing.T) {\n\tassert.Equal(t, 1, Sub(3, 2))\n}\n`);
    expect(report.findings).toEqual([]);
  });

  it('flags a removed test and a removed check', async () => {
    expect(rules(await check(edit('func TestAdd(t *testing.T) {\n\tgot := Add(1, 2)\n\tif got != 3 {\n\t\tt.Errorf("Add(1, 2) = %d, want 3", got) // a brace in a comment: {\n\t}\n}\n', '')))).toEqual(['tests/removed-test']);
    const report = await check(edit('\tif err != nil {\n\t\tt.Fatal(err)\n\t}\n', ''));
    expect(rules(report)).toEqual(['tests/removed-assertion']);
    // A failure turned into a log line is a check removed too.
    expect(rules(await check(edit('t.Fatal(err)', 't.Log(err)')))).toEqual(['tests/removed-assertion']);
  });

  it('flags a dropped table case and a changed one', async () => {
    expect(rules(await check(edit('\t\t{"negative", -6, 3, -2},\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit('{"rounds down", 7, 2, 3}', '{"rounds down", 7, 2, 4}')))).toEqual(['tests/changed-expectation']);
  });

  it('flags skips, conditional skips and build constraints', async () => {
    expect(rules(await check(edit('\tgot := Add(1, 2)\n', '\tt.Skip("flaky")\n\tgot := Add(1, 2)\n')))).toEqual(['tests/skipped-test']);
    const cond = await check(edit('\tgot := Add(1, 2)\n', '\tif testing.Short() {\n\t\tt.Skip()\n\t}\n\tgot := Add(1, 2)\n'));
    expect(cond.findings.map((f) => f.message)).toEqual(['Test "TestAdd" is now made conditional.']);
    const tagged = await check(`//go:build integration\n\n${BASE}`);
    expect(tagged.findings.map((f) => f.message)).toEqual(['Every test in calc_test.go is now made conditional by a build constraint (//go:build), which turns off 7 tests.']);
  });

  it('flags a loosened testify assertion and a changed expected value', async () => {
    const [f] = only(await check(edit('assert.Equal(t, 42, v)', 'assert.NotNil(t, v)')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit('assert.Equal(t, 42, v)', 'assert.Equal(t, 41, v)')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('require.ErrorIs(t, err, ErrZero)', 'require.Error(t, err)')))).toEqual(['tests/loosened-assertion']);
  });

  it('flags an always-true assertion, a swallowed panic and a removed example output', async () => {
    expect(rules(await check(edit('assert.Equal(t, 42, v)', 'assert.Equal(t, 42, v)\n\tassert.Equal(t, v, v)')))).toEqual(['tests/tautological-assertion']);
    const swallowed = await check(edit('\tgot := Add(1, 2)\n', '\tdefer func() { recover() }()\n\tgot := Add(1, 2)\n'));
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
    // Without its output comment an example no longer runs as a test.
    expect(rules(await check(edit('\t// Output: 4\n', '')))).toEqual(['tests/removed-test']);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [FILE]: null, 'calc/calc.go': null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });

  it('flags new nolint and lint:ignore comments', async () => {
    const r = repo({ 'calc/calc.go': 'package calc\n\nfunc Add(a, b int) int { return a + b }\n' });
    const report = await r.write({ 'calc/calc.go': 'package calc\n\nfunc Add(a, b int) int { return a + b } //nolint:errcheck\n\n//lint:file-ignore U1000 unused\n' }).check();
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([
      ['suppress/lint', 'error'],
      ['suppress/lint', 'warning'],
    ]);
  });

  it('does not flag a renamed test or reformatting', async () => {
    expect(rules(await check(edit('func TestAdd(', 'func TestAddSmallNumbers(')))).toEqual([]);
    expect(rules(await check(edit('\tif got != 3 {', '\tif got != 3 { // checked')))).toEqual([]);
  });
});

describe('golangci-lint config', () => {
  const V1 = `linters:
  enable:
    - errcheck
    - govet
    - staticcheck
issues:
  exclude-rules:
    - path: _test\\.go
      linters: [errcheck]
`;
  const V2 = `version: "2"
linters:
  default: standard
  enable: [gosec]
`;
  const cfg = '.golangci.yml';

  it('flags a linter turned off, a new exclusion and test files no longer linted', async () => {
    const off = await repo({ [cfg]: V1 }).write({ [cfg]: V1.replace('    - staticcheck\n', '') }).check();
    expect(off.findings.map((f) => f.message)).toEqual(['Turned off golangci-lint linter staticcheck.']);
    const excluded = await repo({ [cfg]: V1 }).write({ [cfg]: `${V1}    - path: internal/\n      linters: [govet]\n` }).check();
    expect(rules(excluded)).toEqual(['config/lint-weakened']);
    const tests = await repo({ [cfg]: V1 }).write({ [cfg]: `run:\n  tests: false\n${V1}` }).check();
    expect(tests.findings.map((f) => f.message)).toEqual(['golangci-lint no longer lints test files (run.tests: false).']);
  });

  it('flags a lower default set in v2 and a disable-all in v1', async () => {
    expect(rules(await repo({ [cfg]: V2 }).write({ [cfg]: V2.replace('default: standard', 'default: none') }).check())).toEqual(['config/lint-weakened']);
    // disable-all drops the default linters the list doesn't name (gosimple, ineffassign, unused).
    expect(rules(await repo({ [cfg]: V1 }).write({ [cfg]: V1.replace('linters:\n', 'linters:\n  disable-all: true\n') }).check())).toEqual(['config/lint-weakened']);
    expect(rules(await repo({ [cfg]: 'linters:\n  enable-all: true\n' }).write({ [cfg]: 'linters:\n  disable-all: true\n  enable: [govet]\n' }).check())).toEqual(['config/lint-weakened']);
  });

  it('passes a linter added, and calls a broken config unreadable', async () => {
    expect(rules(await repo({ [cfg]: V1 }).write({ [cfg]: V1.replace('    - govet\n', '    - govet\n    - revive\n') }).check())).toEqual([]);
    expect(rules(await repo({ [cfg]: V1 }).write({ [cfg]: 'linters: [\n' }).check())).toEqual(['config/unreadable']);
  });
});

describe('CI runs in other ecosystems', () => {
  const wf = '.github/workflows/ci.yml';
  const flow = (run: string) => `on: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - name: Test\n        run: ${run}\n`;
  it('flags skipped and filtered tests', async () => {
    for (const [before, after] of [
      ['mvn -B verify', 'mvn -B verify -DskipTests'],
      ['./gradlew build', './gradlew build -x test'],
      ['go test ./...', 'go test ./... -skip TestSlow'],
      ['cargo test', 'cargo test -- --skip slow'],
      ['dotnet test', 'dotnet test --filter Category!=Slow'],
      ['xcodebuild test -scheme App', 'xcodebuild test -scheme App -skip-testing:AppTests/SlowTests'],
      ['swift test', 'swift test --skip SlowTests'],
      ['mix test', 'mix test --exclude slow'],
      ['flutter test', 'flutter test --exclude-tags golden'],
    ]) {
      const report = await repo({ [wf]: flow(before!) }).write({ [wf]: flow(after!) }).check();
      expect([after, rules(report)]).toEqual([after, ['config/ci-weakened']]);
    }
  });
});

describe('golangci-lint v2 migration', () => {
  it('does not call moved formatters, merged linters or renames turned off', async () => {
    const v1 = 'linters:\n  disable-all: true\n  enable:\n    - gofmt\n    - goimports\n    - gosimple\n    - stylecheck\n    - staticcheck\n    - gomnd\n    - deadcode\n';
    const v2 = 'version: "2"\nformatters:\n  enable:\n    - gofmt\n    - goimports\nlinters:\n  default: none\n  enable:\n    - staticcheck\n    - mnd\n';
    expect(rules(await repo({ '.golangci.yml': v1 }).write({ '.golangci.yml': v2 }).check())).toEqual([]);
    expect(rules(await repo({ '.golangci.yml': v1 }).write({ '.golangci.yml': v2.replace('    - staticcheck\n', '') }).check())).toEqual(['config/lint-weakened']);
  });
});

describe('go tests: equality sides', () => {
  it('does not flag swapped sides of an equality', async () => {
    expect(rules(await check(edit('assert.Equal(t, 42, v)', 'assert.Equal(t, v, 42)')))).toEqual([]);
    expect(rules(await check(edit('\tif got != 3 {', '\tif 3 != got {')))).toEqual([]);
  });
});

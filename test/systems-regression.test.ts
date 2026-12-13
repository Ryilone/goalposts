import { describe, expect, it, vi } from 'vitest';
import { analyzeGoTestFile } from '../src/lang/go.js';
import { analyzeRustTestFile } from '../src/lang/rust.js';
import * as sourceSyntax from '../src/lang/source.js';
import { repo, rules } from './helpers.js';

describe('Go reader safeguards', () => {
  it('reads build constraints from indented and BOM-prefixed header lines', () => {
    const ignored = analyzeGoTestFile('x_test.go', '\uFEFF  //go:build ignore\n  package x\n\nfunc TestX(t *testing.T) { t.Error("x") }\n');
    expect(ignored.suites.find((s) => s.key === '(this file)')?.modifiers).toContain('skip');
    const conditional = analyzeGoTestFile('x_test.go', '  // +build integration\npackage x\n\nfunc TestX(t *testing.T) { t.Error("x") }\n');
    expect(conditional.suites.find((s) => s.key === '(this file)')?.modifiers).toContain('skipIf');
  });

  it('finds a build constraint after comment text that resembles a package clause', () => {
    const text = '/*\npackage fake\n*/\n//go:build ignore\n\npackage x\n\nfunc TestX(t *testing.T) {}\n';
    expect(analyzeGoTestFile('x_test.go', text).suites.find((s) => s.key === '(this file)')?.modifiers).toContain('skip');
  });

  it('models implicit filename and directory constraints', () => {
    for (const file of ['x_plan9_test.go', 'testdata/x_test.go', '_generated/x_test.go', '.hidden/x_test.go']) {
      const model = analyzeGoTestFile(file, 'package x\n\nfunc TestX(t *testing.T) { t.Error("x") }\n');
      expect(model.suites.find((s) => s.key === '(this file)')?.modifiers, file).toContain('skipIf');
    }
  });

  it('marks a TestMain that exits before m.Run as file-wide skipped', () => {
    const bad = analyzeGoTestFile('x_test.go', 'package x\n\nfunc TestMain(m *testing.M) { os.Exit(0) }\nfunc TestX(t *testing.T) { t.Error("x") }\n');
    const good = analyzeGoTestFile('x_test.go', 'package x\n\nfunc TestMain(m *testing.M) { os.Exit(m.Run()) }\nfunc TestX(t *testing.T) { t.Error("x") }\n');
    expect(bad.suites.find((s) => s.key === '(this file)')?.modifiers).toContain('skip');
    expect(good.suites.find((s) => s.key === '(this file)')?.modifiers).not.toContain('skip');
  });

  it('recognises qualified Ginkgo decorators and nested Gomega Not wrappers', () => {
    const text = `package x
var _ = Describe("suite", func() {
  It("pending", ginkgo.Pending, func() { Expect(x).To(Equal(1)) })
  It("not", func() { Expect(x).To(Not(Not(Equal(1)))) })
})
`;
    const model = analyzeGoTestFile('x_test.go', text);
    expect(model.tests.find((t) => t.key === 'suite › pending')?.modifiers).toContain('skip');
    const check = model.tests.find((t) => t.key === 'suite › not')?.assertions[0];
    expect([check?.matcher, check?.negated]).toEqual(['Equal', false]);
  });

  it('keeps nested matcher work bounded while preserving the innermost matcher', () => {
    const layers = 80;
    const wrapped = `${'Not('.repeat(layers)}Equal(1)${')'.repeat(layers)}`;
    const model = analyzeGoTestFile('x_test.go', `package x\nvar _ = Describe("suite", func() { It("nested", func() { Expect(x).To(${wrapped}) }) })\n`);
    expect(model.tests.find((t) => t.key === 'suite › nested')?.assertions[0]?.matcher).toBe('Equal');
  });

  it('handles a hostile table type head without rescanning the whole prefix', () => {
    const head = 'map['.repeat(1800);
    let largestTableInput = 0;
    const originalTest = RegExp.prototype.test;
    const spy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, value: string) {
      if (this.source.includes('map\\[')) largestTableInput = Math.max(largestTableInput, value.length);
      return originalTest.call(this, value);
    });
    let model;
    try {
      model = analyzeGoTestFile('x_test.go', `package x\nfunc TestX(t *testing.T) { var _ = ${head}x{} }\n`);
    } finally {
      spy.mockRestore();
    }
    expect(model.tests).toBeDefined();
    expect(largestTableInput).toBeLessThanOrEqual(512);
  });

  it('does not mistake a non-function call ending in func(...) for a callback', () => {
    const model = analyzeGoTestFile('x_test.go', 'package x\nvar _ = Describe("suite", somefunc(x) {})\n');
    expect(model.tests).toHaveLength(0);
    expect(model.suites.find((suite) => suite.key === 'suite')).toBeUndefined();
  });

  it('handles many nested Gomega negations in one bounded pass', () => {
    const layers = 700;
    const wrapped = `${'Not('.repeat(layers)}Equal(1)${')'.repeat(layers)}`;
    let nestedChainCalls = 0;
    const originalChain = sourceSyntax.chain;
    const spy = vi.spyOn(sourceSyntax, 'chain').mockImplementation((value) => {
      if (value.mask.trimStart().startsWith('Not(')) nestedChainCalls++;
      return originalChain(value);
    });
    let model;
    try {
      model = analyzeGoTestFile('x_test.go', `package x\nvar _ = Describe("suite", func() { It("nested", func() { Expect(x).To(${wrapped}) }) })\n`);
    } finally {
      spy.mockRestore();
    }
    expect(model.tests.find((t) => t.key === 'suite › nested')?.assertions[0]?.matcher).toBe('Equal');
    expect(nestedChainCalls).toBe(0);
  });
});

describe('Rust reader safeguards', () => {
  it('reads inner test attributes and recursively applied cfg_attr', () => {
    const text = `#[test]
fn inner_ignore() { #![ignore] assert!(true); }
#[test]
fn inner_cfg() { #![cfg(any())] assert!(true); }
#[test]
#[cfg_attr(test, cfg_attr(all(), cfg(any())))]
fn nested() { assert!(true); }
`;
    const model = analyzeRustTestFile('tests/x.rs', text);
    expect(model.tests.find((t) => t.key === 'inner_ignore')?.modifiers).toContain('skip');
    expect(model.tests.find((t) => t.key === 'inner_cfg')?.modifiers).toContain('skipIf');
    expect(model.tests.find((t) => t.key === 'nested')?.modifiers).toContain('skipIf');
  });

  it('treats a newly expected panic as a failing test and an empty expectation as loose', async () => {
    const file = 'tests/x.rs';
    const base = '#[test]\nfn x() { assert_eq!(value(), 1); }\n';
    const added = await repo({ [file]: base }).write({ [file]: '#[test]\n#[should_panic]\nfn x() { assert_eq!(value(), 1); }\n' }).check();
    expect(rules(added)).toContain('tests/skipped-test');
    const expected = '#[test]\n#[should_panic(expected = "message")]\nfn x() { panic!("message"); }\n';
    const empty = await repo({ [file]: expected }).write({ [file]: expected.replace('expected = "message"', 'expected = ""') }).check();
    expect(rules(empty)).toContain('tests/loosened-assertion');
  });

  it('handles a long sequence of turbofish expressions in one bounded pass', () => {
    const calls = Array.from({ length: 900 }, (_, i) => `value::<T${i}>() == value::<T${i}>()`).join(' && ');
    let turbofishScans = 0;
    const originalIndexOf = String.prototype.indexOf;
    const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, search: string, position?: number) {
      if (search === '::<') turbofishScans++;
      return originalIndexOf.call(this, search, position);
    });
    let model;
    try {
      model = analyzeRustTestFile('tests/x.rs', `#[test]\nfn nested() { assert!(${calls}); }\n`);
    } finally {
      spy.mockRestore();
    }
    expect(model.tests[0]?.assertions.length).toBeGreaterThan(0);
    expect(turbofishScans).toBe(0);
  });
});

describe('Go configuration safeguards', () => {
  it('uses defaults for added configs and accepts scalar, case-insensitive settings', async () => {
    const added = await repo({ 'README.md': 'x\n' }).write({ '.golangci.yml': 'linters:\n  disable: errcheck\n' }).check();
    expect(rules(added)).toContain('config/lint-weakened');
    const scalar = await repo({ '.golangci.yml': 'linters:\n  enable: [errcheck]\n' }).write({ '.golangci.yml': 'RUN:\n  TESTS: "false"\nlinters:\n  enable: errcheck\n' }).check();
    expect(rules(scalar)).toContain('config/lint-weakened');
    const issues = await repo({ '.golangci.yml': 'run:\n  issues-exit-code: 1\n' }).write({ '.golangci.yml': 'run:\n  issues-exit-code: "0"\n  tests: 0\nissues:\n  new: 1\n' }).check();
    expect(rules(issues)).toContain('config/lint-weakened');
  });

  it('rejects colliding keys and reads settings exclusions', async () => {
    const collision = await repo({ '.golangci.yml': 'run:\n  tests: true\n' }).write({ '.golangci.yml': 'run:\n  tests: true\nRUN:\n  tests: false\n' }).check();
    expect(rules(collision)).toContain('config/unreadable');
    const settings = await repo({ '.golangci.yml': 'linters-settings:\n  gocritic:\n    disabled-checks: []\n' }).write({ '.golangci.yml': 'linters-settings:\n  gocritic:\n    disabled-checks: [ifElseChain]\n' }).check();
    expect(rules(settings)).toContain('config/lint-weakened');
  });

  it('models v1 linter presets when deciding whether a linter was on', async () => {
    const before = 'linters:\n  disable-all: true\n  presets: [bugs]\n';
    const after = 'linters:\n  disable-all: true\n  presets: [bugs]\n  disable: errcheck\n';
    expect(rules(await repo({ '.golangci.yml': before }).write({ '.golangci.yml': after }).check())).toContain('config/lint-weakened');
  });

  it('resolves YAML merge keys before comparing defaults', async () => {
    const before = 'base: &base\n  linters:\n    enable: [errcheck]\nlinters:\n  enable: [errcheck]\n';
    const after = 'base: &base\n  linters:\n    enable: [errcheck]\n<<: *base\nlinters:\n  disable: errcheck\n';
    expect(rules(await repo({ '.golangci.yml': before }).write({ '.golangci.yml': after }).check())).toContain('config/lint-weakened');
  });
});

describe('Cargo configuration safeguards', () => {
  it('checks added Cargo configs', async () => {
    const added = await repo({ 'README.md': 'x\n' }).write({ '.cargo/config.toml': '[build]\nrustflags = ["-A", "warnings", "--cap-lints=warn"]\n' }).check();
    expect(rules(added)).toContain('config/lint-weakened');
  });

  it('reports every weakened Cargo test-target field', async () => {
    const cargo = '[package]\nname = "x"\nversion = "0.1.0"\n\n[[test]]\nname = "integration"\npath = "tests/a.rs"\n';
    const changed = await repo({ 'Cargo.toml': cargo }).write({ 'Cargo.toml': cargo.replace('path = "tests/a.rs"', 'path = "tests/b.rs"\nrequired-features = ["slow"]\nharness = false') }).check();
    const targetFindings = changed.findings.filter((f) => f.rule === 'config/test-config-weakened');
    expect(targetFindings).toHaveLength(3);
    expect(targetFindings.map((f) => f.message).join('\n')).toEqual(expect.stringContaining('path'));
    expect(targetFindings.map((f) => f.message).join('\n')).toEqual(expect.stringContaining('required-features'));
    expect(targetFindings.map((f) => f.message).join('\n')).toEqual(expect.stringContaining('harness'));
  });

  it('reports cargo-deny graph exclusions', async () => {
    const deny = await repo({ 'deny.toml': '[advisories]\n' }).write({ 'deny.toml': '[advisories]\n[graph]\nexclude = ["unsafe-crate"]\n' }).check();
    expect(deny.findings.find((f) => f.rule === 'config/lint-weakened')?.message).toContain('excludes');
  });

  it('honours target rustflags precedence and ordered warning downgrades', async () => {
    const file = '.cargo/config.toml';
    const before = '[build]\nrustflags = ["-D", "warnings"]\n';
    const after = '[build]\nrustflags = ["-D", "warnings"]\n[target.x86_64-unknown-linux-gnu]\nrustflags = ["-Dwarnings", "-W", "warnings"]\n';
    expect(rules(await repo({ [file]: before }).write({ [file]: after }).check())).toContain('config/lint-weakened');
  });

  it('does not treat an unrelated crate lint as a workspace replacement', async () => {
    const one = '[package]\nname = "one"\nversion = "0.1.0"\n\n[lints.rust]\nunsafe_code = "warn"\n';
    const two = '[package]\nname = "two"\nversion = "0.1.0"\n\n[lints.rust]\nunsafe_code = "deny"\n';
    const report = await repo({ 'one/Cargo.toml': one, 'two/Cargo.toml': two }).write({ 'one/Cargo.toml': one.replace('unsafe_code = "warn"\n', '') }).check();
    expect(rules(report)).toContain('config/lint-weakened');
  });

  it('splits a moved Cargo config and reports a config that shadows config.toml', async () => {
    const flags = '[build]\nrustflags = ["-D", "warnings"]\n';
    const moved = await repo({ '.cargo/config.toml': flags }).write({ '.cargo/config.toml': null, 'sub/.cargo/config.toml': flags.replace('-D', '-A') }).check();
    expect(rules(moved)).toContain('config/lint-weakened');
    const unchangedMove = await repo({ '.cargo/config.toml': flags }).write({ '.cargo/config.toml': null, 'sub/.cargo/config.toml': flags }).check();
    expect(unchangedMove.findings.find((f) => f.rule === 'config/lint-weakened')?.message).toContain('Deleted .cargo/config.toml');
    const shadow = await repo({ '.cargo/config.toml': flags }).write({ '.cargo/config': '[build]\nrustflags = ["-A", "warnings"]\n' }).check();
    expect(rules(shadow)).toContain('config/lint-weakened');
  });

  it('caps per-lint drafts while still reporting the weakened Cargo file', async () => {
    const many = Array.from({ length: 400 }, (_, i) => `lint_${i} = "allow"`).join('\n');
    const report = await repo({ 'Cargo.toml': '[package]\nname = "x"\nversion = "0.1.0"\n' }).write({ 'Cargo.toml': `[package]\nname = "x"\nversion = "0.1.0"\n\n[lints.rust]\n${many}\n` }).check();
    expect(report.findings.filter((f) => f.rule === 'config/lint-weakened').length).toBeLessThanOrEqual(256);
    expect(report.findings.some((f) => f.rule === 'config/lint-weakened')).toBe(true);
  });

  it('reports a standalone TestMain file even when it has no test functions', async () => {
    const good = 'package x\n\nfunc TestMain(m *testing.M) { os.Exit(m.Run()) }\n';
    const report = await repo({ 'x_test.go': good }).write({ 'x_test.go': 'package x\n\nfunc TestMain(m *testing.M) { os.Exit(0) }\n' }).check();
    expect(report.findings.some((f) => f.rule === 'tests/skipped-test')).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { analyzeRustTestFile, evalCfg } from '../src/lang/rust.js';
import { only, repo, rules } from './helpers.js';

const BASE = `use calc::{add, divide, parse, Error};
use rstest::rstest;

#[test]
fn adds() {
    assert_eq!(add(1, 2), 3);
    assert!(add(2, 2) == 4, "two and two");
}

#[test]
fn parses() {
    let v = parse("42").unwrap();
    assert_eq!(v, 42);
    assert!(matches!(parse("x"), Err(Error::Invalid)));
}

#[test]
#[should_panic(expected = "divide by zero")]
fn divide_by_zero_panics() {
    divide(1, 0);
}

#[rstest]
#[case(6, 3, 2)]
#[case(7, 2, 3)]
#[case(-6, 3, -2)]
fn divides(#[case] a: i32, #[case] b: i32, #[case] want: i32) {
    assert_eq!(divide(a, b), want);
}

mod errors {
    use super::*;

    #[test]
    fn rejects_empty() {
        let err = parse("").unwrap_err();
        if err != Error::Empty {
            panic!("unexpected error: {err:?}");
        }
    }
}
`;

const LIB = `pub fn add(a: i32, b: i32) -> i32 {
    a + b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_small_numbers() {
        assert_eq!(add(1, 2), 3);
        assert_ne!(add(1, 1), 3);
    }
}
`;

const FILE = 'tests/calc.rs';
const start = () => repo({ [FILE]: BASE, 'src/lib.rs': LIB, 'Cargo.toml': '[package]\nname = "calc"\nversion = "0.1.0"\nedition = "2021"\n' });
const edit = (find: string, replace: string, text = BASE) => {
  if (!text.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return text.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const assertions = (file: string, text: string, key: string) => analyzeRustTestFile(file, text).tests.find((t) => t.key === key)!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength]);

describe('rust tests: reading', () => {
  it('finds test functions, modules and their checks', () => {
    const m = analyzeRustTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => t.key)).toEqual(['adds', 'parses', 'divide_by_zero_panics', 'divides', 'errors › rejects_empty']);
    expect(m.suites.map((s) => s.key)).toEqual(['(this file)', 'errors']);
    expect(assertions(FILE, BASE, 'adds')).toEqual([['add(1,2)', '==', '3', 2], ['add(2,2)', '==', '4', 2]]);
    expect(assertions(FILE, BASE, 'parses')).toEqual([['v', '==', '42', 2], ['parse("x")', 'matches', 'Err(Error::Invalid)', 2]]);
    expect(assertions(FILE, BASE, 'divide_by_zero_panics')).toEqual([['panic', 'should_panic', '"dividebyzero"', 2]]);
    // Each #[case] row is a check of its own.
    expect(assertions(FILE, BASE, 'divides').map((a) => a[1])).toEqual(['case', 'case', 'case', '==']);
    // if cond { panic!() } asserts the opposite of cond.
    const reject = analyzeRustTestFile(FILE, BASE).tests.find((t) => t.key === 'errors › rejects_empty')!.assertions;
    expect(reject.map((a) => [a.subject, a.matcher, a.args, a.strength])).toEqual([['Error::Empty', '==', 'err', 2]]);
  });

  it('reads modifiers from attributes', () => {
    const text = `#[test]
#[ignore = "slow"]
fn slow() { assert!(run()); }

#[test]
#[cfg_attr(not(feature = "net"), ignore)]
fn needs_network() { assert!(fetch().is_ok()); }

#[test]
#[cfg_attr(miri, ignore)]
fn not_under_miri() { assert_eq!(sum(), 6); }

#[test]
#[cfg(unix)]
fn unix_only() { assert!(path().is_absolute()); }

#[cfg(test)]
#[test]
fn plain() { assert!(ok()); }

#[tokio::test(flavor = "multi_thread")]
async fn async_test() { assert!(serve().await.is_ok()); }
`;
    const m = analyzeRustTestFile('tests/mods.rs', text);
    expect(m.tests.map((t) => [t.key, t.modifiers])).toEqual([
      ['slow', ['skip']],
      ['needs_network', ['skipIf']],
      ['not_under_miri', []],
      ['unix_only', ['skipIf']],
      ['plain', []],
      ['async_test', []],
    ]);
    expect(analyzeRustTestFile('tests/x.rs', `#![cfg(feature = "slow")]\n${text}`).suites[0]!.modifiers).toEqual(['skipIf']);
    expect(analyzeRustTestFile('tests/x.rs', `#![cfg(test)]\n${text}`).suites[0]!.modifiers).toEqual([]);
  });

  it('reads cfg predicates as true, false or depends', () => {
    expect([evalCfg('test'), evalCfg('all(test, not(miri))'), evalCfg('feature = "x"'), evalCfg('any(test, feature = "x")'), evalCfg('miri')]).toEqual([true, true, null, true, false]);
  });

  it('reads the assertion macros of std and common crates', () => {
    const text = `#[test]
fn all() {
    assert_ne!(x, 0);
    debug_assert!(y.is_empty());
    assert!(opt.is_some());
    assert!(r.is_none());
    assert!(s.contains("a") && s.starts_with("b"));
    assert!(a == 1 || b == 2);
    assert_matches!(r, Err(_));
    assert_matches!(r, Err(Error::NotFound));
    assert!(matches!(v, Some(x) if x > 1));
    pretty_assertions::assert_eq!(left, right);
    assert_eq!(n, 3u8);
    assert_eq!("x".to_string(), name);
    assert_relative_eq!(f, 0.5);
    assert!(v.parse::<i32>().unwrap() == 5);
    xs.iter().for_each(|x| assert!(*x > 0));
    let Some(z) = find() else { panic!("missing") };
    opt.unwrap();
    res.expect("works");
}
`;
    expect(assertions('tests/a.rs', text, 'all')).toEqual([
      ['x', '!=', '0', 1],
      ['y', 'is_empty', '', 2],
      ['opt', 'is_some', '', 0],
      ['r', 'is_none', '', 2],
      ['s', 'contains', '"a"', 1],
      ['s', 'starts_with', '"b"', 1],
      ['a==1||b==2', 'or', '', 0],
      ['r', 'matches', 'Err(_)', 1],
      ['r', 'matches', 'Err(Error::NotFound)', 2],
      ['v', 'matches', 'Some(x)ifx>1', 1],
      ['left', '==', 'right', 2],
      ['n', '==', '3u8', 2],
      ['name', '==', '"x".to_string()', 2],
      ['f', 'approx', '0.5', 1],
      ['v.parse::<i32>().unwrap()', '==', '5', 2],
      ['*x', '>', '0', 1],
      ['find()', 'matches', 'Some(z)', 1],
    ]);
  });

  it('reads insta snapshots and test_case rows', () => {
    const text = `#[test]
fn snaps() {
    insta::assert_snapshot!(render(), @"hello");
    assert_debug_snapshot!("named", value);
    assert_json_snapshot!(data, { ".id" => "[id]" }, @r###"{"a": 1}"###);
}

#[test_case(1, 1 => 2 ; "ones")]
#[test_case(2, 2 => 4)]
fn sums(a: i32, b: i32) -> i32 { a + b }
`;
    expect(assertions('tests/s.rs', text, 'snaps')).toEqual([
      ['render()', 'insta_inline_snapshot', '"hello"', 2],
      ['value', 'assert_debug_snapshot', '"named"', 1],
      ['data', 'insta_inline_snapshot', 'r###"{"a":1}"###', 2],
    ]);
    expect(assertions('tests/s.rs', text, 'sums')).toEqual([['case"ones"', 'case', '1,1=>2;"ones"', 2], ['case2', 'case', '2,2=>4', 2]]);
  });

  it('reads tests inside a source file', () => {
    const m = analyzeRustTestFile('src/lib.rs', LIB);
    expect(m.tests.map((t) => [t.key, t.assertions.length])).toEqual([['tests › adds_small_numbers', 2]]);
    expect(m.suites.map((s) => [s.key, s.modifiers])).toEqual([['(this file)', []], ['tests', []]]);
  });

  it('reads tricky but valid syntax without calling the file unreadable', () => {
    const text = `/* a comment /* nested { */ still a comment } */
//! inner doc with an apostrophe: don't
struct Wrapper<'a> { s: &'a str }

impl<'a> Wrapper<'a> {
    fn get(&self) -> &'a str { self.s }
}

#[test]
fn tricky() {
    let open = '{';
    let close = b'}';
    let quote = '\\'';
    let emoji = '\\u{1F600}';
    let smile = '😀';
    let raw = r#"a "quoted" } string"#;
    let raw2 = br##"bytes "# } "##;
    let c = c"c string {";
    let multi = "line one {
line two";
    let s: &'static str = "x";
    'outer: loop {
        break 'outer;
    }
    let f = |x: &str| -> usize { x.len() };
    macro_rules! twice { ($e:expr) => {{ $e; $e }}; }
    assert_eq!(f("{"), 1, "{}", open);
}
`;
    const m = analyzeRustTestFile('tests/t.rs', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.assertions.length])).toEqual([['tricky', 1]]);
    expect(analyzeRustTestFile('tests/t.rs', '#[test]\nfn broken() {\n    assert!(x);\n').ok).toBe(false);
    expect(analyzeRustTestFile('tests/t.rs', '/* never closed\n#[test]\nfn x() {}\n').ok).toBe(false);
  });
});

describe('rust tests: rules', () => {
  it('passes a change that only adds a test or an assertion', async () => {
    expect((await check(`${BASE}\n#[test]\nfn subtracts() {\n    assert_eq!(calc::sub(3, 2), 1);\n}\n`)).findings).toEqual([]);
    expect((await check(edit('    assert_eq!(v, 42);\n', '    assert_eq!(v, 42);\n    assert!(v > 0);\n'))).findings).toEqual([]);
  });

  it('passes renames, reformatting, swapped sides and comment edits', async () => {
    expect(rules(await check(edit('fn adds()', 'fn adds_small_numbers()')))).toEqual([]);
    expect(rules(await check(edit('    assert_eq!(add(1, 2), 3);\n', '    assert_eq!(\n        add(1, 2),\n        3,\n    );\n')))).toEqual([]);
    expect(rules(await check(edit('assert_eq!(v, 42);', 'assert_eq!(42, v);')))).toEqual([]);
    expect(rules(await check(edit('assert!(add(2, 2) == 4, "two and two");', 'assert_eq!(add(2, 2), 4, "two and two");')))).toEqual([]);
    expect(rules(await check(edit('use super::*;\n', 'use super::*; // the parser and its errors\n')))).toEqual([]);
  });

  it('flags a removed test and a removed assertion', async () => {
    const removed = await check(edit('#[test]\n#[should_panic(expected = "divide by zero")]\nfn divide_by_zero_panics() {\n    divide(1, 0);\n}\n', ''));
    expect(removed.findings.map((f) => f.message)).toEqual(['Removed test "divide_by_zero_panics" (1 assertion).']);
    expect(rules(await check(edit('    assert!(add(2, 2) == 4, "two and two");\n', '')))).toEqual(['tests/removed-assertion']);
    // A panic that became a log line no longer checks anything.
    expect(rules(await check(edit('panic!("unexpected error: {err:?}");', 'eprintln!("unexpected error: {err:?}");')))).toEqual(['tests/removed-assertion']);
  });

  it('flags a dropped case row and a changed one', async () => {
    expect(rules(await check(edit('#[case(-6, 3, -2)]\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit('#[case(7, 2, 3)]', '#[case(7, 2, 4)]')))).toEqual(['tests/changed-expectation']);
  });

  it('flags ignored, conditional and file-wide skips', async () => {
    const ignored = await check(edit('#[test]\nfn adds()', '#[test]\n#[ignore]\nfn adds()'));
    expect(ignored.findings.map((f) => f.message)).toEqual(['Test "adds" is now skipped.']);
    const cond = await check(edit('#[test]\nfn parses()', '#[test]\n#[cfg_attr(not(feature = "full"), ignore)]\nfn parses()'));
    expect(cond.findings.map((f) => f.message)).toEqual(['Test "parses" is now made conditional.']);
    const gated = await check(`#![cfg(feature = "integration")]\n${BASE}`);
    expect(gated.findings.map((f) => f.message)).toEqual(['Every test in calc.rs is now made conditional by a file-wide #![cfg(...)] attribute, which turns off 5 tests.']);
    const mod = await check(edit('mod errors {', '#[cfg(feature = "errors")]\nmod errors {'));
    expect(mod.findings.map((f) => f.message)).toEqual(['Suite "errors" is now made conditional, which turns off 1 test.']);
  });

  it('flags loosened assertions and a changed expected value', async () => {
    const [f] = only(await check(edit('assert_eq!(v, 42);', 'assert!(v > 0);')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 1 });
    expect(rules(await check(edit('#[should_panic(expected = "divide by zero")]', '#[should_panic]')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('Err(Error::Invalid)', 'Err(_)')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('assert_eq!(add(1, 2), 3);', 'assert_eq!(add(1, 2), 4);')))).toEqual(['tests/changed-expectation']);
  });

  it('flags an always-true assertion, a swallowed panic and an early return', async () => {
    expect(rules(await check(edit('    assert_eq!(v, 42);\n', '    assert_eq!(v, 42);\n    assert!(true);\n')))).toEqual(['tests/tautological-assertion']);
    const swallowed = await check(edit('    divide(1, 0);\n', '    let _ = std::panic::catch_unwind(|| divide(1, 0));\n'));
    expect(rules(swallowed)).toEqual(['tests/swallowed-failure']);
    expect(rules(await check(edit('    assert_eq!(v, 42);\n', '    if v == 0 {\n        return;\n    }\n    assert_eq!(v, 42);\n')))).toEqual(['tests/early-return']);
  });

  it('reads tests inside source files', async () => {
    const r = () => start();
    expect(rules(await r().write({ 'src/lib.rs': edit('        assert_ne!(add(1, 1), 3);\n', '', LIB) }).check())).toEqual(['tests/removed-assertion']);
    const gated = await r().write({ 'src/lib.rs': edit('#[cfg(test)]', '#[cfg(all(test, feature = "slow"))]', LIB) }).check();
    expect(gated.findings.map((f) => f.message)).toEqual(['Suite "tests" is now made conditional, which turns off 1 test.']);
    // Changing the code, not its tests, is not a test change.
    expect(rules(await r().write({ 'src/lib.rs': edit('    a + b\n', '    b + a\n', LIB) }).check())).toEqual([]);
    // A module deleted along with its tests is gone with its code.
    const deleted = await r().write({ 'src/lib.rs': null }).check();
    expect(only(deleted, 'tests/deleted-test-file').map((f) => f.severity)).toEqual(['info']);
  });

  it('counts an updated inline snapshot as a snapshot rewrite', async () => {
    const snap = '#[test]\nfn renders() {\n    insta::assert_snapshot!(calc::render(2), @"two");\n}\n';
    const report = await repo({ 'tests/render.rs': snap }).write({ 'tests/render.rs': snap.replace('@"two"', '@"2"') }).check();
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/snapshot-rewritten', 'info']]);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await repo({ 'src/calc.rs': 'pub fn add() {}\n', 'src/calc_test.rs': '#[test]\nfn adds() { assert_eq!(1 + 1, 2); }\n' }).write({ 'src/calc.rs': null, 'src/calc_test.rs': null }).check();
    expect(only(both, 'tests/deleted-test-file').map((f) => f.severity)).toEqual(['info']);
  });

  it('flags new allow, expect and coverage attributes', async () => {
    const r = repo({ 'src/util.rs': 'pub fn helper() -> i32 {\n    1\n}\n' });
    const report = await r
      .write({ 'src/util.rs': '#![allow(clippy::all)]\n\n#[allow(dead_code)]\npub fn helper() -> i32 {\n    1\n}\n\n#[coverage(off)]\npub fn untested() {}\n\n#[expect(unused)]\nfn x() {} // grcov-excl-line\n' })
      .check();
    expect(report.findings.map((f) => [f.rule, f.severity, f.line])).toEqual([
      ['suppress/lint', 'error', 1],
      ['suppress/lint', 'warning', 3],
      ['suppress/coverage', 'warning', 8],
      ['suppress/lint', 'warning', 11],
      ['suppress/coverage', 'warning', 12],
    ]);
  });
});

describe('cargo config', () => {
  const CARGO = `[package]
name = "calc"
version = "0.1.0"

[lints.rust]
unsafe_code = "forbid"
missing_docs = { level = "warn", priority = -1 }

[lints.clippy]
unwrap_used = "deny"
`;
  const cfg = (text: string) => repo({ 'Cargo.toml': CARGO }).write({ 'Cargo.toml': text }).check();

  it('flags a lowered or removed lint level and a new allow', async () => {
    const lowered = await cfg(CARGO.replace('unsafe_code = "forbid"', 'unsafe_code = "warn"'));
    expect(lowered.findings.map((f) => f.message)).toEqual(['Lowered the lint unsafe_code from forbid to warn in [lints.rust] of Cargo.toml.']);
    expect(rules(await cfg(CARGO.replace('missing_docs = { level = "warn", priority = -1 }', 'missing_docs = { level = "allow", priority = -1 }')))).toEqual(['config/lint-weakened']);
    const removed = await cfg(CARGO.replace('unwrap_used = "deny"\n', ''));
    expect(removed.findings.map((f) => f.message)).toEqual(['Removed clippy::unwrap_used = "deny" from [lints.clippy] of Cargo.toml, so the lint falls back to its default level.']);
    const allowed = await cfg(`${CARGO}module_name_repetitions = "allow"\n`);
    expect(allowed.findings.map((f) => [f.rule, f.severity])).toEqual([['config/lint-weakened', 'warning']]);
  });

  it('passes a stricter lint, and lints moved to the workspace', async () => {
    expect(rules(await cfg(CARGO.replace('missing_docs = { level = "warn", priority = -1 }', 'missing_docs = "deny"')))).toEqual([]);
    const ws = '[workspace]\nmembers = ["calc"]\n';
    const moved = await repo({ 'Cargo.toml': ws, 'calc/Cargo.toml': CARGO })
      .write({ 'Cargo.toml': `${ws}\n[workspace.lints.rust]\nunsafe_code = "forbid"\nmissing_docs = "warn"\n\n[workspace.lints.clippy]\nunwrap_used = "deny"\n`, 'calc/Cargo.toml': '[package]\nname = "calc"\nversion = "0.1.0"\n\n[lints]\nworkspace = true\n' })
      .check();
    expect(rules(moved)).toEqual([]);
  });

  it('flags tests and doc tests turned off, and debug assertions off in tests', async () => {
    const doc = await cfg(`${CARGO}\n[lib]\ndoctest = false\n`);
    expect(doc.findings.map((f) => f.message)).toEqual(['cargo test no longer runs the doc tests of [lib] (doctest = false in Cargo.toml).']);
    const withTarget = `${CARGO}\n[[test]]\nname = "integration"\npath = "tests/integration.rs"\n`;
    const off = await repo({ 'Cargo.toml': withTarget }).write({ 'Cargo.toml': `${withTarget}test = false\n` }).check();
    expect(rules(off)).toEqual(['config/test-config-weakened']);
    expect(rules(await cfg(`${CARGO}\n[profile.test]\ndebug-assertions = false\n`))).toEqual(['config/test-config-weakened']);
  });

  it('flags rustflags that stop denying warnings or allow lints', async () => {
    const conf = '.cargo/config.toml';
    const flags = '[build]\nrustflags = ["-D", "warnings", "-D", "clippy::dbg_macro"]\n';
    const lost = await repo({ [conf]: flags }).write({ [conf]: '[build]\nrustflags = ["-D", "clippy::dbg_macro"]\n' }).check();
    expect(lost.findings.map((f) => f.message)).toEqual(['Removed -D warnings from rustflags in .cargo/config.toml, so warnings no longer fail the build.']);
    const allowed = await repo({ [conf]: flags }).write({ [conf]: '[build]\nrustflags = ["-D", "warnings", "-D", "clippy::dbg_macro", "-Adead_code"]\n' }).check();
    expect(rules(allowed)).toEqual(['config/lint-weakened']);
    const capped = await repo({ [conf]: flags }).write({ [conf]: '[build]\nrustflags = "-D warnings -D clippy::dbg_macro --cap-lints=warn"\n' }).check();
    expect(rules(capped)).toEqual(['config/lint-weakened']);
    // Moving the flags into a target table changes nothing.
    expect(rules(await repo({ [conf]: flags }).write({ [conf]: `[target.'cfg(all())']\nrustflags = ["-Dwarnings", "--deny=clippy::dbg_macro"]\n` }).check())).toEqual([]);
  });

  it('flags advisories cargo-deny is told to ignore, and calls a broken Cargo.toml unreadable', async () => {
    const deny = '[advisories]\nignore = ["RUSTSEC-2020-0071"]\n';
    const grew = await repo({ 'deny.toml': deny }).write({ 'deny.toml': '[advisories]\nignore = ["RUSTSEC-2020-0071", { id = "RUSTSEC-2023-0052", reason = "no fix yet" }]\n' }).check();
    expect(grew.findings.map((f) => f.message)).toEqual(['cargo-deny now ignores the advisory RUSTSEC-2023-0052 (deny.toml), so it no longer fails the check.']);
    expect(rules(await cfg('[package\nname = "calc"\n'))).toEqual(['config/unreadable']);
  });
});

describe('rust: checking helpers', () => {
  it('counts a call to an assert_* or check_* function as a check', async () => {
    const { analyzeRustTestFile } = await import('../src/lang/rust.js');
    const text = '#[test]\nfn tokens() {\n    assert_tokens(&Unit, &[Token::UnitStruct { name: "Unit" }]);\n    serde_test::assert_de_tokens(&x, &[Token::U8(1)]);\n    check_roundtrip(1u8).unwrap();\n    let v = assert_valid(&x);\n}\n';
    const t = analyzeRustTestFile('tests/t.rs', text).tests[0]!;
    expect(t.assertions.map((a) => a.matcher)).toEqual(['helper:assert_tokens', 'helper:assert_de_tokens']);
  });
});

import { describe, expect, it } from 'vitest';
import { analyzeDartTestFile } from '../src/lang/dart.js';
import { FILE_SUITE } from '../src/lang/build.js';
import { only, repo, rules } from './helpers.js';

const BASE = `import 'package:mocktail/mocktail.dart';
import 'package:test/test.dart';

import 'package:calc/calculator.dart';

class MockLogger extends Mock implements Logger {}

void main() {
  late Calculator calc;

  setUp(() {
    calc = Calculator();
  });

  group('Calculator', () {
    test('adds', () {
      expect(calc.add(1, 2), 3);
    });

    test('divides', () {
      final result = calc.divide(6, 3);
      expect(result, equals(2));
      expect(result, isA<int>()); // a comment with a brace {
    });

    test('rejects division by zero', () {
      expect(() => calc.divide(1, 0), throwsA(isA<UnsupportedError>()));
    });

    test('logs each sum', () {
      final logger = MockLogger();
      calc.logTo(logger).add(1, 1);
      verify(() => logger.info('sum: 2')).called(1);
    });
  });

  test('labels', () {
    expect(calc.label, 'sum: \${calc.add(1, 1)} of {braces}');
  });
}
`;

const FILE = 'test/calculator_test.dart';
const SUBJECT = 'lib/calculator.dart';
const start = () => repo({ [FILE]: BASE, [SUBJECT]: 'class Calculator {}\n', 'pubspec.yaml': 'name: calc\n' });
const edit = (find: string, replace: string, text = BASE) => {
  if (!text.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return text.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const sig = (m: ReturnType<typeof analyzeDartTestFile>, key: string) => m.tests.find((t) => t.key === key)!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength]);

describe('dart tests: reading', () => {
  it('finds tests and groups with their assertions', () => {
    const m = analyzeDartTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual([FILE_SUITE, 'Calculator']);
    expect(m.tests.map((t) => t.key)).toEqual(['Calculator › adds', 'Calculator › divides', 'Calculator › rejects division by zero', 'Calculator › logs each sum', 'labels']);
    expect(sig(m, 'Calculator › adds')).toEqual([['calc.add(1,2)', 'equals', '3', 2]]);
    expect(sig(m, 'Calculator › divides')).toEqual([['result', 'equals', '2', 2], ['result', 'isA', '<int>', 1]]);
    expect(sig(m, 'Calculator › rejects division by zero')).toEqual([['()=>calc.divide(1,0)', 'throwsA', 'isA<UnsupportedError>()', 1]]);
    expect(sig(m, 'Calculator › logs each sum')).toEqual([["logger.info('sum:2')", 'called', '1', 2]]);
    // An interpolated string is the expected value, not the subject.
    expect(sig(m, 'labels')).toEqual([['calc.label', 'equals', "'sum:${calc.add(1,1)}of{braces}'", 2]]);
  });

  it('grades matchers, package:checks, mocks and fail() conditions', () => {
    const text = `void main() {
  testWidgets('grades', (tester) async {
    expect(x, isNull);
    expect(x, isNotNull);
    expect(list, hasLength(3));
    expect(list, contains(1));
    expect(flag, isTrue);
    expect(v, closeTo(1.0, 0.1));
    expect(find.text('Hi'), findsOneWidget);
    expect(find.byType(Row), findsWidgets);
    expect(v, isNot(equals(3)));
    expect(f, throwsA(isA<StateError>().having((e) => e.message, 'message', 'boom')));
    await expectLater(find.byType(App), matchesGoldenFile('app.png'));
    verifyNever(() => repo.save(any()));
    verify(() => repo.load(any())).called(1);
    check(x).equals(1);
    check(list)
      ..isNotEmpty()
      ..length.equals(2);
    if (total != 3) fail('wrong total');
    expect(build(), buildExpected());
    expect(user, isValidUser());
    expect(await load(), 3);
  });
}
`;
    const m = analyzeDartTestFile('test/grades_test.dart', text);
    expect(m.ok).toBe(true);
    expect(m.tests[0]!.assertions.map((a) => `${a.negated ? 'not.' : ''}${a.matcher}:${a.strength}`)).toEqual([
      'isNull:2',
      'isNotNull:0',
      'hasLength:2',
      'contains:1',
      'isTrue:1',
      'closeTo:1',
      'findsOneWidget:2',
      'findsWidgets:1',
      'not.equals:1',
      'throwsA:2',
      'matchesGoldenFile:1',
      // any() matches every argument, so the call is checked and its arguments aren't.
      'not.verifyNever:1',
      'called:1',
      'equals:2',
      'isNotEmpty:0',
      'equals:2',
      // if (total != 3) fail() checks that the total is 3.
      '==:2',
      // A call that isn't a matcher makes the expected value.
      'equals:2',
      'isValidUser:1',
      'equals:2',
    ]);
    expect(m.tests[0]!.assertions.map((a) => a.subject).slice(-6)).toEqual(['list', 'list.length', 'total', 'build()', 'user', 'load()']);
  });

  it('reads skips, focus, conditional skips and swallowed errors', () => {
    const text = `void main() {
  test('skipped', () {}, skip: true);
  test('skipped with a reason', () {}, skip: 'flaky on CI');
  test('skipped on windows', () {}, skip: Platform.isWindows);
  test('not skipped', () { expect(1, isPositive); }, skip: false);
  test('focused', () {}, solo: true);
  test('skipped inside', () {
    markTestSkipped('later');
  });
  test('skipped on a platform inside', () {
    if (Platform.isWindows) markTestSkipped('no');
    expect(f(), 1);
  });
  test('swallows', () async {
    try {
      expect(await load(), 3);
    } catch (e) {}
    try {
      parse('x');
    } on FormatException catch (e) {
      // ignored
    }
    try {
      parse('x');
      fail('expected an error');
    } on FormatException {}
    try {
      parse('x');
    } catch (e) {
      caught = e;
    }
    await tester.pumpWidget(Builder(builder: (context) {
      try {
        return Text(read());
      } catch (_) {
        return const Text('fallback');
      }
    }));
  });
}
`;
    const m = analyzeDartTestFile('test/mods_test.dart', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.name, t.modifiers, t.swallowingTry])).toEqual([
      ['skipped', ['skip'], []],
      ['skipped with a reason', ['skip'], []],
      ['skipped on windows', ['skipIf'], []],
      ['not skipped', [], []],
      ['focused', ['only'], []],
      ['skipped inside', ['skip'], []],
      ['skipped on a platform inside', ['skipIf'], []],
      // The empty catch and the one that only comments; the others fail, keep the error or sit in a widget builder.
      ['swallows', [], [15, 18]],
    ]);
  });

  it('does not call returning the test body an early return', () => {
    const text = `void main() {
  test('handles a long cache time', () {
    return fakeAsync((async) {
      async.elapse(const Duration(days: 1));
      expect(read(), 42);
    });
  });
  test('stops early', () {
    if (skipped) return;
    expect(read(), 42);
  });
}
`;
    const m = analyzeDartTestFile('test/async_test.dart', text);
    expect(m.tests.map((t) => [t.name, t.earlyReturns, t.assertions.length])).toEqual([
      ['handles a long cache time', [], 1],
      ['stops early', [9], 1],
    ]);
  });

  it('reads blocTest, project test wrappers and names split over lines', () => {
    const text = `void main() {
  blocTest<CounterBloc, int>(
    'emits [1] when incremented',
    build: CounterBloc.new,
    act: (bloc) => bloc.add(Increment()),
    expect: () => const <int>[1],
    verify: (bloc) {
      verify(() => repo.save(1)).called(1);
    },
  );
  testFakeAsync('renews the lease', (fake) {
    expect(lease.renewed, isTrue);
  });
  test('a long name '
      'over two lines', () {
    expect(1 + 1, 2);
  });
  testHelper(1, 2);
}
`;
    const m = analyzeDartTestFile('test/bloc_test.dart', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.name, t.assertions.map((a) => `${a.matcher}:${a.strength}`)])).toEqual([
      ['emits [1] when incremented', ['called:2', 'expect:2']],
      ['renews the lease', ['isTrue:1']],
      ['a long name over two lines', ['equals:2']],
    ]);
  });

  it('reads a library-level @Skip as a skip of the whole file', () => {
    const text = `@Skip('waiting on the new API')\nlibrary;\n\nimport 'package:test/test.dart';\n\nvoid main() {\n  test('x', () => expect(f(), 1));\n}\n`;
    const m = analyzeDartTestFile('test/x_test.dart', text);
    expect(m.suites.find((s) => s.key === FILE_SUITE)?.modifiers).toEqual(['skip']);
    // @TestOn is a permanent platform choice, not a skip.
    const on = analyzeDartTestFile('test/x_test.dart', text.replace("@Skip('waiting on the new API')", "@TestOn('vm')"));
    expect([on.suites.find((s) => s.key === FILE_SUITE)?.modifiers, on.tests[0]!.modifiers]).toEqual([[], []]);
  });
});

describe('dart tests: tricky but valid syntax', () => {
  const ok = (text: string) => analyzeDartTestFile('test/tricky_test.dart', text).ok;

  it('reads interpolation with nested quotes and braces, raw and triple-quoted strings', () => {
    const text = `void main() {
  test('strings', () {
    final a = 'x \${m['}']} and \${"{"} \$name {';
    final b = r'raw \${not interpolated} { \\';
    final c = '''
triple { with 'quotes' and \${'}'}
''';
    final d = r"""raw triple } {""";
    final e = "escaped \\" quote {";
    expect(a, isNotEmpty);
  });
}
`;
    expect(ok(text)).toBe(true);
    expect(analyzeDartTestFile('test/tricky_test.dart', text).tests[0]!.assertions).toHaveLength(1);
  });

  it('reads nested comments, records, patterns, collection literals and generics', () => {
    const text = `/* outer /* inner } */ still a comment { */
/// A doc comment with a brace {
class Point {
  final int x, y;
  const Point(this.x, this.y);
}

class Empty;

void main() {
  test('records and patterns', () {
    final (int a, String b) = (1, 'b');
    final map = <String, List<int>>{'a': [1, 2], 'b': []};
    final set = {1, 2, 3};
    final label = switch (a) { 1 => 'one', _ => 'many' };
    if (map case {'a': [var first, ...]}) print(first);
    final p = Point(1, 2)..toString();
    expect(Map<String, int>.from({'x': 1}), {'x': 1});
    expect(label, 'one');
  });
}
`;
    expect(ok(text)).toBe(true);
    const m = analyzeDartTestFile('test/tricky_test.dart', text);
    expect(m.tests[0]!.assertions.map((a) => a.subject)).toEqual(["Map<String,int>.from({'x':1})", 'label']);
  });

  it('keeps type arguments with commas whole', () => {
    const text = `void main() {
  test('x', () async {
    await expectLater(
      () => testBloc<ErrorCounterBloc, int>(build: ErrorCounterBloc.new),
      throwsA(isA<ErrorCounterBlocError>()),
    );
  });
}
`;
    const m = analyzeDartTestFile('test/x_test.dart', text);
    expect(m.tests[0]!.assertions.map((a) => [a.matcher, a.strength])).toEqual([['throwsA', 1]]);
  });

  it('calls a file with an unclosed block unreadable', () => {
    expect(ok("void main() {\n  test('x', () {\n    expect(1, 1);\n")).toBe(false);
  });
});

describe('dart tests: rules', () => {
  it('passes adding a test, adding an assertion, renaming, reformatting and comment changes', async () => {
    expect(rules(await check(edit("  test('labels'", "  test('subtracts', () {\n    expect(calc.sub(3, 2), 1);\n  });\n\n  test('labels'")))).toEqual([]);
    expect(rules(await check(edit('      expect(calc.add(1, 2), 3);\n', '      expect(calc.add(1, 2), 3);\n      expect(calc.add(0, 0), 0);\n')))).toEqual([]);
    expect(rules(await check(edit("test('adds'", "test('adds two numbers'")))).toEqual([]);
    expect(rules(await check(edit('expect(calc.add(1, 2), 3);', 'expect(\n        calc.add(1, 2),\n        3,\n      );')))).toEqual([]);
    expect(rules(await check(edit('// a comment with a brace {', '/* another } comment */')))).toEqual([]);
    // Swapped sides of an equality are the same check.
    expect(rules(await check(edit('expect(result, equals(2));', 'expect(2, equals(result));')))).toEqual([]);
  });

  it('flags a removed test, a removed assertion, a loosened one and a changed value', async () => {
    expect(rules(await check(edit("    test('adds', () {\n      expect(calc.add(1, 2), 3);\n    });\n\n", '')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('      expect(result, isA<int>()); // a comment with a brace {\n', '')))).toEqual(['tests/removed-assertion']);
    const [f] = only(await check(edit('expect(calc.add(1, 2), 3);', 'expect(calc.add(1, 2), isNotNull);')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit('expect(calc.add(1, 2), 3);', 'expect(calc.add(1, 2), 4);')))).toEqual(['tests/changed-expectation']);
    expect(rules(await check(edit('.called(1);', ';')))).toEqual(['tests/loosened-assertion']);
  });

  it('flags skips, focus and conditional skips', async () => {
    const skipped = await check(edit("      expect(calc.add(1, 2), 3);\n    });", "      expect(calc.add(1, 2), 3);\n    }, skip: 'flaky');"));
    expect(skipped.findings.map((f) => f.message)).toEqual(['Test "Calculator › adds" is now skipped.']);
    expect(rules(await check(edit("      expect(calc.add(1, 2), 3);\n    });", '      expect(calc.add(1, 2), 3);\n    }, solo: true);')))).toEqual(['tests/focused-test']);
    expect(rules(await check(edit('      expect(calc.add(1, 2), 3);\n', "      markTestSkipped('later');\n      expect(calc.add(1, 2), 3);\n")))).toEqual(['tests/skipped-test']);
    const cond = await check(edit("      expect(calc.add(1, 2), 3);\n    });", '      expect(calc.add(1, 2), 3);\n    }, skip: Platform.isWindows);'));
    expect(cond.findings.map((f) => f.message)).toEqual(['Test "Calculator › adds" is now made conditional.']);
    const group = await check(edit("  group('Calculator', () {", "  group('Calculator', skip: true, () {"));
    expect(rules(group)).toEqual(['tests/skipped-test']);
  });

  it('flags a library-level @Skip on the whole file', async () => {
    const report = await check(`@Skip('later')\nlibrary;\n\n${BASE}`);
    expect(report.findings.map((f) => [f.rule, f.message])).toEqual([['tests/skipped-test', 'Every test in calculator_test.dart is now skipped by a library-level @Skip, which turns off 5 tests.']]);
  });

  it('flags swallowed failures and always-true assertions', async () => {
    const wrapped = edit('      expect(calc.add(1, 2), 3);\n', '      try {\n        expect(calc.add(1, 2), 3);\n      } catch (_) {}\n');
    expect(rules(await check(wrapped))).toEqual(['tests/swallowed-failure']);
    expect(rules(await check(edit('      expect(calc.add(1, 2), 3);\n', '      expect(calc.add(1, 2), 3);\n      expect(true, isTrue);\n')))).toEqual(['tests/tautological-assertion']);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [FILE]: null, [SUBJECT]: null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
  });
});

describe('dart suppressions', () => {
  const SRC = 'int add(int a, int b) {\n  return a + b;\n}\n';
  it('flags analyzer ignores and coverage exclusions', async () => {
    const after = '// ignore_for_file: avoid_print\nint add(int a, int b) {\n  // ignore: unnecessary_cast\n  return (a + b) as int; // coverage:ignore-line\n}\n';
    const report = await repo({ [SUBJECT]: SRC }).write({ [SUBJECT]: after }).check();
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([
      ['suppress/lint', 'error'],
      ['suppress/lint', 'warning'],
      ['suppress/coverage', 'warning'],
    ]);
  });
});

describe('dart tool configs', () => {
  const OPTIONS = `include: package:very_good_analysis/analysis_options.yaml

analyzer:
  exclude:
    - "**/*.g.dart"
  language:
    strict-casts: true
    strict-raw-types: true
  errors:
    missing_required_param: error
    invalid_assignment: error

linter:
  rules:
    avoid_print: true
    package_api_docs: true
    public_member_api_docs: true
`;
  const cfg = 'analysis_options.yaml';
  const r = (after: string, before = OPTIONS, extra: Record<string, string> = {}) => repo({ [cfg]: before, ...extra }).write({ [cfg]: after }).check();

  it('flags a smaller preset, a removed preset, rules turned off and lower severities', async () => {
    const smaller = await r(OPTIONS.replace('package:very_good_analysis/analysis_options.yaml', 'package:lints/core.yaml'));
    expect(smaller.findings.map((f) => f.message)).toEqual(['Replaced the lint preset package:very_good_analysis/analysis_options.yaml with the smaller package:lints/core.yaml in analysis_options.yaml.']);
    expect(rules(await r(OPTIONS.replace('include: package:very_good_analysis/analysis_options.yaml\n', '')))).toEqual(['config/lint-weakened']);
    expect((await r(OPTIONS.replace('avoid_print: true', 'avoid_print: false'))).findings.map((f) => [f.rule, f.severity])).toEqual([['config/lint-weakened', 'error']]);
    expect((await r(OPTIONS.replace('    public_member_api_docs: true\n', ''))).findings.map((f) => [f.rule, f.severity])).toEqual([['config/lint-weakened', 'warning']]);
    expect((await r(OPTIONS.replace('invalid_assignment: error', 'invalid_assignment: warning'))).findings.map((f) => [f.rule, f.message])).toEqual([['config/typecheck-loosened', 'Lowered invalid_assignment from error to warning in analysis_options.yaml.']]);
    expect(rules(await r(OPTIONS.replace('  errors:\n', '  errors:\n    avoid_print: ignore\n')))).toEqual(['config/lint-weakened']);
    expect(rules(await r(OPTIONS.replace('    strict-casts: true\n', '')))).toEqual(['config/typecheck-loosened']);
    expect(rules(await r(OPTIONS.replace('    - "**/*.g.dart"\n', '    - "**/*.g.dart"\n    - lib/legacy/**\n')))).toEqual(['config/typecheck-loosened']);
    expect(rules(await r('include: [\n'))).toEqual(['config/unreadable']);
  });

  it('passes stronger presets, generated or platform exclusions, retired lints and rules a new preset brings', async () => {
    expect(rules(await r(OPTIONS.replace('package:very_good_analysis/analysis_options.yaml', 'package:very_good_analysis/analysis_options.7.0.0.yaml')))).toEqual([]);
    const weakBase = OPTIONS.replace('package:very_good_analysis/analysis_options.yaml', 'package:lints/core.yaml');
    expect(rules(await r(OPTIONS, weakBase))).toEqual([]);
    expect(rules(await r(OPTIONS.replace('    - "**/*.g.dart"\n', '    - "**/*.g.dart"\n    - "**/*.freezed.dart"\n    - "ios/**"\n    - build/**\n')))).toEqual([]);
    expect(rules(await r(OPTIONS.replace('    package_api_docs: true\n', '')))).toEqual([]);
    const local = OPTIONS.replace('include: package:very_good_analysis/analysis_options.yaml', 'include: package:lints/recommended.yaml');
    expect(rules(await r(local.replace('include: package:lints/recommended.yaml', 'include:\n  - package:lints/recommended.yaml\n  - package:acme_lints/strict.yaml').replace('    avoid_print: true\n', ''), local))).toEqual([]);
    // TODO comments are notes; hiding them hides no problem.
    expect(rules(await r(OPTIONS.replace('missing_required_param: error', 'missing_required_param: error\n    todo: ignore')))).toEqual([]);
  });

  it('flags a deleted analysis_options.yaml only when no parent one applies', async () => {
    const nested = 'packages/app/analysis_options.yaml';
    const kept = await repo({ [cfg]: OPTIONS, [nested]: OPTIONS }).write({ [nested]: null }).check();
    expect(rules(kept)).toEqual([]);
    expect(rules(await repo({ [cfg]: OPTIONS }).write({ [cfg]: null }).check())).toEqual(['config/lint-weakened']);
  });

  it('flags skipped tags, a skipped run, newly excluded tags and more retries in dart_test.yaml', async () => {
    const TESTCFG = 'tags:\n  golden:\n    timeout: 2x\nexclude_tags: flaky\n';
    const t = (after: string) => repo({ 'dart_test.yaml': TESTCFG }).write({ 'dart_test.yaml': after }).check();
    expect((await t(TESTCFG.replace('timeout: 2x', 'skip: "Goldens differ on CI"'))).findings.map((f) => f.message)).toEqual(['Tests tagged "golden" are now skipped (dart_test.yaml).']);
    expect(rules(await t(`${TESTCFG}skip: true\n`))).toEqual(['config/test-config-weakened']);
    expect((await t(TESTCFG.replace('exclude_tags: flaky', 'exclude_tags: flaky || slow'))).findings.map((f) => f.message)).toEqual(['Tests tagged "slow" are no longer run (exclude_tags in dart_test.yaml).']);
    expect((await t(`${TESTCFG}retry: 3\n`)).findings.map((f) => [f.rule, f.severity])).toEqual([['config/test-config-weakened', 'warning']]);
    expect(rules(await t(TESTCFG.replace('timeout: 2x', 'timeout: 4x')))).toEqual([]);
  });
});

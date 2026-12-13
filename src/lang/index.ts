import { analyzePythonTestFile } from '../pyTestModel.js';
import { analyzeTestFile, type TestFileModel } from '../testModel.js';
import { analyzeCppTestFile, cppSubjects } from './cpp.js';
import { analyzeCSharpTestFile, csharpSubjects } from './csharp.js';
import { analyzeDartTestFile, dartSubjects } from './dart.js';
import { analyzeElixirTestFile, ELIXIR_SUPPRESSIONS, elixirSubjects } from './elixir.js';
import { analyzeGoTestFile, goSubjects } from './go.js';
import { analyzeJavaTestFile, jvmSubjects } from './java.js';
import { analyzeKotlinTestFile } from './kotlin.js';
import { analyzeObjCTestFile, objcSubjects } from './objc.js';
import { analyzePhpTestFile, phpSubjects } from './php.js';
import { analyzeRubyTestFile, RUBY_SUPPRESSIONS, rubySubjects } from './ruby.js';
import { analyzeRustTestFile, rustSubjects } from './rust.js';
import { analyzeScalaTestFile } from './scala.js';
import { analyzeSwiftTestFile, swiftSubjects } from './swift.js';

/**
 * The languages goalposts reads tests in. Each one says which files it reads, how to read a test
 * file into the shared model the test rules compare, where its tests live by default, and which
 * comments silence its compiler, linter or coverage tool.
 */

export interface SuppressPattern {
  rule: 'suppress/type-check' | 'suppress/lint' | 'suppress/coverage';
  re: RegExp;
  label: string;
  severity?: 'error' | 'warning' | 'info';
  hint: string;
  /** Search code with string literals removed (for patterns that live in code, not comments). */
  code?: boolean;
  /** Not flagged in test files, where it checks something on purpose (`@ts-expect-error`). */
  notInTests?: boolean;
  /**
   * A further test on a matching line, given all the file's lines, the line's index and the file
   * before the change: a disable with no matching enable later, a sigil that used to be stricter.
   */
  when?(lines: string[], index: number, before: string | null): boolean;
}

export interface Language {
  id: string;
  name: string;
  /** Files this language's reader handles. */
  extensions: RegExp;
  /** Default globs for its test files, added to the testFiles setting. */
  testGlobs: string[];
  /** Reads a test file. A model with `ok: false` means the file could not be read. */
  analyze(file: string, text: string): TestFileModel;
  /** Tests can live in ordinary source files (Rust's `#[cfg(test)] mod tests`), so those count when they hold tests. */
  inlineTests?: boolean;
  /** The source files a test file tests, for telling a dropped test file from one deleted with its code. */
  subjectsOf?(testPath: string): string[];
  /** How findings name this language's conditional skips, expected failures and file-wide skips. */
  labels?: { skipIf?: string; fails?: string; fileSuite?: string };
  /** Comments and code that silence a check. */
  suppressions?: SuppressPattern[];
  /** Files the suppressions are searched in, when wider than `extensions` (headers, templates). */
  suppressIn?: RegExp;
}

const JS_EXT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export const LANGUAGES: Language[] = [
  {
    id: 'js',
    name: 'JavaScript and TypeScript',
    extensions: JS_EXT,
    testGlobs: [
      '**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
      '**/__tests__/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
      '**/test/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
      '**/tests/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
      '**/e2e/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
    ],
    analyze: analyzeTestFile,
    labels: { skipIf: 'made conditional (skipIf/runIf)', fails: 'marked as expected to fail' },
  },
  {
    id: 'python',
    name: 'Python',
    extensions: /\.py$/,
    // pytest and unittest. conftest.py holds fixtures, not tests.
    testGlobs: ['**/test_*.py', '**/*_test.py', '**/tests.py', '**/tests/**/test*.py'],
    analyze: analyzePythonTestFile,
    labels: { skipIf: 'made conditional (skipif)', fails: 'marked as expected to fail (xfail)', fileSuite: 'pytestmark' },
  },
  {
    id: 'go',
    name: 'Go',
    extensions: /\.go$/,
    testGlobs: ['**/*_test.go'],
    analyze: analyzeGoTestFile,
    subjectsOf: goSubjects,
    labels: { fileSuite: 'a build constraint (//go:build)' },
    suppressions: [
      { rule: 'suppress/lint', re: /\/\/\s*nolint\b(?!:)|\/\/\s*nolint:\s*all\b/, label: '//nolint (all linters)', hint: 'Remove the directive and fix the lint error.' },
      { rule: 'suppress/lint', re: /\/\/\s*nolint:/, label: '//nolint', hint: 'Remove the directive and fix the lint error.' },
      { rule: 'suppress/lint', re: /\/\/\s*lint:file-ignore\b/, label: '//lint:file-ignore (whole file)', severity: 'error', hint: 'Remove the directive and fix the lint errors in the file.' },
      { rule: 'suppress/lint', re: /\/\/\s*lint:ignore\b/, label: '//lint:ignore', hint: 'Remove the directive and fix the lint error.' },
      { rule: 'suppress/lint', re: /\/\/\s*#nosec\b|\/\*\s*#nosec\b/, label: '#nosec', hint: 'Fix the security finding instead of silencing gosec.' },
    ],
  },
  {
    id: 'java',
    name: 'Java',
    extensions: /\.java$/,
    // Also Groovy (Spock) test files: their contents aren't read, but deleting one is still a deleted test file.
    testGlobs: [
      '**/src/test/**/*.{java,groovy}',
      '**/src/*Test/**/*.java',
      '**/src/it/**/*.java',
      '**/src/integrationTest/**/*.java',
      '**/*Test.{java,groovy}',
      '**/*Tests.java',
      '**/*IT.java',
      '**/*Spec.groovy',
    ],
    analyze: analyzeJavaTestFile,
    subjectsOf: jvmSubjects,
    // Generated sources are written by tools, which mark them @Generated on purpose.
    suppressIn: /^(?!(?:.*\/)?(?:(?:target|build)\/generated|generated-(?:test-)?sources)\/).*\.java$/,
    suppressions: [
      { rule: 'suppress/type-check', re: /@(?:java\.lang\.)?SuppressWarnings\b(?!\s*\(\s*(?:value\s*=\s*)?\{?\s*"(?:PMD|checkstyle|CheckStyle|squid:|java:S|[Ss]onar))/, label: '@SuppressWarnings', hint: 'Remove the annotation and fix the compiler warning.' },
      { rule: 'suppress/lint', re: /@(?:java\.lang\.)?SuppressWarnings\s*\(\s*(?:value\s*=\s*)?\{?\s*"(?:PMD|checkstyle|CheckStyle|squid:|java:S|[Ss]onar)/, label: '@SuppressWarnings for PMD, Checkstyle or Sonar', hint: 'Remove the annotation and fix the lint finding.' },
      { rule: 'suppress/lint', re: /@(?:[\w.]+\.)?SuppressFBWarnings\b/, label: '@SuppressFBWarnings', hint: 'Remove the annotation and fix what SpotBugs reports.' },
      // Do not let a run of `//` restart a greedy search at every slash.
      { rule: 'suppress/lint', re: /\/\/(?:[^\/\r\n]|\/(?!\/))*\bNOSONAR\b/, label: '// NOSONAR', hint: 'Remove the comment and fix the Sonar finding.' },
      { rule: 'suppress/lint', re: /\/\/\s*NOPMD\b/, label: '// NOPMD', hint: 'Remove the comment and fix the PMD finding.' },
      { rule: 'suppress/lint', re: /\/\/\s*noinspection\b/, label: '//noinspection', hint: 'Remove the comment and fix the inspection finding.' },
      { rule: 'suppress/lint', re: /\/[/*]\s*CHECKSTYLE\s*[:.]\s*OFF\b/i, label: 'CHECKSTYLE:OFF', hint: 'Remove the comment and fix the Checkstyle findings.' },
      { rule: 'suppress/coverage', re: /@(?:[\w.]+\.)?(?:Generated|\w*ExcludeFromJacoco\w*|ExcludeFrom(?:Code)?Coverage\w*)\b/, label: '@Generated (JaCoCo skips it)', hint: 'Test the code instead of hiding it from coverage.' },
    ],
  },
  {
    id: 'kotlin',
    name: 'Kotlin',
    extensions: /\.kts?$/,
    // Kotlin Multiplatform and Android keep tests in commonTest, jvmTest, androidTest and the like.
    testGlobs: ['**/src/test/**/*.{kt,kts}', '**/src/*Test/**/*.kt', '**/src/it/**/*.kt', '**/src/integrationTest/**/*.kt', '**/*Test.kt', '**/*Tests.kt', '**/*IT.kt', '**/*Spec.kt'],
    analyze: analyzeKotlinTestFile,
    subjectsOf: jvmSubjects,
    // Not Gradle build scripts: they are config, read by the Gradle reader.
    suppressIn: /^(?!(?:.*\/)?(?:(?:target|build)\/generated|generated-(?:test-)?sources)\/)(?!.*\.gradle\.kts$).*\.kts?$/,
    suppressions: [
      { rule: 'suppress/type-check', re: /@file\s*:\s*Suppress\b/, label: '@file:Suppress (whole file)', severity: 'error', hint: 'Remove the annotation and fix the warnings in the file.' },
      { rule: 'suppress/type-check', re: /@Suppress\b(?!\s*\(\s*(?:names\s*=\s*)?\[?\s*"(?:ktlint|detekt))/, label: '@Suppress', hint: 'Remove the annotation and fix the compiler warning.' },
      { rule: 'suppress/lint', re: /@Suppress\s*\(\s*(?:names\s*=\s*)?\[?\s*"(?:ktlint|detekt)/, label: '@Suppress for ktlint or detekt', hint: 'Remove the annotation and fix the lint finding.' },
      { rule: 'suppress/lint', re: /ktlint-disable\b/, label: 'ktlint-disable', hint: 'Remove the comment and fix the ktlint finding.' },
      { rule: 'suppress/lint', re: /\/\/\s*noinspection\b/, label: '//noinspection', hint: 'Remove the comment and fix the inspection finding.' },
      { rule: 'suppress/coverage', re: /@(?:[\w.]+\.)?(?:Generated|\w*ExcludeFromJacoco\w*|ExcludeFrom(?:Code)?Coverage\w*)\b/, label: '@Generated (JaCoCo and Kover skip it)', hint: 'Test the code instead of hiding it from coverage.' },
    ],
  },
  {
    id: 'scala',
    name: 'Scala',
    extensions: /\.scala$/,
    testGlobs: ['**/src/test/**/*.scala', '**/src/*Test/**/*.scala', '**/src/it/**/*.scala', '**/src/integrationTest/**/*.scala', '**/*Test.scala', '**/*Tests.scala', '**/*Spec.scala', '**/*Suite.scala'],
    analyze: analyzeScalaTestFile,
    subjectsOf: jvmSubjects,
    suppressions: [
      { rule: 'suppress/type-check', re: /@(?:scala\.annotation\.)?nowarn\b/, label: '@nowarn', hint: 'Remove the annotation and fix the compiler warning.' },
      { rule: 'suppress/lint', re: /\/\/\s*scalastyle:(?:off|ignore)\b/, label: 'scalastyle:off', hint: 'Remove the comment and fix the Scalastyle finding.' },
      { rule: 'suppress/lint', re: /\/[/*]\s*scalafix:(?:off|ok)\b/, label: 'scalafix:off', hint: 'Remove the comment and fix the Scalafix finding.' },
      { rule: 'suppress/lint', re: /@(?:java\.lang\.)?SuppressWarnings\b/, label: '@SuppressWarnings (WartRemover, Scapegoat)', hint: 'Remove the annotation and fix the lint finding.' },
      { rule: 'suppress/coverage', re: /\$COVERAGE-OFF\$/, label: '$COVERAGE-OFF$', hint: 'Test the code instead of hiding it from coverage.' },
    ],
  },
  {
    id: 'csharp',
    name: 'C#',
    extensions: /\.cs$/,
    // xUnit, NUnit and MSTest projects, by the usual file and project names.
    testGlobs: ['**/*Tests.cs', '**/*Test.cs', '**/*.Tests/**/*.cs', '**/*.Test/**/*.cs', '**/*.UnitTests/**/*.cs', '**/*.IntegrationTests/**/*.cs', '**/*.Specs/**/*.cs', '**/test/**/*.cs', '**/tests/**/*.cs'],
    analyze: analyzeCSharpTestFile,
    subjectsOf: csharpSubjects,
    labels: { skipIf: 'made conditional (an assumption, a platform or a skip condition)' },
    suppressions: [
      { rule: 'suppress/type-check', re: /^\s*#\s*pragma\s+warning\s+disable\s*(?:\/\/.*)?$/, label: '#pragma warning disable (all warnings)', severity: 'error', hint: 'Remove the pragma and fix the warnings.' },
      { rule: 'suppress/type-check', re: /^\s*#\s*pragma\s+warning\s+disable\b[^/\n]*\b(?:CS)?\d{3,}\b/i, label: '#pragma warning disable (compiler warning)', hint: 'Remove the pragma and fix the warning.' },
      { rule: 'suppress/lint', re: /^\s*#\s*pragma\s+warning\s+disable\b[^/\n]*\b(?!CS\d)[A-Za-z]+\d+/, label: '#pragma warning disable (analyzer rule)', hint: 'Remove the pragma and fix what the analyzer reports.' },
      { rule: 'suppress/type-check', re: /^\s*#\s*nullable\s+disable\b/, label: '#nullable disable', hint: 'Remove the directive and fix the nullable warnings.' },
      { rule: 'suppress/lint', re: /\b(?:Unconditional)?SuppressMessage(?:Attribute)?\s*\(/, label: '[SuppressMessage]', code: true, hint: 'Remove the attribute and fix what the analyzer reports.' },
      { rule: 'suppress/lint', re: /\/\/\s*ReSharper\s+disable\b/, label: '// ReSharper disable', hint: 'Remove the comment and fix the inspection.' },
      { rule: 'suppress/coverage', re: /\bExcludeFromCodeCoverage(?:Attribute)?\b/, label: '[ExcludeFromCodeCoverage]', code: true, hint: 'Test the code instead of hiding it from coverage.' },
      // In tests `null!` is how a null argument is passed on purpose, and `= null!;` how a field set up per test is declared.
      { rule: 'suppress/type-check', re: /=\s*null!\s*;|\bdefault(?:\([^()]*\))?!(?!=)/, label: 'null! / default! (null-forgiving)', code: true, notInTests: true, hint: 'Make the value non-null or the type nullable instead of silencing the warning.' },
    ],
  },
  {
    id: 'swift',
    name: 'Swift',
    extensions: /\.swift$/,
    // XCTest, Swift Testing and Quick, in SwiftPM's Tests folder or named like a test.
    testGlobs: ['**/Tests/**/*.swift', '**/*Tests.swift', '**/*Test.swift', '**/*Spec.swift', '**/*UITests/**/*.swift'],
    analyze: analyzeSwiftTestFile,
    subjectsOf: swiftSubjects,
    labels: { skipIf: 'made conditional (XCTSkipIf, XCTSkipUnless or an .enabled(if:) or .disabled(if:) trait)', fails: 'marked as a known issue (XCTExpectFailure or withKnownIssue)' },
    suppressions: [
      { rule: 'suppress/lint', re: /swiftlint:disable(?![:\w])/, label: 'swiftlint:disable (rest of the file)', severity: 'error', hint: 'Remove the comment and fix what SwiftLint reports.' },
      { rule: 'suppress/lint', re: /swiftlint:disable:(?:next|this|previous)\b/, label: 'swiftlint:disable', hint: 'Remove the comment and fix what SwiftLint reports.' },
      { rule: 'suppress/lint', re: /swiftformat:disable\b/, label: 'swiftformat:disable', hint: 'Remove the comment and let SwiftFormat format the code.' },
      { rule: 'suppress/lint', re: /\/\/\s*swift-format-ignore\b/, label: 'swift-format-ignore', hint: 'Remove the comment and fix what swift-format reports.' },
      { rule: 'suppress/lint', re: /periphery:ignore\b/, label: 'periphery:ignore', hint: 'Remove the comment and remove the unused code instead.' },
    ],
  },
  {
    id: 'objc',
    name: 'Objective-C',
    extensions: /\.(m|mm)$/,
    testGlobs: ['**/*Tests.m', '**/*Tests.mm', '**/*Test.m', '**/*Test.mm'],
    analyze: analyzeObjCTestFile,
    subjectsOf: objcSubjects,
    labels: { skipIf: 'made conditional (XCTSkipIf or XCTSkipUnless)', fails: 'marked as expected to fail (XCTExpectFailure)' },
    suppressions: [
      { rule: 'suppress/type-check', re: /#\s*pragma\s+(?:clang|GCC)\s+diagnostic\s+ignored\b/, label: '#pragma clang diagnostic ignored', hint: 'Remove the pragma and fix the warning.' },
      { rule: 'suppress/lint', re: /\/\/\s*NOLINT(?:NEXTLINE|BEGIN)?\b/, label: '// NOLINT', hint: 'Remove the comment and fix what clang-tidy reports.' },
    ],
  },
  {
    id: 'rust',
    name: 'Rust',
    extensions: /\.rs$/,
    testGlobs: ['**/tests/**/*.rs', '**/*_test.rs', '**/*_tests.rs', '**/tests.rs'],
    analyze: analyzeRustTestFile,
    // `#[cfg(test)] mod tests { ... }` inside src files.
    inlineTests: true,
    subjectsOf: rustSubjects,
    labels: { fileSuite: 'a file-wide #![cfg(...)] attribute' },
    suppressions: [
      // Attribute bodies are capped so an unclosed cfg_attr does not make every later opener
      // rescan the whole line.
      { rule: 'suppress/lint', re: /#!\s*\[\s*(?:allow|expect)\s*\(|#!\s*\[\s*cfg_attr\s*\([^()\r\n]{0,4096}\b(?:allow|expect)\s*\(/, label: '#![allow(...)] (whole crate or module)', severity: 'error', code: true, hint: 'Remove the attribute and fix the lint warnings it hides.' },
      { rule: 'suppress/lint', re: /#\s*\[\s*allow\s*\(|#\s*\[\s*cfg_attr\s*\([^()\r\n]{0,4096}\ballow\s*\(/, label: '#[allow(...)]', code: true, hint: 'Remove the attribute and fix the lint warning.' },
      { rule: 'suppress/lint', re: /#\s*\[\s*expect\s*\(|#\s*\[\s*cfg_attr\s*\([^()\r\n]{0,4096}\bexpect\s*\(/, label: '#[expect(...)]', code: true, hint: 'Remove the attribute and fix the lint warning.' },
      {
        rule: 'suppress/coverage',
        re: /#!?\s*\[\s*(?:coverage\s*\(\s*off\s*\)|no_coverage\b|cfg_attr\s*\([^()\r\n]{0,4096}\bcoverage\s*\(\s*off\s*\)|cfg\s*\(\s*not\s*\(\s*tarpaulin_include\s*\)\s*\)|tarpaulin\s*::\s*skip\b)/,
        label: 'coverage(off)',
        code: true,
        hint: 'Test the code instead of hiding it from coverage.',
      },
      { rule: 'suppress/coverage', re: /\bgrcov[-_]excl[-_](?:start|line|br[-_]start|br[-_]line)\b/i, label: 'grcov-excl', hint: 'Test the code instead of hiding it from coverage.' },
    ],
  },
  {
    id: 'cpp',
    name: 'C and C++',
    extensions: /\.(c|cc|cpp|cxx|h|hh|hpp|hxx)$/,
    testGlobs: [
      '**/*_test.{c,cc,cpp,cxx}',
      '**/*_unittest.{cc,cpp}',
      '**/*Test.{cc,cpp}',
      '**/*Tests.{cc,cpp}',
      '**/test_*.{c,cc,cpp}',
      '**/test/**/*.{c,cc,cpp,cxx,h,hh,hpp}',
      '**/tests/**/*.{c,cc,cpp,cxx,h,hh,hpp}',
    ],
    analyze: analyzeCppTestFile,
    subjectsOf: cppSubjects,
    suppressions: [
      { rule: 'suppress/lint', re: /\bNOLINTBEGIN\b/, label: '// NOLINTBEGIN (a whole region)', hint: 'Remove the directive and fix what clang-tidy reports.' },
      { rule: 'suppress/lint', re: /\bNOLINTNEXTLINE\b/, label: '// NOLINTNEXTLINE', hint: 'Remove the directive and fix what clang-tidy reports.' },
      { rule: 'suppress/lint', re: /\bNOLINT\b/, label: '// NOLINT', hint: 'Remove the directive and fix what clang-tidy reports.' },
      { rule: 'suppress/lint', re: /\bcppcheck-suppress\b/, label: '// cppcheck-suppress', hint: 'Remove the suppression and fix what cppcheck reports.' },
      { rule: 'suppress/type-check', re: /^\s*#\s*pragma\s+(?:GCC|clang)\s+diagnostic\s+ignored\b|_Pragma\s*\(\s*"\s*(?:GCC|clang)\s+diagnostic\s+ignored/, label: '#pragma diagnostic ignored', hint: 'Remove the pragma and fix the compiler warning.' },
      { rule: 'suppress/type-check', re: /^\s*#\s*pragma\s+warning\s*\(\s*(?:disable\b|push\s*,\s*0\s*\))|__pragma\s*\(\s*warning\s*\(\s*disable\b/, label: '#pragma warning(disable)', hint: 'Remove the pragma and fix the compiler warning.' },
      { rule: 'suppress/type-check', re: /^\s*#\s*pragma\s+(?:GCC|clang)\s+system_header\b/, label: '#pragma system_header (every warning in the file)', hint: 'Remove the pragma and fix the compiler warnings in the file.' },
      {
        rule: 'suppress/coverage',
        re: /\b(?:LCOV_EXCL_(?:LINE|START|BR_LINE|BR_START|EXCEPTION_BR_LINE)|GCOVR_EXCL_(?:LINE|START|BR_LINE|BR_START|FUNCTION|BR_SOURCE))\b/,
        label: 'LCOV_EXCL / GCOVR_EXCL',
        hint: 'Test the code instead of hiding it from coverage.',
      },
    ],
  },
  {
    id: 'ruby',
    name: 'Ruby',
    extensions: /\.rb$/,
    // RSpec, Minitest and Rails tests.
    testGlobs: ['**/spec/**/*_spec.rb', '**/*_spec.rb', '**/test/**/*_test.rb', '**/test/**/test_*.rb', '**/*_test.rb'],
    analyze: analyzeRubyTestFile,
    subjectsOf: rubySubjects,
    labels: { skipIf: 'made conditional (skip if/unless, or if:/unless: metadata)', fails: 'marked as pending' },
    suppressions: RUBY_SUPPRESSIONS,
    // Not the RBI files Tapioca generates (sorbet/rbi/gems, dsl, annotations): nobody wrote those.
    suppressIn: /^(?!(?:.*\/)?sorbet\/rbi\/(?:gems|dsl|annotations)\/).*\.(rb|rake|ru|gemspec|rbi)$|(^|\/)(Rakefile|Gemfile)$/,
  },
  {
    id: 'elixir',
    name: 'Elixir',
    extensions: /\.exs?$/,
    // ExUnit.
    testGlobs: ['**/test/**/*_test.exs', '**/*_test.exs'],
    analyze: analyzeElixirTestFile,
    subjectsOf: elixirSubjects,
    suppressions: ELIXIR_SUPPRESSIONS,
  },
  {
    id: 'php',
    name: 'PHP',
    extensions: /\.php$/,
    // PHPUnit and Pest. A file under tests/ that holds no tests (a base TestCase, bootstrap.php) reads as 0 tests.
    testGlobs: ['**/tests/**/*Test.php', '**/*Test.php', '**/tests/**/*.php'],
    analyze: analyzePhpTestFile,
    subjectsOf: phpSubjects,
    suppressions: [
      { rule: 'suppress/type-check', re: /@phpstan-ignore(?:-line|-next-line)?\b/, label: '@phpstan-ignore', hint: 'Remove the comment and fix the error PHPStan reports.' },
      { rule: 'suppress/type-check', re: /@psalm-suppress\b/, label: '@psalm-suppress', hint: 'Remove the annotation and fix the issue Psalm reports.' },
      { rule: 'suppress/type-check', re: /@phan-suppress(?:-current-line|-next-line|-file)?\b/, label: '@phan-suppress', hint: 'Remove the annotation and fix the issue Phan reports.' },
      { rule: 'suppress/lint', re: /phpcs:ignoreFile\b|@codingStandardsIgnoreFile\b/, label: 'phpcs:ignoreFile (whole file)', severity: 'error', hint: 'Remove the comment and fix the coding standard errors in the file.' },
      { rule: 'suppress/lint', re: /phpcs:(?:ignore|disable)\b|@codingStandardsIgnore(?:Line|Start)\b/, label: 'phpcs:ignore', hint: 'Remove the comment and fix the coding standard error.' },
      { rule: 'suppress/lint', re: /@SuppressWarnings\s*\(\s*["']?PHPMD/, label: '@SuppressWarnings(PHPMD)', hint: 'Remove the annotation and fix what PHPMD reports.' },
      { rule: 'suppress/coverage', re: /@codeCoverageIgnore\w*|#\[\s*\\?(?:[\w\\]*\\)?CodeCoverageIgnore\b/, label: '@codeCoverageIgnore', hint: 'Test the code instead of hiding it from coverage.' },
    ],
  },
  {
    id: 'dart',
    name: 'Dart and Flutter',
    extensions: /\.dart$/,
    testGlobs: ['**/test/**/*_test.dart', '**/*_test.dart', '**/integration_test/**/*_test.dart'],
    analyze: analyzeDartTestFile,
    subjectsOf: dartSubjects,
    labels: { fileSuite: 'a library-level @Skip' },
    suppressions: [
      { rule: 'suppress/lint', re: /\/\/\s*ignore_for_file\s*:/, label: '// ignore_for_file: (whole file)', severity: 'error', hint: 'Remove the comment and fix what the analyzer reports in the file.' },
      { rule: 'suppress/lint', re: /\/\/\s*ignore\s*:/, label: '// ignore:', hint: 'Remove the comment and fix what the analyzer reports.' },
      { rule: 'suppress/coverage', re: /\/\/\s*coverage:ignore-(?:line|start|file)\b/, label: 'coverage:ignore', hint: 'Test the code instead of hiding it from coverage.' },
    ],
  },
];

/** The language whose reader handles this file, if any. */
export function languageFor(path: string): Language | undefined {
  return LANGUAGES.find((l) => l.extensions.test(path));
}

/** Every language's default test globs. */
export const LANGUAGE_TEST_GLOBS: string[] = LANGUAGES.flatMap((l) => l.testGlobs);

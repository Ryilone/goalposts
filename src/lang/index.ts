import { analyzePythonTestFile } from '../pyTestModel.js';
import { analyzeTestFile, type TestFileModel } from '../testModel.js';
import { analyzeCSharpTestFile, csharpSubjects } from './csharp.js';
import { analyzeGoTestFile, goSubjects } from './go.js';
import { analyzeObjCTestFile, objcSubjects } from './objc.js';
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
];

/** The language whose reader handles this file, if any. */
export function languageFor(path: string): Language | undefined {
  return LANGUAGES.find((l) => l.extensions.test(path));
}

/** Every language's default test globs. */
export const LANGUAGE_TEST_GLOBS: string[] = LANGUAGES.flatMap((l) => l.testGlobs);

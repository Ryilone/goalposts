import { analyzePythonTestFile } from '../pyTestModel.js';
import { analyzeTestFile, type TestFileModel } from '../testModel.js';
import { analyzeDartTestFile, dartSubjects } from './dart.js';
import { analyzeGoTestFile, goSubjects } from './go.js';
import { analyzePhpTestFile, phpSubjects } from './php.js';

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

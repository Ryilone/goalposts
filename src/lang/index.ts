import { analyzePythonTestFile } from '../pyTestModel.js';
import { analyzeTestFile, type TestFileModel } from '../testModel.js';
import { analyzeGoTestFile, goSubjects } from './go.js';
import { analyzeRustTestFile, rustSubjects } from './rust.js';
import { analyzeCppTestFile, cppSubjects } from './cpp.js';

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
      { rule: 'suppress/lint', re: /#!\s*\[\s*(?:allow|expect)\s*\(|#!\s*\[\s*cfg_attr\s*\(.*\b(?:allow|expect)\s*\(/, label: '#![allow(...)] (whole crate or module)', severity: 'error', code: true, hint: 'Remove the attribute and fix the lint warnings it hides.' },
      { rule: 'suppress/lint', re: /#\s*\[\s*allow\s*\(|#\s*\[\s*cfg_attr\s*\(.*\ballow\s*\(/, label: '#[allow(...)]', code: true, hint: 'Remove the attribute and fix the lint warning.' },
      { rule: 'suppress/lint', re: /#\s*\[\s*expect\s*\(|#\s*\[\s*cfg_attr\s*\(.*\bexpect\s*\(/, label: '#[expect(...)]', code: true, hint: 'Remove the attribute and fix the lint warning.' },
      {
        rule: 'suppress/coverage',
        re: /#!?\s*\[\s*(?:coverage\s*\(\s*off\s*\)|no_coverage\b|cfg_attr\s*\(.*\bcoverage\s*\(\s*off\s*\)|cfg\s*\(\s*not\s*\(\s*tarpaulin_include\s*\)\s*\)|tarpaulin\s*::\s*skip\b)/,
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
];

/** The language whose reader handles this file, if any. */
export function languageFor(path: string): Language | undefined {
  return LANGUAGES.find((l) => l.extensions.test(path));
}

/** Every language's default test globs. */
export const LANGUAGE_TEST_GLOBS: string[] = LANGUAGES.flatMap((l) => l.testGlobs);

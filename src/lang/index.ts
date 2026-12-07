import { analyzePythonTestFile } from '../pyTestModel.js';
import { analyzeTestFile, type TestFileModel } from '../testModel.js';
import { analyzeGoTestFile, goSubjects } from './go.js';
import { analyzeRubyTestFile, RUBY_SUPPRESSIONS, rubySubjects } from './ruby.js';
import { analyzeElixirTestFile, ELIXIR_SUPPRESSIONS, elixirSubjects } from './elixir.js';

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
];

/** The language whose reader handles this file, if any. */
export function languageFor(path: string): Language | undefined {
  return LANGUAGES.find((l) => l.extensions.test(path));
}

/** Every language's default test globs. */
export const LANGUAGE_TEST_GLOBS: string[] = LANGUAGES.flatMap((l) => l.testGlobs);

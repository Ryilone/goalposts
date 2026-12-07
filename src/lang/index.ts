import { analyzePythonTestFile } from '../pyTestModel.js';
import { analyzeTestFile, type TestFileModel } from '../testModel.js';
import { analyzeGoTestFile, goSubjects } from './go.js';
import { analyzeJavaTestFile, jvmSubjects } from './java.js';
import { analyzeKotlinTestFile } from './kotlin.js';
import { analyzeScalaTestFile } from './scala.js';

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
      { rule: 'suppress/lint', re: /\/\/.*\bNOSONAR\b/, label: '// NOSONAR', hint: 'Remove the comment and fix the Sonar finding.' },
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
];

/** The language whose reader handles this file, if any. */
export function languageFor(path: string): Language | undefined {
  return LANGUAGES.find((l) => l.extensions.test(path));
}

/** Every language's default test globs. */
export const LANGUAGE_TEST_GLOBS: string[] = LANGUAGES.flatMap((l) => l.testGlobs);

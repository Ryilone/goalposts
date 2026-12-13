import { parse as parseJsonc } from 'jsonc-parser';
import picomatch from 'picomatch';
import { languageFor, LANGUAGE_TEST_GLOBS } from './lang/index.js';
import { isLanguageConfig } from './rules/langConfig.js';
import { isPythonConfig } from './rules/pyConfig.js';
import { stripBom } from './rules/types.js';
import type { FileKind, Severity } from './types.js';

export const CONFIG_FILE = 'goalposts.config.json';
export const SHARED_ACCEPT_FILE = 'goalposts.accepted.json';

export interface Config {
  /** Per-rule severity overrides; "off" disables a rule. */
  rules: Record<string, Severity | 'off'>;
  /** Globs the current work is allowed to touch. Empty means no scope check. */
  scope: string[];
  /** Globs an agent should not change without a person's say-so. */
  protected: string[];
  /** Globs that identify test files. */
  testFiles: string[];
  /** Paths goalposts skips entirely. */
  ignore: string[];
  /** Lowest severity that fails `check` and blocks an agent from stopping. */
  blockOn: 'error' | 'warning';
  /** How many times in a row an agent's stop hook may send the agent back. */
  maxBlocksPerSession: number;
  /** Check new dependencies against the npm registry. */
  online: boolean;
}

/** Test files of every language goalposts reads (see src/lang/index.ts). */
export const DEFAULT_TEST_GLOBS = [...LANGUAGE_TEST_GLOBS];

/**
 * Files under these folders match the test globs but are inputs for tests, not tests. Maven and
 * Gradle keep test inputs in src/test/resources (and src/<set>/resources), which can hold sources
 * that are deliberately broken or are fixtures for a code generator.
 */
export const TEST_FIXTURE_GLOBS = ['**/fixtures/**', '**/__fixtures__/**', '**/fixture/**', '**/__mocks__/**', '**/src/*/resources/**/*.{java,kt,kts,scala,groovy}'];

/**
 * A path folded the way a case-insensitive file system (macOS, Windows) matches names, and a little
 * further: an agent harness or git hook manager opening `.claude/settings.json` there gets
 * `.claude/Settings.json`. Folded on every system, since a repository moves between them.
 */
export function foldCase(p: string): string {
  return p.normalize('NFKC').toLowerCase();
}

/**
 * A path in another letter case, as a file system that ignores case takes it (macOS, Windows), and
 * no more: foldCase also takes look-alikes (a fullwidth ＿ or ｌ, by NFKC) for the letter, which no
 * file system does. For names that have to be one exact file or folder, not for guarding.
 */
export function foldLetters(p: string): string {
  return p.normalize('NFC').toLowerCase();
}

/** A name made of ASCII letters (lefthook's) in another case: A-Z as a-z and nothing else, which every file system that ignores case does too. */
export function foldAscii(p: string): string {
  return p.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Letters some file system that ignores case takes for ASCII ones: by Unicode case folding (macOS, Linux) or Windows' upper case. */
const FOLDS_TO_ASCII: Record<string, string> = { '\u017F': 's', '\u0131': 'i', '\u00DF': 'ss', '\u1E9E': 'ss', '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl', '\uFB03': 'ffi', '\uFB04': 'ffl', '\uFB05': 'st', '\uFB06': 'st' };

/**
 * A name as some file system that ignores case may take it: canonically equivalent forms (the
 * Kelvin sign is a K), any letter case, and the letters above. Not compatibility forms: no file
 * system takes ｌ (fullwidth) for l. More than any one file system folds, so a name that matches
 * may be the same file, where foldAscii's match surely is.
 */
export function foldFileName(p: string): string {
  return p.normalize('NFC').replace(/[\u017F\u0131\u00DF\u1E9E\uFB00-\uFB06]/g, (c) => FOLDS_TO_ASCII[c]!).toLowerCase();
}

/** Every file lefthook reads its config from, at the root or in .config/, its local overrides included. */
const LEFTHOOK_GLOBS = ['?(.)lefthook?(-local).@(yml|yaml|toml|json|jsonc)', '.config/lefthook?(-local).@(yml|yaml|toml|json|jsonc)'];

export function isLefthookConfig(p: string): boolean {
  // Lefthook's names: lefthook, .lefthook and .config/lefthook, each with a -local twin, by any name
  // some file system may take for one (foldFileName) as well as by those NFKC makes one.
  const name = /^(?:\.?lefthook|\.config\/lefthook)(?:-local)?\.(?:ya?ml|toml|jsonc?)$/;
  return name.test(foldCase(p)) || name.test(foldFileName(p));
}

export const DEFAULT_PROTECTED = [
  '.github/workflows/**',
  '.github/actions/**',
  '.gitlab-ci.yml',
  '.circleci/**',
  '.husky/**',
  ...LEFTHOOK_GLOBS,
  '.pre-commit-config.yaml',
  '.claude/settings.json',
  '.claude/settings.local.json',
  // Cursor reads the hooks file of the folder it opened, which can be inside the repository; Codex
  // reads a .codex folder in every folder from the one it starts in up to the project root, and its
  // rules decide which commands run without asking.
  '**/.cursor/hooks.json',
  '**/.codex/hooks.json',
  '**/.codex/config.toml',
  '**/.codex/rules/**',
  CONFIG_FILE,
  SHARED_ACCEPT_FILE,
  '.env',
  '.env.*',
  // Attributes change how git diffs and merges files: `-diff` or `binary` hides a file's edits.
  '.gitattributes',
  '**/.gitattributes',
];

export const OUTPUT_FOLDERS = ['**/dist/**', '**/build/**', '**/coverage/**'];
export const DEFAULT_IGNORE = ['**/node_modules/**', ...OUTPUT_FOLDERS, '**/*.min.js', '**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lockb', '**/bun.lock'];

export function defaultConfig(): Config {
  return {
    rules: {},
    scope: [],
    protected: [...DEFAULT_PROTECTED],
    testFiles: [...DEFAULT_TEST_GLOBS],
    ignore: [...DEFAULT_IGNORE],
    blockOn: 'error',
    maxBlocksPerSession: 3,
    online: false,
  };
}

export interface LoadedConfig {
  config: Config;
  /** Where the config came from. */
  source: 'base' | 'default';
  /** Problems reading the config file. */
  problems: string[];
}

function asStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined;
}

/** The problem parseConfig reports for a config it can't read at all. */
export const CONFIG_UNREADABLE = `${CONFIG_FILE} is not valid JSON; using defaults`;

export function parseConfig(text: string, problems: string[]): Partial<Config> {
  const errors: { error: number; offset: number }[] = [];
  let raw: Record<string, unknown> | undefined;
  try {
    raw = parseJsonc(stripBom(text), errors as never, { allowTrailingComma: true }) as Record<string, unknown> | undefined;
  } catch {
    // Nested deeper than the parser's stack allows.
    raw = undefined;
  }
  if (errors.length || !raw || typeof raw !== 'object') {
    problems.push(CONFIG_UNREADABLE);
    return {};
  }
  const out: Partial<Config> = {};
  if (raw.rules && typeof raw.rules === 'object') {
    const rules: Record<string, Severity | 'off'> = {};
    for (const [k, v] of Object.entries(raw.rules as Record<string, unknown>)) {
      if (v === 'error' || v === 'warning' || v === 'info' || v === 'off') rules[k] = v;
      else problems.push(`rule ${k}: severity must be error, warning, info or off`);
    }
    out.rules = rules;
  }
  const scope = asStringArray(raw.scope);
  if (scope) out.scope = scope;
  const prot = asStringArray(raw.protected);
  if (prot) out.protected = prot;
  const extraProt = asStringArray(raw.extraProtected);
  if (extraProt) out.protected = [...(out.protected ?? DEFAULT_PROTECTED), ...extraProt];
  const tests = asStringArray(raw.testFiles);
  if (tests) out.testFiles = tests;
  const ignore = asStringArray(raw.ignore);
  if (ignore) out.ignore = [...DEFAULT_IGNORE, ...ignore];
  if (raw.blockOn === 'error' || raw.blockOn === 'warning') out.blockOn = raw.blockOn;
  if (typeof raw.maxBlocksPerSession === 'number' && raw.maxBlocksPerSession >= 0) out.maxBlocksPerSession = Math.floor(raw.maxBlocksPerSession);
  if (typeof raw.online === 'boolean') out.online = raw.online;
  return out;
}

/**
 * Config is read from the BASE of the change, so an agent cannot switch a rule off in the same
 * change it is being checked on. A config file that is new in this change is never used for it:
 * the defaults apply until it is committed.
 */
export function loadConfig(readBase: (p: string) => string | null, readHead: (p: string) => string | null): LoadedConfig {
  const problems: string[] = [];
  const base = readBase(CONFIG_FILE);
  if (base !== null) return { config: { ...defaultConfig(), ...parseConfig(base, problems) }, source: 'base', problems };
  if (readHead(CONFIG_FILE) !== null) problems.push(`${CONFIG_FILE} is new in this change, so this run used the defaults. It takes effect once it is committed.`);
  return { config: defaultConfig(), source: 'default', problems };
}

export class Matchers {
  readonly isTest: (p: string) => boolean;
  readonly isProtected: (p: string) => boolean;
  readonly isIgnored: (p: string) => boolean;
  readonly inScope: ((p: string) => boolean) | null;

  constructor(cfg: Config, extraScope: string[] = []) {
    const opts = { dot: true };
    this.isTest = picomatch(cfg.testFiles.length ? cfg.testFiles : ['__never__'], { ...opts, ignore: TEST_FIXTURE_GLOBS });
    const protectedGlob = picomatch(cfg.protected.length ? cfg.protected.map(foldCase) : ['__never__'], opts);
    this.isProtected = (p) => protectedGlob(foldCase(p));
    // Go packages, JVM tests and Rust modules can live in folders named build, dist or coverage.
    // Only the default output globs yield to those tests. A repeated glob is an explicit exclusion.
    const outputs = OUTPUT_FOLDERS.filter((glob) => cfg.ignore.includes(glob));
    const exclusions = [...cfg.ignore];
    for (const glob of outputs) exclusions.splice(exclusions.indexOf(glob), 1);
    const ignored = picomatch(exclusions, opts);
    const output = picomatch(outputs, opts);
    this.isIgnored = (p) => {
      if (ignored(p)) return true;
      if (!output(p)) return false;
      const language = languageFor(p);
      return language?.id === 'js' || (!language?.inlineTests && !this.isTest(p));
    };
    const scope = [...cfg.scope, ...extraScope];
    this.inScope = scope.length ? picomatch(scope, opts) : null;
  }

  kind(p: string): FileKind {
    const base = p.split('/').pop() ?? p;
    if (/\.snap$/.test(p) || p.includes('/__snapshots__/')) return 'snapshot';
    if (p.startsWith('.github/workflows/') || p === '.gitlab-ci.yml' || p.startsWith('.circleci/')) return 'ci';
    const folded = foldCase(p);
    // The review map groups nested Codex files with the other guard files. The protected globs
    // decide which edits get a warning. A test kept there is still checked as a test.
    const nestedCodex = /\/\.codex\/(?:hooks\.json|config\.toml)$/.test(folded) || (folded.includes('/.codex/') && !this.isTest(p));
    if (folded.startsWith('.husky/') || folded.startsWith('.claude/') || folded.startsWith('.cursor/') || folded.endsWith('/.cursor/hooks.json') || folded.startsWith('.codex/') || nestedCodex || isLefthookConfig(p) || foldCase(base) === '.pre-commit-config.yaml' || base === CONFIG_FILE || base === SHARED_ACCEPT_FILE) return 'guard';
    if (isConfigFile(p)) return 'config';
    if (this.isTest(p)) return 'test';
    if (/\.(md|mdx|txt|rst)$/i.test(p)) return 'docs';
    if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|java|kt|kts|scala|sc|groovy|rb|ex|exs|erl|php|cs|fs|vb|swift|m|mm|c|cc|cpp|cxx|h|hh|hpp|hxx|dart|lua|r|jl|hs|ml|clj|zig|vue|svelte|sql)$/i.test(p)) return 'source';
    return 'other';
  }
}

// Recognize shared runner configs before reading the files. This also lets a session snapshot
// include these names in folders git would ordinarily ignore.
export function isRunnerConfig(p: string): boolean {
  const parts = (p.split('/').pop() ?? p).split('.');
  const runner = parts.shift();
  if (!runner || !['vitest', 'vite', 'jest', 'playwright'].includes(runner)) return false;
  const ext = parts.pop();
  if (!ext || !/^(?:[cm]?[jt]s|json)$/.test(ext) || parts.some((part) => !part)) return false;
  if (parts.includes('config') || (runner === 'vitest' && parts[0] === 'workspace')) return true;
  return parts.length === 1 && (parts[0] === 'shared' || parts[0] === 'preset');
}

export function isConfigFile(p: string): boolean {
  const base = p.split('/').pop() ?? p;
  return (
    /^tsconfig.*\.json$/.test(base) ||
    /^jsconfig.*\.json$/.test(base) ||
    base === 'package.json' ||
    /^\.eslintrc(\.(json|js|cjs|yml|yaml))?$/.test(base) ||
    /^eslint\.config\.(js|mjs|cjs|ts|mts|cts)$/.test(base) ||
    base === '.eslintignore' ||
    /^biome\.jsonc?$/.test(base) ||
    /^\.?oxlintrc(\.jsonc?)?$/.test(base) ||
    isRunnerConfig(p) ||
    /(?:^|\/)configs?\/[^/]+\.jsonc?$/.test(p) ||
    isPythonConfig(p) ||
    isLanguageConfig(p)
  );
}

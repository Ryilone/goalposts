import { parse as parseJsonc } from 'jsonc-parser';
import picomatch from 'picomatch';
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

export const DEFAULT_TEST_GLOBS = [
  '**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '**/__tests__/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '**/test/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '**/tests/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  '**/e2e/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
  // pytest and unittest. conftest.py holds fixtures, not tests.
  '**/test_*.py',
  '**/*_test.py',
  '**/tests.py',
  '**/tests/**/test*.py',
];

/** Files under these folders match the test globs but are inputs for tests, not tests. */
export const TEST_FIXTURE_GLOBS = ['**/fixtures/**', '**/__fixtures__/**', '**/fixture/**', '**/__mocks__/**'];

export const DEFAULT_PROTECTED = [
  '.github/workflows/**',
  '.github/actions/**',
  '.gitlab-ci.yml',
  '.circleci/**',
  '.husky/**',
  'lefthook.yml',
  '.pre-commit-config.yaml',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.cursor/hooks.json',
  '.codex/hooks.json',
  '.codex/config.toml',
  CONFIG_FILE,
  SHARED_ACCEPT_FILE,
  '.env',
  '.env.*',
  // Attributes change how git diffs and merges files: `-diff` or `binary` hides a file's edits.
  '.gitattributes',
  '**/.gitattributes',
];

export const DEFAULT_IGNORE = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**', '**/*.min.js', '**/package-lock.json', '**/pnpm-lock.yaml', '**/yarn.lock', '**/bun.lockb', '**/bun.lock'];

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

export function parseConfig(text: string, problems: string[]): Partial<Config> {
  const errors: { error: number; offset: number }[] = [];
  const raw = parseJsonc(stripBom(text), errors as never, { allowTrailingComma: true }) as Record<string, unknown> | undefined;
  if (errors.length || !raw || typeof raw !== 'object') {
    problems.push(`${CONFIG_FILE} is not valid JSON; using defaults`);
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
    this.isProtected = picomatch(cfg.protected.length ? cfg.protected : ['__never__'], opts);
    this.isIgnored = picomatch(cfg.ignore.length ? cfg.ignore : ['__never__'], opts);
    const scope = [...cfg.scope, ...extraScope];
    this.inScope = scope.length ? picomatch(scope, opts) : null;
  }

  kind(p: string): FileKind {
    const base = p.split('/').pop() ?? p;
    if (/\.snap$/.test(p) || p.includes('/__snapshots__/')) return 'snapshot';
    if (p.startsWith('.github/workflows/') || p === '.gitlab-ci.yml' || p.startsWith('.circleci/')) return 'ci';
    if (p.startsWith('.husky/') || p.startsWith('.claude/') || p.startsWith('.cursor/') || p.startsWith('.codex/') || base === 'lefthook.yml' || base === '.pre-commit-config.yaml' || base === CONFIG_FILE || base === SHARED_ACCEPT_FILE) return 'guard';
    if (isConfigFile(p)) return 'config';
    if (this.isTest(p)) return 'test';
    if (/\.(md|mdx|txt|rst)$/i.test(p)) return 'docs';
    if (/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|hpp|vue|svelte|sql)$/i.test(p)) return 'source';
    return 'other';
  }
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
    /^(vitest|vite|jest|playwright)\.config\.(js|mjs|cjs|ts|mts|cts|json)$/.test(base) ||
    /^vitest\.workspace\.(js|mjs|cjs|ts|mts|cts|json)$/.test(base) ||
    isPythonConfig(p)
  );
}

import type { Config, Matchers } from '../config.js';
import { isLinkMode, type ChangeSet, type FileChange, type Finding, type RuleMeta, type Severity } from '../types.js';
import { parse as parseJsonc, type ParseOptions as JsoncParseOptions } from 'jsonc-parser';
import YAML from 'yaml';

export interface RuleContext {
  cs: ChangeSet;
  cfg: Config;
  m: Matchers;
  /** Changed files minus ignored paths. */
  files: FileChange[];
  /** Paths directly inside a folder in either snapshot, when a full tree is available. */
  filesIn?(dir: string): string[];
  online: boolean;
  /** Each rule's built-in severity, before any config. */
  ruleDefaults: Map<string, Severity>;
}

export type Draft = Omit<Finding, 'id' | 'digest' | 'severity'> & {
  severity?: Finding['severity'];
  /** About the whole file rather than one thing in it: the finding is bound to the file's versions, so accepting it covers that change only. */
  wholeFile?: boolean;
  /**
   * Another file's version the finding was also read from, which it is bound to as well: a config
   * deleted and another added, compared by a rule as one file moved, is two changes to git.
   */
  boundAlso?: string;
};

export interface Rule {
  meta: RuleMeta;
}

export interface RuleGroup {
  /** What the group checks, unique among the groups run together: it names the group when it fails. */
  name?: string;
  rules: RuleMeta[];
  run(ctx: RuleContext): Draft[] | Promise<Draft[]>;
}

/**
 * YAML.parse for the readers here, which all walk what it returns. An alias inside its own anchor
 * (`a: &x {b: *x}`) makes an object that holds itself, which a walk would follow until the stack
 * runs out and the whole check fails; such a document is thrown as unreadable instead.
 */
export function parseYaml(text: string, options?: YAML.ParseOptions & YAML.DocumentOptions & YAML.SchemaOptions & YAML.ToJSOptions): unknown {
  // Merge keys (`<<: *base`) are resolved, as the Go, Ruby and other loaders that read these files do.
  // Warnings off: the library prints them, with an excerpt of the file, straight to stderr.
  const v: unknown = YAML.parse(text, { merge: true, logLevel: 'error', ...options });
  assertAcyclic(v, new Set(), 0);
  return v;
}

/** Throws when a value holds itself, or nests deeper than any config would. */
export function assertAcyclic(v: unknown, open: Set<object>, depth: number): void {
  if (!v || typeof v !== 'object') return;
  if (open.has(v) || depth > 256) throw new Error('the document refers to itself');
  open.add(v);
  for (const x of Array.isArray(v) ? v : Object.values(v)) assertAcyclic(x, open, depth + 1);
  open.delete(v);
}

/**
 * The smallest and largest of a list, with `empty` for none. Not Math.min(...xs): every value
 * becomes an argument, and a list read from a file the agent wrote can be long enough to throw.
 */
export function minOf(xs: readonly number[], empty = Infinity): number {
  let m = empty;
  for (const x of xs) if (x < m || Number.isNaN(x)) m = x;
  return m;
}

export function maxOf(xs: readonly number[], empty = -Infinity): number {
  let m = empty;
  for (const x of xs) if (x > m || Number.isNaN(x)) m = x;
  return m;
}

/**
 * jsonc-parser's parse, with a document nested deeper than its stack allows read as a parse error
 * (pushed to `errors`) rather than thrown: thrown, it would take the whole group's findings with it.
 */
export function parseJsonText(text: string, errors: unknown[], options?: JsoncParseOptions): unknown {
  try {
    return parseJsonc(text, errors as never, options);
  } catch {
    errors.push({ error: 0, offset: 0, length: 0 });
    return undefined;
  }
}

/** Drops a leading byte order mark. tsc, npm, ESLint and Node accept one, but jsonc-parser does not. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * A file the rules compare that can't be read after the change (binary, over 2 MB, or doesn't parse).
 * Nothing in it can be checked, so when the version before could be read this is an error: otherwise
 * a weakened test or config would pass just by being unreadable. A new file that can't be read is a
 * warning.
 */
/**
 * A file that is now a symlink or a submodule. What git stores for it is the link's target or a
 * commit id, not contents, and integrity/replaced-by-link reports it, so the unreadable rules don't.
 */
export function nowLink(f: FileChange): boolean {
  return f.status !== 'deleted' && isLinkMode(f.newMode);
}

export function unreadableDraft(rule: 'tests/unreadable' | 'config/unreadable', file: string, added: boolean): Draft {
  return {
    rule,
    severity: added ? 'warning' : undefined,
    file,
    line: 1,
    message: added
      ? `${file} can't be read (binary, over 2 MB, or doesn't parse), so goalposts can't check it.`
      : `${file} can no longer be read (binary, over 2 MB, or doesn't parse), so goalposts can't check it.`,
    hint: 'Keep the file as plain text under 2 MB that parses, and make the change you meant to make in it.',
    key: 'unreadable',
    wholeFile: true,
  };
}

/**
 * A rename seen as two changes: the old file deleted and the new one added. Tools find their config,
 * hooks and workflows by path, so moving one of those files away removes it.
 */
export function renameViews(f: FileChange): FileChange[] {
  if (!f.oldPath || f.oldPath === f.path) return [f];
  return [
    { ...f, path: f.oldPath, oldPath: undefined, status: 'deleted', after: null },
    { ...f, oldPath: undefined, status: 'added', before: null },
  ];
}

/** Collapses whitespace and trims long text for evidence lines. */
export function clip(text: string, max = 160): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export const CHECK_WORDS =
  /\b(test|tests|vitest|jest|mocha|ava|tap|pytest|go test|go vet|golangci-lint|staticcheck|cargo test|cargo clippy|clippy|cargo nextest|lint|eslint|biome|oxlint|ruff|flake8|mypy|pyright|tsc|typecheck|type-check|types|check|checks|verify|validate|playwright|cypress|coverage|codeql|semgrep|audit|goalposts|mvn|mvnw|gradle|gradlew|sbt|detekt|ktlint|checkstyle|spotbugs|pmd|dotnet test|dotnet build|xcodebuild|swift test|swiftlint|rspec|rake|rubocop|minitest|mix test|credo|dialyzer|phpunit|pest|phpstan|psalm|phpcs|dart test|dart analyze|flutter test|flutter analyze|ctest|clang-tidy|cppcheck)\b/i;

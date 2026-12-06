import type { Config, Matchers } from '../config.js';
import type { ChangeSet, FileChange, Finding, RuleMeta, Severity } from '../types.js';

export interface RuleContext {
  cs: ChangeSet;
  cfg: Config;
  m: Matchers;
  /** Changed files minus ignored paths. */
  files: FileChange[];
  online: boolean;
  /** Each rule's built-in severity, before any config. */
  ruleDefaults: Map<string, Severity>;
}

export type Draft = Omit<Finding, 'id' | 'severity'> & { severity?: Finding['severity'] };

export interface Rule {
  meta: RuleMeta;
}

export interface RuleGroup {
  rules: RuleMeta[];
  run(ctx: RuleContext): Draft[] | Promise<Draft[]>;
}

/** Collapses whitespace and trims long text for evidence lines. */
export function clip(text: string, max = 160): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export const CHECK_WORDS = /\b(test|tests|vitest|jest|mocha|ava|tap|pytest|go test|cargo test|lint|eslint|biome|oxlint|ruff|flake8|mypy|pyright|tsc|typecheck|type-check|types|check|checks|verify|validate|playwright|cypress|coverage|codeql|semgrep|audit|goalposts)\b/i;

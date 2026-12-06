import { createHash } from 'node:crypto';
import { CONFIG_FILE, loadConfig, Matchers, type Config } from './config.js';
import { reviewMap } from './risk.js';
import { ciRules } from './rules/ci.js';
import { configRules } from './rules/config.js';
import { depRules } from './rules/deps.js';
import { guardRules } from './rules/guard.js';
import { scopeRules } from './rules/scope.js';
import { suppressRules } from './rules/suppress.js';
import { testRules } from './rules/tests.js';
import { integrityRules } from './rules/integrity.js';
import type { Draft, RuleContext, RuleGroup } from './rules/types.js';
import type { AcceptedEntry, Task } from './store.js';
import { SEVERITY_RANK, type ChangeSet, type Finding, type Report, type RuleMeta, type Severity } from './types.js';
import { VERSION } from './version.js';

export const RULE_GROUPS: RuleGroup[] = [testRules, configRules, ciRules, guardRules, suppressRules, scopeRules, depRules, integrityRules];

export const ALL_RULES: RuleMeta[] = RULE_GROUPS.flatMap((g) => g.rules);
const RULE_BY_ID = new Map(ALL_RULES.map((r) => [r.id, r]));

export interface CheckOptions {
  /** Extra scope globs from the command line. */
  scope?: string[];
  task?: Task | null;
  online?: boolean;
  accepted?: AcceptedEntry[];
  /** Restrict to these rule groups (used by the per-edit hook). */
  groups?: RuleGroup[];
  /** Pre-loaded config (skips reading it from the change). */
  config?: Config;
}

export interface CheckResult {
  report: Report;
  config: Config;
  configProblems: string[];
}

function severityFor(cfg: Config, rule: string, draft: Severity | undefined): Severity | 'off' {
  const exact = cfg.rules[rule];
  if (exact) return exact;
  const group = cfg.rules[`${rule.split('/')[0]}/*`];
  if (group) return group;
  return draft ?? RULE_BY_ID.get(rule)?.severity ?? 'warning';
}

export function findingId(rule: string, file: string, key: string): string {
  return createHash('sha1').update(`${rule}|${file}|${key}`).digest('hex').slice(0, 8);
}

export async function runChecks(cs: ChangeSet, opts: CheckOptions = {}): Promise<CheckResult> {
  const loaded = opts.config ? { config: opts.config, problems: [] as string[], source: 'base' as const } : loadConfig(cs.readPolicy, cs.readHead);
  const cfg = loaded.config;
  const scope = [...(opts.task?.scope ?? []), ...(opts.scope ?? [])];
  const m = new Matchers(cfg, scope);
  // A file moved into an ignored folder still counts: what matters is that it left where it was.
  const files = cs.files.filter((f) => !m.isIgnored(f.path) || (f.oldPath !== undefined && !m.isIgnored(f.oldPath)));
  const ruleDefaults = new Map(ALL_RULES.map((r) => [r.id, r.severity]));
  const ctx: RuleContext = { cs, cfg, m, files, online: opts.online ?? cfg.online, ruleDefaults };

  const drafts: Draft[] = [];
  for (const group of opts.groups ?? RULE_GROUPS) drafts.push(...(await group.run(ctx)));

  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const d of drafts) {
    const sev = severityFor(cfg, d.rule, d.severity);
    if (sev === 'off') continue;
    const key = d.key ?? d.message.replace(/\d+/g, '#');
    const id = findingId(d.rule, d.file, key);
    if (seen.has(id)) continue;
    seen.add(id);
    findings.push({ ...d, severity: sev, id });
  }

  // Protected files: flag only when nothing more specific already explains the change. A rename
  // counts by its old path too, since moving a protected file away removes it from where it worked.
  if (!opts.groups) {
    for (const f of files) {
      const movedAway = f.oldPath !== undefined && f.oldPath !== f.path && m.isProtected(f.oldPath);
      if ((!m.isProtected(f.path) && !movedAway) || f.path === CONFIG_FILE || f.oldPath === CONFIG_FILE) continue;
      if (findings.some((x) => x.file === f.path || (f.oldPath !== undefined && x.file === f.oldPath))) continue;
      const sev = severityFor(cfg, 'scope/protected-file', undefined);
      if (sev === 'off') continue;
      const file = movedAway ? f.oldPath! : f.path;
      const id = findingId('scope/protected-file', file, file);
      findings.push({
        rule: 'scope/protected-file',
        severity: sev,
        id,
        file,
        line: movedAway ? 1 : f.hunks[0]?.newStart || 1,
        side: movedAway || f.status === 'deleted' ? 'old' : 'new',
        message: movedAway
          ? `Moved ${f.oldPath} to ${f.path}. ${f.oldPath} is on the protected list.`
          : `${f.status === 'deleted' ? 'Deleted' : f.status === 'added' ? 'Created' : 'Changed'} ${f.path}, which is on the protected list.`,
        hint: 'Leave protected files to the user unless the task is about them.',
      });
    }
  }

  const accepted = new Map((opts.accepted ?? []).map((a) => [a.id, a]));
  for (const f of findings) {
    const a = accepted.get(f.id);
    if (a) f.accepted = { reason: a.reason, at: a.at };
  }

  findings.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));

  const live = findings.filter((f) => !f.accepted);
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of live) counts[f.severity]++;
  const threshold = SEVERITY_RANK[cfg.blockOn];
  const verdict: Report['verdict'] = live.some((f) => SEVERITY_RANK[f.severity] >= threshold) ? 'fail' : counts.error + counts.warning > 0 ? 'warn' : 'pass';

  const report: Report = {
    version: 1,
    tool: { name: 'goalposts', version: VERSION },
    root: cs.root,
    base: cs.baseLabel,
    head: cs.headLabel,
    createdAt: new Date().toISOString(),
    scope: [...cfg.scope, ...scope],
    task: opts.task ?? undefined,
    files: files.map((f) => ({ path: f.path, oldPath: f.oldPath, status: f.status, additions: f.additions, deletions: f.deletions, kind: m.kind(f.path) })),
    findings,
    reviewMap: reviewMap(files, findings, m),
    counts,
    accepted: findings.length - live.length,
    verdict,
  };
  return { report, config: cfg, configProblems: loaded.problems };
}

export function blocking(report: Report, cfg: Config): Finding[] {
  const threshold = SEVERITY_RANK[cfg.blockOn];
  return report.findings.filter((f) => !f.accepted && SEVERITY_RANK[f.severity] >= threshold);
}

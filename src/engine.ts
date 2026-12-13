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
import { filesIn, GitError, UntrustedRepoError } from './git.js';
import { clip, type Draft, type RuleContext, type RuleGroup } from './rules/types.js';
import type { AcceptedEntry, Task } from './store.js';
import { SEVERITY_RANK, type ChangeSet, type FileChange, type Finding, type Report, type RuleMeta, type Severity } from './types.js';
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

/**
 * The full SHA-1 of a finding, which accepts are matched on. The short id shown to people is its
 * first 8 characters: 32 bits, which a key with text of the agent's choosing can be made to hit.
 * `content` binds it to one version of the file (see boundToContent). The fields are written as a
 * JSON list, so no file name or test name can make two findings' fields run together the same way.
 */
export function findingDigest(rule: string, file: string, key: string, content = ''): string {
  return createHash('sha1').update(JSON.stringify(['goalposts finding 2', rule, file, key, content])).digest('hex');
}

export function findingId(rule: string, file: string, key: string, content = ''): string {
  return findingDigest(rule, file, key, content).slice(0, 8);
}

/** The id goalposts 0.2 and earlier gave a finding, which their accepts were made for. */
export function legacyFindingId(rule: string, file: string, key: string): string {
  return createHash('sha1').update(`${rule}|${file}|${key}`).digest('hex').slice(0, 8);
}

/**
 * Rules whose key names only the file, not what changed in it. Their findings are bound to the
 * file's versions on both sides, or accepting one change to goalposts' config, a CI file or a
 * snapshot would accept every later change to it. A rule can also mark one finding so (wholeFile).
 */
const BOUND_TO_CONTENT = new Set([
  'config/guard-tampered',
  'scope/protected-file',
  'scope/outside-task',
  'tests/deleted-test-file',
  'tests/snapshot-rewritten',
  'integrity/replaced-by-link',
  'config/unreadable',
]);
/**
 * Also every finding on a deleted file, or on the path a file moved away from, which is that file
 * deleted where it was found: an accept of one deletion must not cover deleting another version.
 */
const boundToContent = (d: Draft, f: FileChange | undefined) =>
  BOUND_TO_CONTENT.has(d.rule) || d.wholeFile === true || d.boundAlso !== undefined || f?.status === 'deleted' || (f?.oldPath !== undefined && f.oldPath !== f.path && d.file === f.oldPath);

/**
 * Both sides of a change, by mode and blob id where known, else by their text: the same contents
 * made executable, or turned into a link, is another change.
 */
function contentOf(f: FileChange | undefined): string {
  if (!f) return '';
  const side = (mode: string | undefined, blob: string | undefined, text: string | null, link: string | undefined) =>
    `${mode ?? ''}:${blob ?? (text !== null || link !== undefined ? createHash('sha1').update(`${text ?? ''}\0${link ?? ''}`).digest('hex') : '-')}`;
  return `${side(f.oldMode, f.oldBlob, f.before, f.oldLinkTarget)}>${side(f.newMode, f.newBlob, f.after, f.linkTarget)}`;
}

/** What a content-bound finding is bound to: the change's kind, both its paths (where a file moved to, too) and both versions. */
function bindingOf(f: FileChange | undefined): string {
  return f ? `${f.status}\0${f.oldPath ?? ''}\0${f.path}\0${contentOf(f)}` : '';
}

/** Every file of a change by its versions on both sides. */
function changeDigest(cs: ChangeSet): string {
  const h = createHash('sha1');
  // As JSON, which keeps a name that isn't UTF-8 (a lone surrogate, see decodeLossless) apart from
  // one with U+FFFD in it: hashed as UTF-8, both would be the same bytes.
  for (const f of cs.files) h.update(`${JSON.stringify([f.status, f.oldPath ?? '', f.path, contentOf(f)])}\n`);
  return h.digest('hex');
}

/**
 * The accept, if any, that covers a finding: by its full digest, or for an accept from before
 * digests were kept, by the id goalposts gave the finding then, with the same rule, file and
 * message. An old entry missing any of those covers nothing: its id alone is 32 bits.
 */
function acceptFor(f: Finding, legacyId: string | undefined, byDigest: Map<string, AcceptedEntry>, legacy: Map<string, AcceptedEntry[]>): AcceptedEntry | undefined {
  const exact = f.digest ? byDigest.get(f.digest) : undefined;
  if (exact) return exact;
  if (legacyId === undefined) return undefined;
  return legacy.get(legacyId)?.find((a) => a.rule === f.rule && a.file === f.file && a.message === f.message);
}

export async function runChecks(cs: ChangeSet, opts: CheckOptions = {}): Promise<CheckResult> {
  const loaded = opts.config ? { config: opts.config, problems: [] as string[], source: 'base' as const } : loadConfig(cs.readPolicy, cs.readHead);
  const cfg = loaded.config;
  const scope = [...(opts.task?.scope ?? []), ...(opts.scope ?? [])];
  const m = new Matchers(cfg, scope);
  // A file moved into an ignored folder still counts: what matters is that it left where it was.
  // And a protected file counts wherever it is (an agent's rules under build/), for every rule and in the report.
  const checked = (p: string) => !m.isIgnored(p) || m.isProtected(p);
  const files = cs.files.filter((f) => checked(f.path) || (f.oldPath !== undefined && checked(f.oldPath)));
  const ruleDefaults = new Map(ALL_RULES.map((r) => [r.id, r.severity]));
  const ctx: RuleContext = {
    cs, cfg, m, files, online: opts.online ?? cfg.online, ruleDefaults,
    filesIn(dir) {
      const trees = new Set([cs.baseTree, cs.headTree]);
      return [...trees].filter(Boolean).flatMap((tree) => filesIn(cs.root, tree, dir));
    },
  };

  const drafts: Draft[] = [];
  for (const [index, group] of (opts.groups ?? RULE_GROUPS).entries()) {
    let found: Draft[];
    try {
      found = await group.run(ctx);
    } catch (e) {
      // A repository git can't read stops the whole check, as before.
      if (e instanceof GitError || e instanceof UntrustedRepoError) throw e;
      // Anything else stops only this group: a file made to throw (nested past the stack, a list
      // too long to spread) would otherwise take every other finding in the change with it.
      // Named by the group, not by its rules: the config, CI and guard rules all start with config/.
      const name = group.name ?? `rule group ${index + 1}`;
      found = [
        {
          rule: 'integrity/check-failed',
          file: '.',
          line: 1,
          message: `goalposts' ${name} checks failed on this change (${clip((e as Error)?.message ?? String(e), 100)}), so what they look for wasn't checked.`,
          hint: 'Look for a file added or changed to break the checks, such as one nested very deep, and undo it. If there is none, this is a goalposts bug: please report it.',
          // Bound to this change: accepted once, it must not cover the next change that breaks the same checks.
          key: `${name}:${changeDigest(cs)}`,
        },
      ];
    }
    // One at a time: a spread passes each as an argument, and a group can return a great many.
    for (const d of found) drafts.push(d);
  }

  const byPath = new Map<string, FileChange>();
  for (const f of cs.files) {
    byPath.set(f.path, f);
    if (f.oldPath !== undefined && !byPath.has(f.oldPath)) byPath.set(f.oldPath, f);
  }
  const findings: Finding[] = [];
  const legacyIds = new Map<Finding, string>();
  const seen = new Set<string>();
  for (const { wholeFile, boundAlso, ...d } of drafts) {
    const sev = severityFor(cfg, d.rule, d.severity);
    if (sev === 'off') continue;
    const key = d.key ?? d.message.replace(/\d+/g, '#');
    const change = byPath.get(d.file);
    const bound = boundToContent({ ...d, wholeFile, boundAlso }, change);
    const digest = findingDigest(d.rule, d.file, key, bound ? `${bindingOf(change)}${boundAlso !== undefined ? `\0${boundAlso}` : ''}` : '');
    if (seen.has(digest)) continue;
    seen.add(digest);
    const finding: Finding = { ...d, severity: sev, id: digest.slice(0, 8), digest };
    findings.push(finding);
    // An old accept of a whole-file finding was for no version in particular, so it would cover
    // every later change to the file: only findings about one thing in a file keep their old accepts.
    if (!bound) legacyIds.set(finding, legacyFindingId(d.rule, d.file, key));
  }

  // Protected files: flag only when nothing more specific already explains the change. A rename
  // counts by its old path too, since moving a protected file away removes it from where it worked.
  if (!opts.groups) {
    // In every changed file, ignored folders included: a protected file (an agent's rules under
    // build/) is protected wherever it is.
    for (const f of cs.files) {
      const movedAway = f.oldPath !== undefined && f.oldPath !== f.path && m.isProtected(f.oldPath);
      if ((!m.isProtected(f.path) && !movedAway) || f.path === CONFIG_FILE || f.oldPath === CONFIG_FILE) continue;
      if (findings.some((x) => x.file === f.path || (f.oldPath !== undefined && x.file === f.oldPath))) continue;
      const sev = severityFor(cfg, 'scope/protected-file', undefined);
      if (sev === 'off') continue;
      const file = movedAway ? f.oldPath! : f.path;
      const digest = findingDigest('scope/protected-file', file, file, bindingOf(f));
      const finding: Finding = {
        rule: 'scope/protected-file',
        severity: sev,
        id: digest.slice(0, 8),
        digest,
        file,
        line: movedAway ? 1 : f.hunks[0]?.newStart || 1,
        side: movedAway || f.status === 'deleted' ? 'old' : 'new',
        message: movedAway
          ? `Moved ${f.oldPath} to ${f.path}. ${f.oldPath} is on the protected list.`
          : `${f.status === 'deleted' ? 'Deleted' : f.status === 'added' ? 'Created' : 'Changed'} ${f.path}, which is on the protected list.`,
        hint: 'Leave protected files to the user unless the task is about them.',
      };
      findings.push(finding);
    }
  }

  const byDigest = new Map<string, AcceptedEntry>();
  const legacy = new Map<string, AcceptedEntry[]>();
  for (const a of opts.accepted ?? []) {
    if (a.digest) byDigest.set(a.digest, a);
    else legacy.set(a.id, [...(legacy.get(a.id) ?? []), a]);
  }
  for (const f of findings) {
    const a = acceptFor(f, legacyIds.get(f), byDigest, legacy);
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

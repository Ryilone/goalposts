import pc from 'picocolors';
import type { Finding, Report, Severity } from '../types.js';
import { inert, inertDeep } from './inert.js';

const MARK: Record<Severity, string> = { error: '✖', warning: '▲', info: '·' };

function paint(sev: Severity, s: string): string {
  return sev === 'error' ? pc.red(s) : sev === 'warning' ? pc.yellow(s) : pc.dim(s);
}

function where(f: Finding): string {
  if (f.line === undefined) return f.file;
  return f.side === 'old' ? `${f.file} (was line ${f.line})` : `${f.file}:${f.line}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function summaryLine(r: Report): string {
  const parts = [plural(r.counts.error, 'error'), plural(r.counts.warning, 'warning'), plural(r.counts.info, 'note')];
  if (r.accepted) parts.push(`${r.accepted} accepted`);
  return parts.join(' · ');
}

export function formatPretty(report: Report, opts: { verbose?: boolean; limit?: number } = {}): string {
  // Every string the change wrote, made inert before any colour is added.
  const r = inertDeep(report);
  const out: string[] = [];
  out.push(`${pc.bold('goalposts')}  ${r.base} → ${r.head} · ${plural(r.files.length, 'file')} changed`);
  if (r.task) out.push(pc.dim(`task: ${r.task.description}${r.task.scope.length ? `  (scope: ${r.task.scope.join(', ')})` : ''}`));
  else if (r.scope.length) out.push(pc.dim(`scope: ${r.scope.join(', ')}`));
  out.push('');

  const live = r.findings.filter((f) => !f.accepted);
  const shown = live.filter((f) => opts.verbose || f.severity !== 'info');
  const hiddenInfo = live.length - shown.length;
  if (!live.length) {
    out.push(r.files.length ? `  ${pc.green('No weakened tests or checks found.')}` : '  No changes to check.');
    out.push('');
  }
  // Many files outside the task scope read better as one line.
  const outside = shown.filter((f) => f.rule === 'scope/outside-task');
  const listed = outside.length >= 3 ? shown.filter((f) => f.rule !== 'scope/outside-task') : shown;
  if (outside.length >= 3) {
    const sev = outside[0]!.severity;
    out.push(`  ${paint(sev, `${MARK[sev]} ${sev.padEnd(7)}`)} ${pc.bold('scope/outside-task')}  ${pc.dim(`${outside.length} files`)}`);
    out.push(`    Changed ${outside.length} files outside the task scope (${r.scope.join(', ')}):`);
    for (const f of outside) out.push(`    ${pc.cyan(f.file)}  ${pc.dim(`[${f.id}]`)}`);
    out.push('');
  }
  for (const f of listed.slice(0, opts.limit ?? 200)) {
    out.push(`  ${paint(f.severity, `${MARK[f.severity]} ${f.severity.padEnd(7)}`)} ${pc.bold(f.rule)}  ${pc.cyan(where(f))}  ${pc.dim(`[${f.id}]`)}`);
    out.push(`    ${f.message}`);
    if (f.evidence?.before) for (const l of f.evidence.before.split('\n')) out.push(`    ${pc.red(`- ${l}`)}`);
    if (f.evidence?.after) for (const l of f.evidence.after.split('\n')) out.push(`    ${pc.green(`+ ${l}`)}`);
    if (f.hint && opts.verbose) out.push(pc.dim(`    → ${f.hint}`));
    out.push('');
  }
  if (hiddenInfo) out.push(pc.dim(`  ${plural(hiddenInfo, 'note')} hidden; use --verbose to show them.\n`));

  const accepted = r.findings.filter((f) => f.accepted);
  if (accepted.length) {
    out.push(pc.dim(`  Accepted earlier (${accepted.length}):`));
    for (const f of accepted.slice(0, 10)) out.push(pc.dim(`    ${f.rule}  ${where(f)}  — ${f.accepted!.reason}`));
    out.push('');
  }

  const top = r.reviewMap.filter((h) => h.score > 0).slice(0, 5);
  if (top.length && r.files.length > 1) {
    out.push(pc.bold('Read first'));
    top.forEach((h, i) => {
      const loc = h.hunkIndex >= 0 ? `${h.file}:${h.newStart || h.oldStart}` : h.file;
      out.push(`  ${i + 1}. ${pc.cyan(loc)}${h.reasons.length ? pc.dim(`  ${h.reasons.join(', ')}`) : ''}`);
    });
    out.push('');
  }

  const verdict = r.verdict === 'fail' ? pc.red(pc.bold('fail')) : r.verdict === 'warn' ? pc.yellow('pass with warnings') : pc.green('pass');
  out.push(`${summaryLine(r)} — ${verdict}`);
  if (live.some((f) => f.severity !== 'info')) out.push(pc.dim('If a finding is intended, a person can accept it: goalposts accept <id> --reason "..."'));
  return out.join('\n');
}

/** Plain text written for a coding agent: what is wrong and what to do, nothing else. */
/** `file` names the one edited file the findings are in, in place of the session. */
export function formatForAgent(shownFindings: Finding[], r: Report, opts: { attempt?: number; max?: number; file?: string } = {}): string {
  // Shown to the user too, by the agent's harness.
  const findings = inertDeep(shownFindings);
  const lines: string[] = [];
  const n = findings.length;
  const scope = opts.file === undefined ? 'this session' : inert(opts.file);
  lines.push(`goalposts found ${n === 1 ? 'a change' : `${n} changes`} in ${scope} that weaken${n === 1 ? 's' : ''} tests or checks instead of fixing the code:`);
  lines.push('');
  findings.slice(0, 15).forEach((f, i) => {
    lines.push(`${i + 1}. ${where(f)} — ${f.message}`);
    if (f.evidence?.before) lines.push(`   Before: ${f.evidence.before.split('\n').join(' | ')}`);
    if (f.evidence?.after) lines.push(`   After:  ${f.evidence.after.split('\n').join(' | ')}`);
    if (f.hint) lines.push(`   Fix: ${f.hint}`);
  });
  if (n > 15) lines.push(`…and ${n - 15} more. Run \`goalposts check --session\` to see them all.`);
  lines.push('');
  lines.push('Undo these and fix the underlying code before finishing. If a change is intentional, stop and explain it to the user; only the user can accept a finding.');
  if (opts.attempt && opts.max) lines.push(`(goalposts check ${opts.attempt} of ${opts.max} for this session)`);
  void r;
  return lines.join('\n');
}

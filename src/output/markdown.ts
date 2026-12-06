import type { Finding, Report } from '../types.js';
import { summaryLine } from './text.js';

function esc(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function where(f: Finding): string {
  return f.line === undefined ? f.file : f.side === 'old' ? `${f.file} (was line ${f.line})` : `${f.file}:${f.line}`;
}

/** For a GitHub step summary or a PR comment. */
export function formatMarkdown(r: Report): string {
  const out: string[] = [];
  const verdict = r.verdict === 'fail' ? 'Fail' : r.verdict === 'warn' ? 'Pass with warnings' : 'Pass';
  out.push(`### goalposts: ${verdict}`);
  out.push('');
  out.push(`${r.base} → ${r.head} · ${r.files.length} files changed · ${summaryLine(r)}`);
  out.push('');
  const live = r.findings.filter((f) => !f.accepted);
  if (!live.length) {
    out.push('No weakened tests or checks found.');
    return out.join('\n');
  }
  out.push('| | Rule | Where | What happened |');
  out.push('| --- | --- | --- | --- |');
  for (const f of live) {
    const mark = f.severity === 'error' ? 'Error' : f.severity === 'warning' ? 'Warning' : 'Note';
    out.push(`| ${mark} | \`${f.rule}\` | \`${esc(where(f))}\` | ${esc(f.message)} |`);
  }
  const withEvidence = live.filter((f) => f.evidence?.before || f.evidence?.after);
  if (withEvidence.length) {
    out.push('');
    out.push('<details><summary>Before and after</summary>');
    out.push('');
    for (const f of withEvidence.slice(0, 30)) {
      out.push(`**${esc(where(f))}** · \`${f.rule}\` · id \`${f.id}\``);
      out.push('```diff');
      if (f.evidence?.before) for (const l of f.evidence.before.split('\n')) out.push(`- ${l}`);
      if (f.evidence?.after) for (const l of f.evidence.after.split('\n')) out.push(`+ ${l}`);
      out.push('```');
    }
    out.push('</details>');
  }
  const top = r.reviewMap.filter((h) => h.score > 0).slice(0, 8);
  if (top.length) {
    out.push('');
    out.push('**Read first**');
    out.push('');
    top.forEach((h, i) => out.push(`${i + 1}. \`${h.hunkIndex >= 0 ? `${h.file}:${h.newStart || h.oldStart}` : h.file}\`${h.reasons.length ? ` — ${h.reasons.join(', ')}` : ''}`));
  }
  return out.join('\n');
}

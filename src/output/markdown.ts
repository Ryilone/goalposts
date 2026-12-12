import type { Finding, Report } from '../types.js';
import { inert } from './inert.js';
import { summaryLine } from './text.js';

/**
 * File names, test names and evidence come from the change being checked, so they are written as
 * inert text: a pull request must not be able to add headings, links or images to the summary.
 */
function esc(s: string): string {
  return inert(s.replace(/[\r\n]+/g, ' '))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_{}[\]()#+!~|-]/g, '\\$&')
    // GitHub links a bare URL or www. name and notifies an @name: a joiner keeps them plain text.
    .replace(/([a-z][a-z0-9+.-]*):\/\//gi, '$1:\u200d//')
    .replace(/\bwww\./gi, 'www\u200d.')
    .replace(/@/g, '@\u200d');
}

/** A code span that no backtick inside it can close. */
function code(s: string): string {
  const text = inert(s.replace(/[\r\n]+/g, ' ')).replace(/\|/g, '\\|');
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence} ${text} ${fence}`;
}

/** A fenced block that no line inside it can close. */
function fenced(lang: string, raw: string[]): string[] {
  const lines = raw.map(inert);
  const longest = Math.max(0, ...lines.flatMap((l) => l.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [`${fence}${lang}`, ...lines, fence];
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
  out.push(`${esc(r.base)} → ${esc(r.head)} · ${r.files.length} files changed · ${summaryLine(r)}`);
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
    out.push(`| ${mark} | ${code(f.rule)} | ${code(where(f))} | ${esc(f.message)} |`);
  }
  const withEvidence = live.filter((f) => f.evidence?.before || f.evidence?.after);
  if (withEvidence.length) {
    out.push('');
    out.push('<details><summary>Before and after</summary>');
    out.push('');
    for (const f of withEvidence.slice(0, 30)) {
      out.push(`**${esc(where(f))}** · ${code(f.rule)} · id ${code(f.id)}`);
      const lines = [...(f.evidence?.before?.split('\n').map((l) => `- ${l}`) ?? []), ...(f.evidence?.after?.split('\n').map((l) => `+ ${l}`) ?? [])];
      out.push(...fenced('diff', lines));
    }
    out.push('</details>');
  }
  const top = r.reviewMap.filter((h) => h.score > 0).slice(0, 8);
  if (top.length) {
    out.push('');
    out.push('**Read first**');
    out.push('');
    top.forEach((h, i) => out.push(`${i + 1}. ${code(h.hunkIndex >= 0 ? `${h.file}:${h.newStart || h.oldStart}` : h.file)}${h.reasons.length ? ` — ${esc(h.reasons.join(', '))}` : ''}`));
  }
  return out.join('\n');
}

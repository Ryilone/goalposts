import type { Finding, Report } from '../types.js';
import { maxOf } from '../rules/types.js';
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
    // Breaking the :// itself, which a scan finds in one pass; matching the scheme too took time
    // that grew with the square of a long run of letters.
    .replace(/:\/\//g, ':\u200d//')
    .replace(/\bwww\./gi, 'www\u200d.')
    .replace(/@/g, '@\u200d');
}

/** The longest run of backticks in `s`, counted in one pass. */
function longestRun(s: string): number {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    run = s.charCodeAt(i) === 96 ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

/** Evidence lines shown per side, in a summary GitHub caps at 1 MiB. */
const EVIDENCE_LINES = 40;

/** A code span that no backtick inside it can close. */
function code(s: string): string {
  const text = inert(s.replace(/[\r\n]+/g, ' ')).replace(/\|/g, '\\|');
  const fence = '`'.repeat(longestRun(text) + 1);
  return `${fence} ${text} ${fence}`;
}

/** A fenced block that no line inside it can close. */
function fenced(lang: string, raw: string[]): string[] {
  const lines = raw.map(inert);
  const fence = '`'.repeat(Math.max(3, maxOf(lines.map(longestRun), 0) + 1));
  return [`${fence}${lang}`].concat(lines, [fence]);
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
      const side = (text: string | undefined, mark: string) => {
        const all = text?.split('\n') ?? [];
        const shown = all.slice(0, EVIDENCE_LINES).map((l) => `${mark} ${l}`);
        return all.length > EVIDENCE_LINES ? shown.concat(`${mark} … ${all.length - EVIDENCE_LINES} more lines`) : shown;
      };
      // One line at a time: spread into push, a long evidence block overflows the call stack.
      for (const line of fenced('diff', side(f.evidence?.before, '-').concat(side(f.evidence?.after, '+')))) out.push(line);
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

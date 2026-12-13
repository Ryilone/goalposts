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
/** Characters kept of one evidence line, a message or a location. */
const MAX_LINE = 500;
/**
 * Bytes of the whole summary: GitHub skips a step summary over 1 MiB rather than cut it. Findings
 * and evidence go in while they fit, with room kept for the lines that close the summary.
 */
const MAX_BYTES = 1000 * 1024;
const RESERVE = 16 * 1024;

function clipped(s: string, max = MAX_LINE): string {
  return s.length > max ? `${s.slice(0, max)} … (${(s.length - max).toLocaleString('en-US')} more characters)` : s;
}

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
  let used = 0;
  /** Adds the lines if they fit within the budget (less what is kept back), counting them. */
  const fits = (lines: string[], keep = RESERVE): boolean => {
    const n = lines.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, 0);
    if (used + n > MAX_BYTES - keep) return false;
    used += n;
    for (const l of lines) out.push(l);
    return true;
  };
  const verdict = r.verdict === 'fail' ? 'Fail' : r.verdict === 'warn' ? 'Pass with warnings' : 'Pass';
  out.push(`### goalposts: ${verdict}`);
  out.push('');
  // Labels are clipped too: everything outside the budget below is short, and the reserve covers it.
  out.push(`${esc(clipped(r.base, 200))} → ${esc(clipped(r.head, 200))} · ${r.files.length} files changed · ${summaryLine(r)}`);
  out.push('');
  const live = r.findings.filter((f) => !f.accepted);
  if (!live.length) {
    out.push('No weakened tests or checks found.');
    return out.join('\n');
  }
  used = out.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, 0);
  fits(['| | Rule | Where | What happened |', '| --- | --- | --- | --- |']);
  let rows = 0;
  for (const f of live) {
    const mark = f.severity === 'error' ? 'Error' : f.severity === 'warning' ? 'Warning' : 'Note';
    if (!fits([`| ${mark} | ${code(clipped(f.rule, 100))} | ${code(clipped(where(f)))} | ${esc(clipped(f.message, 2 * MAX_LINE))} |`])) break;
    rows++;
  }
  const withEvidence = live.slice(0, rows).filter((f) => f.evidence?.before || f.evidence?.after);
  if (withEvidence.length && fits(['', '<details><summary>Before and after</summary>', ''])) {
    for (const f of withEvidence.slice(0, 30)) {
      const side = (text: string | undefined, mark: string) => {
        const all = text?.split('\n') ?? [];
        const shown = all.slice(0, EVIDENCE_LINES).map((l) => `${mark} ${clipped(l)}`);
        return all.length > EVIDENCE_LINES ? shown.concat(`${mark} … ${all.length - EVIDENCE_LINES} more lines`) : shown;
      };
      const block = [`**${esc(clipped(where(f)))}** · ${code(f.rule)} · id ${code(f.id)}`, ...fenced('diff', side(f.evidence?.before, '-').concat(side(f.evidence?.after, '+')))];
      if (!fits(block)) break;
    }
    out.push('</details>');
  }
  if (rows < live.length) {
    out.push('');
    out.push(`${live.length - rows} more ${live.length - rows === 1 ? 'finding' : 'findings'} not shown: a summary is limited to 1 MiB. Run \`goalposts check\` for all of them.`);
  }
  const top = r.reviewMap.filter((h) => h.score > 0).slice(0, 8);
  if (top.length) {
    out.push('');
    out.push('**Read first**');
    out.push('');
    top.forEach((h, i) => out.push(`${i + 1}. ${code(clipped(h.hunkIndex >= 0 ? `${h.file}:${h.newStart || h.oldStart}` : h.file))}${h.reasons.length ? ` — ${esc(clipped(h.reasons.join(', ')))}` : ''}`));
  }
  return out.join('\n');
}

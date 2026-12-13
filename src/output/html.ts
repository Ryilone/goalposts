import { createHash } from 'node:crypto';
import type { HistoryEntry } from '../store.js';
import type { FileChange, Finding, HunkRisk, Report, Severity } from '../types.js';
import { maxOf } from '../rules/types.js';
import { inert } from './inert.js';

/**
 * Text for the page, made inert first as for a terminal: control and bidi characters would reorder
 * what is shown, and a byte of a name that isn't UTF-8, written as UTF-8, would show as U+FFFD,
 * like a real U+FFFD in a name beside it.
 */
const esc = (s: string) => inert(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const SEV_LABEL: Record<Severity, string> = { error: 'Error', warning: 'Warning', info: 'Note' };
const MAX_HUNK_LINES = 80;

/**
 * A file's id in the page: readable, and unique by a hash of the path, since a-b.ts and a/b.ts read
 * the same once cleaned. Hashed as JSON, which keeps a byte that isn't UTF-8 (a lone surrogate) apart
 * from U+FFFD. The whole hash: the agent names the files, and a few hex digits can be made to match.
 */
function anchor(file: string): string {
  const hash = createHash('sha1').update(JSON.stringify(file)).digest('hex');
  return `f-${file.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}-${hash}`;
}

/**
 * Where a finding's file is shown: under its own path, or, for a file reported by the path it was
 * moved from, under the path it moved to.
 */
function placeOf(r: Report): (file: string) => string {
  const shown = new Set(r.files.map((f) => f.path));
  const moved = new Map(r.files.filter((f) => f.oldPath !== undefined).map((f) => [f.oldPath!, f.path]));
  return (file) => (shown.has(file) ? file : (moved.get(file) ?? file));
}

function where(f: Finding): string {
  if (f.line === undefined) return f.file;
  return f.side === 'old' ? `${f.file}, was line ${f.line}` : `${f.file}:${f.line}`;
}

function when(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** The signature: how far a check slid down its scale. */
function meter(levels: NonNullable<Finding['levels']>): string {
  const { scale, before, after } = levels;
  const steps = [...scale].reverse(); // strongest first, reading left to right
  const pos = (i: number) => scale.length - 1 - i;
  const cells = steps
    .map((label, i) => {
      const idx = pos(i);
      const cls = idx === before ? 'was' : idx === after ? 'now' : '';
      return `<span class="m-step ${cls}"><span class="m-tick"></span><span class="m-label">${esc(label)}</span></span>`;
    })
    .join('');
  return `<div class="meter" aria-label="Changed from ${esc(scale[before] ?? '')} to ${esc(scale[after] ?? '')}">${cells}</div>`;
}

function evidence(f: Finding): string {
  if (!f.evidence?.before && !f.evidence?.after) return '';
  const lines: string[] = [];
  for (const l of f.evidence.before?.split('\n') ?? []) lines.push(`<div class="ev del"><span class="sign">−</span><code>${esc(l)}</code></div>`);
  for (const l of f.evidence.after?.split('\n') ?? []) lines.push(`<div class="ev add"><span class="sign">+</span><code>${esc(l)}</code></div>`);
  return `<div class="evidence">${lines.join('')}</div>`;
}

function findingCard(f: Finding, place: (file: string) => string): string {
  const accepted = f.accepted ? `<p class="accepted">Accepted ${esc(when(f.accepted.at))}: ${esc(f.accepted.reason)}</p>` : '';
  return `<article class="finding sev-${f.severity}${f.accepted ? ' is-accepted' : ''}" data-sev="${f.accepted ? 'accepted' : f.severity}" id="finding-${f.digest ?? f.id}">
  <div class="f-head">
    <span class="sev-dot" aria-hidden="true"></span><span class="sev-label">${SEV_LABEL[f.severity]}</span>
    <span class="rule">${esc(f.rule)}</span>
    <a class="loc" href="#${anchor(place(f.file))}">${esc(where(f))}</a>
    <button class="id" type="button" data-copy="goalposts accept ${f.id} --reason &quot;&quot;" title="Copy the accept command">${f.id}</button>
  </div>
  <p class="msg">${esc(f.message)}</p>
  ${f.levels ? meter(f.levels) : ''}
  ${evidence(f)}
  ${f.hint ? `<p class="hint">${esc(f.hint)}</p>` : ''}
  ${accepted}
</article>`;
}

/** Files changed outside the task scope read better as one card than as one card each. */
function scopeCard(fs: Finding[], scope: string[], place: (file: string) => string): string {
  const sev = fs[0]!.severity;
  const rows = fs
    .map((f) => `<li id="finding-${f.digest ?? f.id}"><a class="loc" href="#${anchor(place(f.file))}">${esc(f.file)}</a><button class="id" type="button" data-copy="goalposts accept ${f.id} --reason &quot;&quot;" title="Copy the accept command">${f.id}</button></li>`)
    .join('');
  return `<article class="finding sev-${sev}" data-sev="${sev}">
  <div class="f-head">
    <span class="sev-dot" aria-hidden="true"></span><span class="sev-label">${SEV_LABEL[sev]}</span>
    <span class="rule">scope/outside-task</span>
  </div>
  <p class="msg">Changed ${fs.length} files outside the task scope${scope.length ? ` ${scope.map((g) => `<code class="glob">${esc(g)}</code>`).join(' ')}` : ''}</p>
  <ul class="file-list">${rows}</ul>
  ${fs[0]!.hint ? `<p class="hint">${esc(fs[0]!.hint)}</p>` : ''}
</article>`;
}

function diffTable(file: FileChange, hunkIndex: number, findings: Finding[]): string {
  const h = file.hunks[hunkIndex];
  if (!h) return '';
  const byNew = new Map<number, Finding[]>();
  const byOld = new Map<number, Finding[]>();
  for (const f of findings) {
    if (f.line === undefined || f.rule.startsWith('scope/')) continue;
    const m = f.side === 'old' ? byOld : byNew;
    m.set(f.line, [...(m.get(f.line) ?? []), f]);
  }
  const placed = new Set<string>();
  const rows: string[] = [];
  const shown = h.lines.slice(0, MAX_HUNK_LINES);
  for (const l of shown) {
    const cls = l.kind === 'add' ? 'add' : l.kind === 'del' ? 'del' : 'ctx';
    const sign = l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : '';
    rows.push(`<tr class="${cls}"><td class="ln">${l.oldNo ?? ''}</td><td class="ln">${l.newNo ?? ''}</td><td class="sg">${sign}</td><td class="code"><code>${esc(l.text) || ' '}</code></td></tr>`);
    const here = [...((l.newNo !== undefined && l.kind !== 'del' ? byNew.get(l.newNo) : undefined) ?? []), ...((l.oldNo !== undefined && l.kind === 'del' ? byOld.get(l.oldNo) : undefined) ?? [])];
    for (const f of here) {
      if (placed.has(f.digest ?? f.id)) continue;
      placed.add(f.digest ?? f.id);
      rows.push(`<tr class="note sev-${f.severity}"><td colspan="3"></td><td><a href="#finding-${f.digest ?? f.id}"><span class="sev-dot" aria-hidden="true"></span>${esc(f.message)}</a></td></tr>`);
    }
  }
  if (h.lines.length > shown.length) rows.push(`<tr class="more"><td colspan="3"></td><td>${plural(h.lines.length - shown.length, 'more line')} in this hunk</td></tr>`);
  const unplaced = findings.filter((f) => !placed.has(f.digest ?? f.id));
  const notes = unplaced.map((f) => `<li class="sev-${f.severity}"><a href="#finding-${f.digest ?? f.id}"><span class="sev-dot" aria-hidden="true"></span>${esc(f.message)}</a></li>`).join('');
  return `${notes ? `<ul class="hunk-notes">${notes}</ul>` : ''}<div class="diff-wrap"><table class="diff">${rows.join('')}</table></div>`;
}

function reviewMap(r: Report, files: FileChange[]): string {
  const byPath = new Map(files.map((f) => [f.path, f]));
  // By digest: two findings can share the 8 characters shown.
  const findingByDigest = new Map(r.findings.map((f) => [f.digest ?? f.id, f]));
  const ranked = r.reviewMap.filter((h) => h.score > 0);
  if (!ranked.length) return '';
  const max = maxOf(ranked.map((h) => h.score));
  const seenFile = new Set<string>();
  const items = ranked.map((h: HunkRisk, i) => {
    const file = byPath.get(h.file);
    const fs = (h.findings ?? h.findingIds).map((d) => findingByDigest.get(d)).filter((x): x is Finding => Boolean(x));
    const id = seenFile.has(h.file) ? '' : ` id="${anchor(h.file)}"`;
    seenFile.add(h.file);
    const top = fs.reduce<Severity | null>((acc, f) => (acc === 'error' || f.severity === 'error' ? 'error' : acc === 'warning' || f.severity === 'warning' ? 'warning' : 'info'), null);
    const loc = h.hunkIndex >= 0 ? `line ${h.newStart || h.oldStart}` : file?.status === 'deleted' ? 'deleted' : 'whole file';
    const body = file && h.hunkIndex >= 0 ? diffTable(file, h.hunkIndex, fs) : fs.length ? `<ul class="hunk-notes">${fs.map((f) => `<li class="sev-${f.severity}"><a href="#finding-${f.digest ?? f.id}"><span class="sev-dot" aria-hidden="true"></span>${esc(f.message)}</a></li>`).join('')}</ul>` : '';
    return `<details class="hunk"${id}${i < 6 ? ' open' : ''}>
  <summary>
    <span class="rank">${i + 1}</span>
    <span class="h-path"><span class="h-file">${esc(h.file)}</span><span class="h-loc">${esc(loc)}${h.header ? ` · ${esc(h.header)}` : ''}</span></span>
    <span class="h-why">${top ? `<span class="sev-dot ${`sev-${top}`}" aria-hidden="true"></span>` : ''}${esc(h.reasons.join(' · ') || 'changed')}</span>
    <span class="bar" aria-hidden="true"><span style="width:${Math.max(6, Math.round((h.score / max) * 100))}%"></span></span>
  </summary>
  ${body}
</details>`;
  });
  return `<section class="block" aria-labelledby="map-title">
  <div class="block-head"><div><h2 id="map-title">Review map</h2><p class="lede">Every changed hunk, riskiest first</p></div></div>
  ${items.join('\n')}
</section>`;
}

function historyBlock(history: HistoryEntry[]): string {
  if (history.length < 2) return '';
  const failed = history.filter((e) => e.verdict === 'fail').length;
  const blocked = history.filter((e) => e.blocked).length;
  const rules = new Map<string, number>();
  for (const e of history) for (const [k, n] of Object.entries(e.rules)) rules.set(k, (rules.get(k) ?? 0) + n);
  const top = [...rules.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const max = Math.max(1, ...top.map(([, n]) => n));
  return `<section class="block" aria-labelledby="hist-title">
  <div class="block-head"><div><h2 id="hist-title">Last 30 days</h2><p class="lede">${plural(history.length, 'check')}, ${failed} failed${blocked ? `, ${blocked} agent ${blocked === 1 ? 'stop' : 'stops'} sent back` : ''}</p></div></div>
  ${top.length ? `<ol class="ranked">${top.map(([k, n]) => `<li><span class="r-name">${esc(k)}</span><span class="r-bar"><span style="width:${Math.round((n / max) * 100)}%"></span></span><span class="r-n">${n}</span></li>`).join('')}</ol>` : '<p class="lede">Nothing caught in this period.</p>'}
</section>`;
}

function headline(r: Report): string {
  if (!r.files.length) return 'No changes to check';
  const live = r.findings.filter((f) => !f.accepted);
  const errors = live.filter((f) => f.severity === 'error').length;
  const warnings = live.filter((f) => f.severity === 'warning').length;
  if (errors) return `${errors} ${errors === 1 ? 'change weakens' : 'changes weaken'} tests or checks`;
  if (warnings) return `${plural(warnings, 'change')} to look at`;
  return 'No tests or checks were weakened';
}

function sidebar(r: Report, place: (file: string) => string): string {
  const sevByFile = new Map<string, Severity>();
  for (const f of r.findings) {
    if (f.accepted) continue;
    const at = place(f.file);
    const cur = sevByFile.get(at);
    if (!cur || (f.severity === 'error') || (f.severity === 'warning' && cur === 'info')) sevByFile.set(at, f.severity);
  }
  const rows = [...r.files]
    .sort((a, b) => {
      const rank = (p: string) => ({ error: 0, warning: 1, info: 2 })[sevByFile.get(p) ?? 'info'] + (sevByFile.has(p) ? 0 : 3);
      return rank(a.path) - rank(b.path) || a.path.localeCompare(b.path);
    })
    .map((f) => {
      const sev = sevByFile.get(f.path);
      const slash = f.path.lastIndexOf('/');
      const dir = slash >= 0 ? f.path.slice(0, slash + 1) : '';
      const name = f.path.slice(slash + 1);
      return `<a class="file" href="#${anchor(f.path)}" title="${esc(f.path)}"><span class="sev-dot ${sev ? `sev-${sev}` : 'sev-none'}" aria-hidden="true"></span><span class="f-name"><span class="f-base">${esc(name)}</span>${dir ? `<span class="f-dir">${esc(dir)}</span>` : ''}</span><span class="f-delta">${f.status === 'added' ? 'new' : f.status === 'deleted' ? 'deleted' : `+${f.additions} −${f.deletions}`}</span></a>`;
    })
    .join('');
  return `<aside class="side">
  <div class="brand"><svg class="mark" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 17V4h12v13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.5 17h4M13.5 17h4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg><span>goalposts</span></div>
  <div class="side-label">Files <span class="count">${r.files.length}</span></div>
  <nav class="files">${rows || '<p class="empty-side">No files changed</p>'}</nav>
</aside>`;
}

export function formatHtml(r: Report, history: HistoryEntry[] = [], files: FileChange[] = []): string {
  const live = r.findings.filter((f) => !f.accepted);
  const place = placeOf(r);
  const adds = r.files.reduce((s, f) => s + f.additions, 0);
  const dels = r.files.reduce((s, f) => s + f.deletions, 0);
  const verdictText = r.verdict === 'fail' ? 'Fails' : r.verdict === 'warn' ? 'Passes with warnings' : 'Passes';
  const blockNote = r.verdict === 'fail' ? 'An agent would be sent back to fix these before stopping.' : r.verdict === 'warn' ? 'Nothing blocks, but the warnings are worth a look.' : r.files.length ? 'Tests, assertions, lint, type and CI settings all held.' : '';
  const order: Array<Severity | 'accepted'> = ['error', 'warning', 'info', 'accepted'];
  const counts = { error: r.counts.error, warning: r.counts.warning, info: r.counts.info, accepted: r.accepted };
  const filterButtons = [`<button type="button" class="chip is-on" data-filter="all">All <span>${r.findings.length}</span></button>`, ...order.filter((s) => counts[s] > 0).map((s) => `<button type="button" class="chip" data-filter="${s}">${s === 'accepted' ? 'Accepted' : s === 'info' ? 'Notes' : `${SEV_LABEL[s as Severity]}s`} <span>${counts[s]}</span></button>`)].join('');
  const outside = live.filter((f) => f.rule === 'scope/outside-task');
  const grouped = outside.length >= 3;
  const cards: string[] = [];
  for (const f of live) {
    if (grouped && f.rule === 'scope/outside-task') {
      if (f === outside[0]) cards.push(scopeCard(outside, r.scope, place));
      continue;
    }
    cards.push(findingCard(f, place));
  }
  for (const f of r.findings.filter((x) => x.accepted)) cards.push(findingCard(f, place));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="goalposts ${esc(r.tool.version)}">
<title>goalposts · ${esc(headline(r))}</title>
<style>${CSS}</style>
</head>
<body>
<div class="shell">
${sidebar(r, place)}
<main class="main">
  <header class="top">
    <span class="range"><span>${esc(r.base)}</span><span class="arrow" aria-hidden="true">→</span><span>${esc(r.head)}</span></span>
    <span class="when">${esc(when(r.createdAt))}</span>
  </header>

  <section class="verdict verdict-${r.verdict}">
    <p class="v-label"><span class="sev-dot" aria-hidden="true"></span>${verdictText}</p>
    <h1>${esc(headline(r))}</h1>
    ${blockNote ? `<p class="lede">${esc(blockNote)}</p>` : ''}
    ${r.task ? `<p class="task">Task: ${esc(r.task.description)}${r.task.scope.length ? ` · scope ${r.task.scope.map((s) => `<code>${esc(s)}</code>`).join(' ')}` : ''}</p>` : r.scope.length ? `<p class="task">Scope ${r.scope.map((s) => `<code>${esc(s)}</code>`).join(' ')}</p>` : ''}
    <dl class="stats">
      <div class="stat${r.counts.error ? ' has-error' : ''}"><dt>Errors</dt><dd>${r.counts.error}</dd></div>
      <div class="stat${r.counts.warning ? ' has-warning' : ''}"><dt>Warnings</dt><dd>${r.counts.warning}</dd></div>
      <div class="stat"><dt>Notes</dt><dd>${r.counts.info}</dd></div>
      <div class="stat"><dt>Files changed</dt><dd>${r.files.length}<span class="delta"><span class="plus">+${adds}</span> <span class="minus">−${dels}</span></span></dd></div>
    </dl>
  </section>

  ${r.findings.length ? `<section class="block" aria-labelledby="findings-title">
    <div class="block-head"><h2 id="findings-title">Findings</h2><div class="chips" role="group" aria-label="Filter findings">${filterButtons}</div></div>
    <div class="findings">${cards.join('\n')}</div>
  </section>` : ''}

  ${reviewMap(r, files)}

  ${historyBlock(history)}

  <footer class="foot">
    <span>goalposts ${esc(r.tool.version)}</span>
    <span>A person can accept a reviewed finding with <code>goalposts accept &lt;id&gt; --reason "…"</code>. Click an id to copy the command.</span>
  </footer>
</main>
</div>
<div class="toast" role="status" aria-live="polite"></div>
<script>${JS}</script>
</body>
</html>
`;
}

const CSS = `
:root{
  --bg:#fafafa;--card:#ffffff;--raised:#f4f4f5;--side:#f4f4f5;
  --line:rgba(23,23,23,.08);--line-strong:rgba(23,23,23,.14);
  --text:#171717;--text-2:#525252;--text-3:#737373;
  --accent:#2f5bd3;
  --err:#dc2626;--err-bg:rgba(220,38,38,.07);
  --warn:#b45309;--warn-bg:rgba(217,119,6,.09);
  --info:#737373;
  --add-bg:rgba(22,163,74,.08);--add-text:#15803d;--del-bg:rgba(220,38,38,.07);--del-text:#b91c1c;
  --mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;
  --sans:ui-sans-serif,-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;
  --ease:cubic-bezier(.22,1,.36,1);
  color-scheme:light dark;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#141415;--card:#19191b;--raised:#232325;--side:#0f0f10;
  --line:rgba(237,237,237,.08);--line-strong:rgba(237,237,237,.14);
  --text:#ededed;--text-2:#a1a1a6;--text-3:#85858b;
  --accent:#7aa2ff;
  --err:#e5484d;--err-bg:rgba(229,72,77,.10);
  --warn:#e2a336;--warn-bg:rgba(226,163,54,.10);
  --info:#85858b;
  --add-bg:rgba(76,195,138,.09);--add-text:#4cc38a;--del-bg:rgba(229,72,77,.09);--del-text:#f2777b;
}}
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--text);font:400 14px/20px var(--sans);-webkit-font-smoothing:antialiased}
code{font-family:var(--mono);font-size:12px}
a{color:inherit;text-decoration:none}
button{font:inherit;color:inherit}
.shell{display:grid;grid-template-columns:264px minmax(0,1fr);min-height:100vh}

.side{position:sticky;top:0;height:100vh;overflow:auto;background:var(--side);border-right:1px solid var(--line);padding:20px 12px}
.brand{display:flex;align-items:center;gap:8px;height:32px;padding:0 8px;font-weight:500;font-size:16px}
.mark{width:20px;height:20px;color:var(--text)}
.side-label{display:flex;justify-content:space-between;margin:24px 8px 8px;color:var(--text-3);font-size:12px;line-height:16px}
.count{font-family:var(--mono);font-variant-numeric:tabular-nums}
.files{display:flex;flex-direction:column;gap:2px}
.file{display:grid;grid-template-columns:16px minmax(0,1fr) auto;align-items:center;gap:8px;min-height:36px;padding:6px 8px;border-radius:8px;transition:background-color .15s var(--ease)}
.file:hover{background:var(--raised)}
.f-name{display:flex;flex-direction:column;min-width:0}
.f-base{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.f-dir{color:var(--text-3);font-size:12px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.f-delta{font-family:var(--mono);font-size:12px;color:var(--text-3);font-variant-numeric:tabular-nums}
.empty-side{color:var(--text-3);padding:0 8px}

.sev-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--info);flex:none}
.sev-error .sev-dot,.sev-dot.sev-error{background:var(--err)}
.sev-warning .sev-dot,.sev-dot.sev-warning{background:var(--warn)}
.sev-info .sev-dot,.sev-dot.sev-info{background:var(--info)}
.sev-dot.sev-none{background:transparent;box-shadow:inset 0 0 0 1px var(--line-strong)}
.file .sev-dot{justify-self:center}

.main{min-width:0;max-width:1200px;padding:0 40px 64px}
.top{display:flex;justify-content:space-between;align-items:center;gap:16px;height:56px;border-bottom:1px solid var(--line);color:var(--text-2);font-size:13px}
.range{display:flex;gap:8px;align-items:center;font-family:var(--mono);font-size:12px;min-width:0;overflow:hidden;white-space:nowrap}
.arrow{color:var(--text-3)}
.when{color:var(--text-3);white-space:nowrap}

.verdict{padding:40px 0 0}
.v-label{display:flex;align-items:center;gap:8px;margin:0 0 12px;color:var(--text-2);font-size:13px}
.verdict-fail .v-label .sev-dot{background:var(--err)}
.verdict-warn .v-label .sev-dot{background:var(--warn)}
.verdict-pass .v-label .sev-dot{background:var(--add-text)}
h1{margin:0;font-size:32px;line-height:1.15;font-weight:500;letter-spacing:-.01em}
.lede{margin:8px 0 0;color:var(--text-2);max-width:40rem}
.task{margin:12px 0 0;color:var(--text-2);font-size:13px}
.task code{background:var(--raised);border:1px solid var(--line);border-radius:4px;padding:1px 4px}
.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:32px 0 0}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 20px;margin:0}
.stat dt{color:var(--text-2);font-size:13px}
.stat dd{margin:8px 0 0;font-size:28px;line-height:1;font-weight:500;font-variant-numeric:tabular-nums;display:flex;align-items:baseline;gap:12px}
.stat.has-error dd{color:var(--err)}
.stat.has-warning dd{color:var(--warn)}
.delta{font-family:var(--mono);font-size:12px;font-weight:400}
.plus{color:var(--add-text)}.minus{color:var(--del-text)}

.block{padding-top:40px}
.block-head{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;margin-bottom:16px}
.block-head .lede{margin:4px 0 0}
h2{margin:0;font-size:18px;line-height:24px;font-weight:500}
.chips{display:flex;gap:4px;flex-wrap:wrap}
.chip{height:28px;padding:0 10px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--text-2);font-size:13px;cursor:pointer;transition:background-color .15s var(--ease),color .15s var(--ease),border-color .15s var(--ease)}
.chip span{font-family:var(--mono);font-size:12px;color:var(--text-3);margin-left:4px}
.chip:hover{background:var(--raised)}
.chip.is-on{background:var(--text);color:var(--bg);border-color:var(--text)}
.chip.is-on span{color:inherit;opacity:.7}
.chip:focus-visible,.id:focus-visible,.hunk summary:focus-visible,.file:focus-visible{outline:2px solid var(--accent);outline-offset:2px}

.findings{display:flex;flex-direction:column;gap:12px}
.finding{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 20px}
.finding.is-accepted{opacity:.6}
.finding[hidden]{display:none}
.f-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}
.sev-label{color:var(--text-2)}
.sev-error .sev-label{color:var(--err)}
.sev-warning .sev-label{color:var(--warn)}
.rule{font-family:var(--mono);font-size:12px;color:var(--text-2)}
.loc{font-family:var(--mono);font-size:12px;color:var(--text-2);margin-left:auto;transition:color .15s var(--ease)}
.loc:hover{color:var(--text);text-decoration:underline}
.glob{background:var(--raised);border:1px solid var(--line);border-radius:4px;padding:1px 4px}
.file-list{list-style:none;margin:12px 0 0;padding:0;border:1px solid var(--line);border-radius:8px}
.file-list li{display:flex;align-items:center;gap:12px;min-height:36px;padding:0 12px}
.file-list li + li{border-top:1px solid var(--line)}
.file-list .loc{margin-left:0;margin-right:auto}
.id{font-family:var(--mono);font-size:12px;color:var(--text-3);background:var(--raised);border:1px solid var(--line);border-radius:4px;height:22px;padding:0 6px;cursor:pointer;transition:color .15s var(--ease)}
.id:hover{color:var(--text)}
.msg{margin:8px 0 0;font-size:15px;line-height:22px}
.hint{margin:12px 0 0;color:var(--text-2);font-size:13px}
.accepted{margin:12px 0 0;color:var(--text-3);font-size:13px}

.evidence{margin-top:12px;border:1px solid var(--line);border-radius:8px;overflow:hidden}
.ev{display:grid;grid-template-columns:24px minmax(0,1fr);align-items:baseline;padding:6px 12px 6px 0}
.ev code{white-space:pre-wrap;word-break:break-word;line-height:18px}
.ev .sign{text-align:center;font-family:var(--mono);font-size:12px}
.ev.del{background:var(--del-bg)}
.ev.del .sign,.ev.del code{color:var(--del-text)}
.ev.del code{text-decoration:line-through;text-decoration-thickness:1px;text-decoration-color:color-mix(in srgb,var(--del-text) 45%,transparent)}
.ev.add{background:var(--add-bg)}
.ev.add .sign{color:var(--add-text)}
.ev + .ev{border-top:1px solid var(--line)}

.meter{display:inline-flex;margin-top:12px;border:1px solid var(--line);border-radius:6px;overflow:hidden;font-size:12px;line-height:16px}
.m-step{display:flex;align-items:center;gap:6px;padding:4px 10px;color:var(--text-3)}
.m-step + .m-step{border-left:1px solid var(--line)}
.m-tick{width:6px;height:6px;border-radius:50%;box-shadow:inset 0 0 0 1px var(--line-strong)}
.m-step.was{color:var(--text-2)}
.m-step.was .m-label{text-decoration:line-through;text-decoration-color:var(--text-3)}
.m-step.was .m-tick{box-shadow:inset 0 0 0 1.5px var(--text-2)}
.m-step.now{color:var(--err);background:var(--err-bg)}
.sev-warning .m-step.now{color:var(--warn);background:var(--warn-bg)}
.m-step.now .m-tick{background:currentColor;box-shadow:none}

.hunk{border:1px solid var(--line);border-radius:12px;background:var(--card);margin-bottom:8px;overflow:hidden}
.hunk summary{display:grid;grid-template-columns:28px minmax(0,1.3fr) minmax(0,1fr) 96px;align-items:center;gap:12px;min-height:52px;padding:8px 16px;cursor:pointer;list-style:none;transition:background-color .15s var(--ease)}
.hunk summary::-webkit-details-marker{display:none}
.hunk summary:hover{background:var(--raised)}
.rank{font-family:var(--mono);font-size:12px;color:var(--text-3);font-variant-numeric:tabular-nums}
.h-path{display:flex;flex-direction:column;min-width:0}
.h-file{font-family:var(--mono);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.h-loc{color:var(--text-3);font-size:12px;line-height:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.h-why{display:flex;align-items:center;gap:8px;color:var(--text-2);font-size:13px;min-width:0}
.bar{height:4px;border-radius:2px;background:var(--raised);overflow:hidden}
.bar span{display:block;height:100%;background:var(--text-3);border-radius:2px}
.hunk:first-of-type .bar span{background:var(--text)}
.hunk-notes{list-style:none;margin:0;padding:8px 16px;border-top:1px solid var(--line);display:flex;flex-direction:column;gap:4px;font-size:13px}
.hunk-notes a{display:flex;gap:8px;align-items:center;color:var(--text-2)}
.hunk-notes a:hover{color:var(--text)}
.diff-wrap{overflow-x:auto;border-top:1px solid var(--line)}
.diff{border-collapse:collapse;width:100%;font-family:var(--mono);font-size:12px;line-height:20px}
.diff td{padding:0 8px;vertical-align:top}
.diff .ln{width:1%;min-width:40px;text-align:right;color:var(--text-3);user-select:none;font-variant-numeric:tabular-nums}
.diff .sg{width:16px;text-align:center;color:var(--text-3);user-select:none;padding:0}
.diff .code code{white-space:pre;font-size:12px}
.diff tr.add{background:var(--add-bg)}
.diff tr.add .sg{color:var(--add-text)}
.diff tr.del{background:var(--del-bg)}
.diff tr.del .sg,.diff tr.del code{color:var(--del-text)}
.diff tr.note td{padding:6px 8px;font-family:var(--sans);font-size:13px;line-height:18px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);background:var(--card)}
.diff tr.note a{display:flex;gap:8px;align-items:center;color:var(--text)}
.diff tr.note a:hover{text-decoration:underline}
.diff tr.more td{color:var(--text-3);font-family:var(--sans);padding:6px 8px}

.ranked{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;max-width:640px}
.ranked li{display:grid;grid-template-columns:minmax(0,1fr) 160px 32px;gap:12px;align-items:center}
.r-name{font-family:var(--mono);font-size:12px;color:var(--text-2)}
.r-bar{height:4px;border-radius:2px;background:var(--raised);overflow:hidden}
.r-bar span{display:block;height:100%;background:var(--text-3)}
.ranked li:first-child .r-bar span{background:var(--text)}
.r-n{text-align:right;font-family:var(--mono);font-size:12px;font-variant-numeric:tabular-nums}

.foot{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-top:64px;padding-top:16px;border-top:1px solid var(--line);color:var(--text-3);font-size:12px}
.foot code{color:var(--text-2)}

.toast{position:fixed;left:50%;bottom:24px;transform:translate(-50%,8px);opacity:0;background:var(--text);color:var(--bg);padding:8px 12px;border-radius:8px;font-size:13px;pointer-events:none;transition:opacity .2s var(--ease),transform .2s var(--ease)}
.toast.is-on{opacity:1;transform:translate(-50%,0)}

@media (max-width:900px){
  .shell{grid-template-columns:1fr}
  .side{position:static;height:auto;border-right:0;border-bottom:1px solid var(--line)}
  .files{max-height:240px;overflow:auto}
  .main{padding:0 16px 48px}
  .stats{grid-template-columns:repeat(2,minmax(0,1fr))}
  .hunk summary{grid-template-columns:24px minmax(0,1fr) 64px}
  .h-why{display:none}
  h1{font-size:26px}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
@media print{.side,.chips,.toast{display:none}.shell{display:block}.hunk{break-inside:avoid}}
`;

const JS = `
(function(){
  var chips=[].slice.call(document.querySelectorAll('.chip'));
  var cards=[].slice.call(document.querySelectorAll('.finding'));
  chips.forEach(function(c){c.addEventListener('click',function(){
    var f=c.getAttribute('data-filter');
    chips.forEach(function(x){x.classList.toggle('is-on',x===c)});
    cards.forEach(function(card){card.hidden=!(f==='all'||card.getAttribute('data-sev')===f)});
  })});
  var toast=document.querySelector('.toast');var t;
  document.addEventListener('click',function(e){
    var b=e.target.closest&&e.target.closest('[data-copy]');
    if(!b)return;
    var text=b.getAttribute('data-copy');
    var done=function(){toast.textContent='Copied: '+text;toast.classList.add('is-on');clearTimeout(t);t=setTimeout(function(){toast.classList.remove('is-on')},1800)};
    if(navigator.clipboard){navigator.clipboard.writeText(text).then(done,done)}else{done()}
  });
  document.addEventListener('click',function(e){
    var a=e.target.closest&&e.target.closest('a[href^="#f-"]');
    if(!a)return;
    var el=document.getElementById(a.getAttribute('href').slice(1));
    if(el&&el.tagName==='DETAILS')el.open=true;
  });
})();
`;

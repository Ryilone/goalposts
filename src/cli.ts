#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import pc from 'picocolors';
import { ALL_RULES, runChecks } from './engine.js';
import { GitError, repoRoot } from './git.js';
import { runHook } from './hooks/index.js';
import { runInit } from './init.js';
import { formatHtml } from './output/html.js';
import { formatMarkdown } from './output/markdown.js';
import { formatSarif } from './output/sarif.js';
import { formatPretty, summaryLine } from './output/text.js';
import { resolveSelection, SelectionError } from './selection.js';
import { addAccepted, appendHistory, isReadOnlyError, loadAccepted, loadLastReport, loadTask, readHistory, saveLastReport, saveTask, UnsafePathError, writeOutput, writeUserFile } from './store.js';
import { SEVERITY_RANK, type FileChange, type Report } from './types.js';
import { VERSION } from './version.js';
import { inert } from './output/inert.js';

const HELP = `${pc.bold('goalposts')} ${VERSION}
Catches coding agents that make checks pass by weakening the checks.

${pc.bold('Usage')}
  goalposts check [options]        Check a change and print findings (exit 1 on failure)
  goalposts report [options]       Write an HTML review map of a change and open it
  goalposts init [--claude] [--cursor] [--codex] [--git-hook] [--github-action] [--agents-md] [--all]
                                   Add a config file and wire goalposts into your tools
  goalposts task "<what you're doing>" --scope <glob> ...
                                   Declare the current task's scope; changes outside it are flagged
  goalposts accept <id>... --reason "<why>" [--shared]
                                   Accept findings a person has reviewed (needs a terminal)
  goalposts history [--days 30]    What goalposts caught recently
  goalposts rules                  List every rule

${pc.bold('Which change to check')} (default: working tree, including untracked files, against HEAD)
  --base <rev>         Compare against this commit or branch
  --head <rev>         Check this commit instead of the working tree
  --staged             Check what is staged
  --session [id]       Check everything changed since the last (or given) agent session started

${pc.bold('Options')}
  --scope <glob>       Allowed paths for this change (repeatable)
  --format <f>         pretty | json | sarif | markdown (check only, default pretty)
  --fail-on <s>        error | warning | never (default: blockOn from config, usually error)
  --sarif-file <path>  Also write SARIF to this file
  --summary-file <p>   Also append a Markdown summary to this file (e.g. $GITHUB_STEP_SUMMARY)
  --online             Check new dependencies against the npm registry
  --out <path>         Where report writes the HTML (default: report.html in goalposts' state folder)
  --no-open            Don't open the report in a browser
  --verbose            Show notes and hints
  -C, --cwd <dir>      Run as if started in this directory
`;

/** An error message often names a file from the repository: made inert before it reaches the terminal. */
function fail(msg: string, code = 2): never {
  process.stderr.write(`${pc.red('goalposts:')} ${inert(msg)}\n`);
  process.exit(code);
}

interface Parsed {
  values: Record<string, string | boolean | string[] | undefined>;
  positionals: string[];
}

function parse(argv: string[]): Parsed {
  // --session takes an optional id: rewrite "--session <id>" so parseArgs can read it.
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--session') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-') && /^[\w.-]{6,}$/.test(next) && argv[0] !== 'task') {
        args.push(`--session-id=${next}`);
        i++;
        continue;
      }
    }
    args.push(a);
  }
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        base: { type: 'string' },
        head: { type: 'string' },
        staged: { type: 'boolean' },
        session: { type: 'boolean' },
        'session-id': { type: 'string' },
        scope: { type: 'string', multiple: true },
        format: { type: 'string' },
        'fail-on': { type: 'string' },
        'sarif-file': { type: 'string' },
        'summary-file': { type: 'string' },
        online: { type: 'boolean' },
        out: { type: 'string' },
        'no-open': { type: 'boolean' },
        open: { type: 'boolean' },
        verbose: { type: 'boolean', short: 'v' },
        cwd: { type: 'string', short: 'C' },
        reason: { type: 'string' },
        shared: { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        force: { type: 'boolean' },
        clear: { type: 'boolean' },
        days: { type: 'string' },
        json: { type: 'boolean' },
        claude: { type: 'boolean' },
        cursor: { type: 'boolean' },
        codex: { type: 'boolean' },
        'git-hook': { type: 'boolean' },
        'github-action': { type: 'boolean' },
        'agents-md': { type: 'boolean' },
        all: { type: 'boolean' },
        command: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    }) as Parsed;
  } catch (e) {
    fail((e as Error).message);
  }
}

function rootOf(v: Parsed['values']): string {
  try {
    return repoRoot(path.resolve((v.cwd as string | undefined) ?? process.cwd()));
  } catch (e) {
    fail((e as Error).message);
  }
}

async function checkReport(v: Parsed['values'], root: string): Promise<{ report: Report; blockOn: 'error' | 'warning'; mode: string; session?: string; files: FileChange[] }> {
  const sel = {
    base: v.base as string | undefined,
    head: v.head as string | undefined,
    staged: v.staged as boolean | undefined,
    session: (v['session-id'] as string | undefined) ?? (v.session as boolean | undefined),
  };
  const resolved = resolveSelection(root, sel);
  const { report, config, configProblems } = await runChecks(resolved.cs, {
    scope: (v.scope as string[] | undefined) ?? [],
    task: loadTask(root),
    online: v.online as boolean | undefined,
    accepted: loadAccepted(root, resolved.cs.readPolicy),
  });
  for (const p of configProblems) process.stderr.write(`${pc.yellow('goalposts:')} ${inert(p)}\n`);
  return { report, blockOn: config.blockOn, mode: resolved.mode, session: resolved.session?.id, files: resolved.cs.files };
}

function exitCodeFor(report: Report, failOn: string | undefined, blockOn: 'error' | 'warning'): number {
  const level = failOn ?? blockOn;
  if (level === 'never') return 0;
  if (level !== 'error' && level !== 'warning') fail(`--fail-on must be error, warning or never`);
  const threshold = SEVERITY_RANK[level];
  return report.findings.some((f) => !f.accepted && SEVERITY_RANK[f.severity] >= threshold) ? 1 : 0;
}

async function cmdCheck(v: Parsed['values']) {
  const root = rootOf(v);
  const { report, blockOn, mode, session } = await checkReport(v, root);
  saveLastReport(root, report);
  appendHistory(root, report, mode, { session });
  const format = (v.format as string | undefined) ?? 'pretty';
  if (format === 'json') process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else if (format === 'sarif') process.stdout.write(`${formatSarif(report)}\n`);
  else if (format === 'markdown') process.stdout.write(`${formatMarkdown(report)}\n`);
  else if (format === 'pretty') process.stdout.write(`${formatPretty(report, { verbose: v.verbose as boolean })}\n`);
  else fail(`unknown format ${format}`);
  if (v['sarif-file']) writeUserFile(root, v['sarif-file'] as string, `${formatSarif(report)}\n`);
  if (v['summary-file']) writeUserFile(root, v['summary-file'] as string, `${formatMarkdown(report)}\n`, { append: true });
  process.exitCode = exitCodeFor(report, v['fail-on'] as string | undefined, blockOn);
}

function openFile(file: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', file] : [file];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
  } catch {
    // no browser available; the path is printed anyway
  }
}

async function cmdReport(v: Parsed['values']) {
  const root = rootOf(v);
  const { report, mode, session, files } = await checkReport(v, root);
  saveLastReport(root, report);
  appendHistory(root, report, mode, { session });
  const history = readHistory(root, Date.now() - 30 * 86_400_000);
  const html = formatHtml(report, history, files);
  let out = v.out ? writeUserFile(root, v.out as string, html) : writeOutput(root, 'report.html', 'the review map', html);
  if (out === null) {
    // The state folder is read-only here (a sandbox): a new temp folder, where nothing can have planted a link.
    out = path.join(mkdtempSync(path.join(os.tmpdir(), 'goalposts-report-')), 'report.html');
    // wx: never a file or link put there since the folder was made.
    writeFileSync(out, html, { flag: 'wx' });
  }
  process.stdout.write(`${summaryLine(report)} — ${report.verdict}\n`);
  process.stdout.write(`Review map: ${inert(out)}\n`);
  if (!v['no-open'] && process.stdout.isTTY) openFile(out);
}

async function cmdInit(v: Parsed['values']) {
  const root = rootOf(v);
  const all = v.all as boolean | undefined;
  const any = v.claude || v.cursor || v.codex || v['git-hook'] || v['github-action'] || v['agents-md'];
  const steps = runInit(root, {
    claude: all || v.claude || !any ? true : false,
    cursor: all || (v.cursor as boolean | undefined),
    codex: all || (v.codex as boolean | undefined),
    gitHook: all || (v['git-hook'] as boolean | undefined),
    githubAction: all || (v['github-action'] as boolean | undefined),
    agentsMd: all || (v['agents-md'] as boolean | undefined),
    command: v.command as string | undefined,
  });
  for (const s of steps) {
    const status = s.status === 'created' ? pc.green('created ') : s.status === 'updated' ? pc.green('updated ') : s.status === 'skipped' ? pc.yellow('skipped ') : pc.dim('kept    ');
    // Paths and notes can come from the repository (core.hooksPath, a Husky hook's command).
    process.stdout.write(`  ${status} ${s.what.padEnd(20)} ${pc.cyan(inert(s.path))}${s.note ? pc.dim(`  ${inert(s.note)}`) : ''}\n`);
  }
  if (!any && !all) process.stdout.write(pc.dim(`\nAlso available: --cursor, --codex, --git-hook, --github-action, --agents-md, or --all.\n`));
  process.stdout.write(`\nCommit ${pc.cyan('goalposts.config.json')} so agents can't change the rules in the same change they're checked on.\n`);
}

function cmdTask(v: Parsed['values'], positionals: string[]) {
  const root = rootOf(v);
  if (v.clear) {
    saveTask(root, null);
    process.stdout.write('Task scope cleared.\n');
    return;
  }
  const description = positionals.join(' ').trim();
  const scope = (v.scope as string[] | undefined) ?? [];
  if (!description && !scope.length) {
    const t = loadTask(root);
    if (!t) process.stdout.write('No task declared. Set one with: goalposts task "Fix the date parser" --scope "src/date/**"\n');
    else process.stdout.write(`${inert(t.description)}\nscope: ${inert(t.scope.join(', ')) || '(none)'}\nset ${inert(t.at)}\n`);
    return;
  }
  saveTask(root, { description: description || '(no description)', scope, at: new Date().toISOString() });
  process.stdout.write(`Task set${scope.length ? `; changes outside ${scope.join(', ')} will be flagged` : ''}.\n`);
}

async function cmdAccept(v: Parsed['values'], ids: string[]) {
  const root = rootOf(v);
  if (!ids.length) fail('give the id of at least one finding (shown in brackets by `goalposts check`)');
  const reason = (v.reason as string | undefined)?.trim();
  if (!reason) fail('--reason is required: say why this change is fine');
  // A speed bump, not a lock: the Stop hook also tells the user about every accept made during a session.
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail('accept has to be run by a person in a terminal.');
  // Only the report goalposts saved outside the repository: what is shown here, and stored with the
  // accept, is what goalposts found, not text an agent wrote into a report of its own.
  const last = loadLastReport(root);
  // An id is the start of a finding's digest. Two findings can be made to share 8 characters, so
  // an id that names more than one is refused rather than taken as the first.
  const found = ids.map((given) => {
    const id = given.trim().toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(id)) fail(`${inert(given)} is not a finding id: give the 8 characters shown in brackets, or more of the finding's digest.`);
    const matches = [...new Map((last?.findings ?? []).filter((x) => (x.digest ?? x.id).startsWith(id)).map((x) => [x.digest ?? x.id, x])).values()];
    if (matches.length > 1) fail(`${id} names ${matches.length} findings in the last check. Give more of the digest (\`goalposts check --format json\` shows it) to say which.`);
    return { id, f: matches[0] };
  });
  const missing = found.filter((x) => !x.f).map((x) => x.id);
  if (missing.length && !v.force) fail(`not in the last check: ${missing.join(', ')}. Run \`goalposts check\` first, or pass --force with the finding's full digest.`);
  // Without the finding, only its full digest says what is accepted: an id alone would cover any finding that shares it.
  const partial = missing.filter((id) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id));
  if (partial.length) fail(`--force needs the finding's full digest (40 characters, in \`goalposts check --format json\` or a report), not ${partial.join(', ')}.`);
  // What the person is asked to accept: text from the change, made inert so it can't rewrite these lines.
  for (const { id, f } of found) process.stdout.write(`  ${pc.dim(f?.id ?? id.slice(0, 8))}  ${f ? `${inert(f.rule)}  ${inert(f.file)}${f.line ? `:${f.line}` : ''}\n        ${inert(f.message)}` : '(not in the last check)'}\n`);
  if (!v.yes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(`Accept ${ids.length === 1 ? 'this finding' : `these ${ids.length} findings`}? [y/N] `)).trim().toLowerCase();
    rl.close();
    if (answer !== 'y' && answer !== 'yes') {
      process.stdout.write('Nothing accepted.\n');
      return;
    }
  }
  const at = new Date().toISOString();
  addAccepted(
    root,
    found.map(({ id, f }) => (f ? { id: f.id, ...(f.digest ? { digest: f.digest } : {}), reason, at, rule: f.rule, file: f.file, message: f.message } : { id: id.slice(0, 8), digest: id, reason, at })),
    Boolean(v.shared),
  );
  process.stdout.write(`Accepted ${ids.length} finding${ids.length === 1 ? '' : 's'}${v.shared ? ' on this machine and in goalposts.accepted.json (it counts in CI from the next change after it is committed)' : ' on this machine'}.\n`);
}

function cmdHistory(v: Parsed['values']) {
  const root = rootOf(v);
  const days = Number((v.days as string | undefined) ?? 30);
  const entries = readHistory(root, Date.now() - days * 86_400_000);
  if (v.json) {
    process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
    return;
  }
  if (!entries.length) {
    process.stdout.write(`No checks in the last ${days} days.\n`);
    return;
  }
  const failed = entries.filter((e) => e.verdict === 'fail').length;
  const blocked = entries.filter((e) => e.blocked).length;
  const rules = new Map<string, number>();
  for (const e of entries) for (const [r, n] of Object.entries(e.rules)) rules.set(r, (rules.get(r) ?? 0) + n);
  process.stdout.write(`${pc.bold('goalposts history')} · last ${days} days\n\n`);
  process.stdout.write(`  ${entries.length} checks · ${failed} failed · ${blocked} agent stop${blocked === 1 ? '' : 's'} sent back\n\n`);
  const top = [...rules.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (top.length) {
    process.stdout.write(`  ${pc.bold('Most common')}\n`);
    const w = Math.max(...top.map(([r]) => r.length));
    for (const [r, n] of top) process.stdout.write(`    ${inert(r.padEnd(w))}  ${n}\n`);
  }
}

function cmdRules() {
  const w = Math.max(...ALL_RULES.map((r) => r.id.length));
  for (const r of ALL_RULES) {
    const sev = r.severity === 'error' ? pc.red('error  ') : r.severity === 'warning' ? pc.yellow('warning') : pc.dim('info   ');
    process.stdout.write(`${r.id.padEnd(w)}  ${sev}  ${r.description}\n`);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP);
    return;
  }
  if (command === '--version' || command === '-V' || command === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (command === 'hook') {
    process.exitCode = await runHook(rest[0] ?? '');
    return;
  }
  const { values, positionals } = parse(rest);
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }
  switch (command) {
    case 'check':
      return cmdCheck(values);
    case 'report':
      return cmdReport(values);
    case 'init':
      return cmdInit(values);
    case 'task':
      return cmdTask(values, positionals);
    case 'accept':
      return cmdAccept(values, positionals);
    case 'history':
      return cmdHistory(values);
    case 'rules':
      return cmdRules();
    default:
      fail(`unknown command "${command}". Run goalposts --help.`);
  }
}

main().catch((err) => {
  if (err instanceof GitError || err instanceof SelectionError || err instanceof UnsafePathError) fail(err.message);
  // Trusted state can't be written from inside a sandbox (accept, task): say what was refused, without a stack.
  if (isReadOnlyError(err)) fail((err as Error).message);
  fail(err instanceof Error ? (err.stack ?? err.message) : String(err));
});

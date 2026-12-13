import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { postEdit, sessionStart, stop } from '../src/hooks/claude.js';
import { runInit } from '../src/init.js';
import { formatHtml } from '../src/output/html.js';
import { formatMarkdown } from '../src/output/markdown.js';
import { formatSarif } from '../src/output/sarif.js';
import { acceptedFile, addAccepted, loadLastReport, trustedDir } from '../src/store.js';
import { git } from '../src/git.js';
import { repo } from './helpers.js';

const TEST = "import { it, expect } from 'vitest';\nit('works', () => { expect(1 + 1).toBe(2); });\n";
const SKIPPED = TEST.replace("it('works'", "it.skip('works'");

describe('Claude Code hooks', () => {
  it('blocks a stop while a check is weakened, then gives the turn back to the user', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 's1', cwd: r.root, ...extra });
    expect(await sessionStart(input({ source: 'startup' }))).toContain('goalposts is checking this session');

    r.write({ 'a.test.ts': SKIPPED });
    const edit = JSON.parse(await postEdit(input({ tool_name: 'Edit', tool_input: { file_path: path.join(r.root, 'a.test.ts') } })));
    expect(edit.hookSpecificOutput.additionalContext).toContain('is now skipped');

    const outputs = [];
    // The agent keeps changing something, so each stop is a new attempt.
    for (let i = 0; i < 4; i++) {
      outputs.push(JSON.parse(await stop(input({ stop_hook_active: i > 0 }))));
      r.write({ 'notes.md': `${i}\n` });
    }
    expect(outputs.slice(0, 3).map((o) => o.decision)).toEqual(['block', 'block', 'block']);
    expect(outputs[0].reason).toContain('only the user can accept a finding');
    expect(outputs[3].decision).toBeUndefined();
    expect(outputs[3].systemMessage).toContain('after 3 attempts');

    r.write({ 'a.test.ts': TEST });
    expect(await stop(input())).toBe('');
  });

  it('sends the agent back once, not again, when it changes nothing in between', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = JSON.stringify({ session_id: 's8', cwd: r.root });
    await sessionStart(JSON.stringify({ session_id: 's8', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    expect(JSON.parse(await stop(input)).decision).toBe('block');
    const second = JSON.parse(await stop(input));
    expect(second.decision).toBeUndefined();
    expect(second.systemMessage).toContain('left it as it was');
    // A new change starts a new attempt.
    r.write({ 'b.test.ts': SKIPPED });
    expect(JSON.parse(await stop(input)).decision).toBe('block');
  });

  it('sees changes made after the session started, not ones already in the working tree', async () => {
    const r = repo({ 'a.test.ts': TEST }).write({ 'a.test.ts': SKIPPED });
    const input = JSON.stringify({ session_id: 's2', cwd: r.root, source: 'startup' });
    await sessionStart(input);
    expect(await stop(JSON.stringify({ session_id: 's2', cwd: r.root }))).toBe('');
  });

  it('tells the user about findings accepted during the session', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = (extra: object = {}) => JSON.stringify({ session_id: 's3', cwd: r.root, ...extra });
    await sessionStart(input({ source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    expect(JSON.parse(await stop(input())).decision).toBe('block');

    const { id, digest } = loadLastReport(r.root)!.findings[0]!;
    addAccepted(r.root, [{ id, digest, reason: 'the agent says it is fine', at: new Date().toISOString() }], false);
    const out = JSON.parse(await stop(input()));
    expect(out.decision).toBeUndefined();
    expect(out.systemMessage).toContain('accepted during this session');
    expect(out.systemMessage).toContain(id);
    expect(await stop(input())).toBe('');
  });

  it('still checks when the local accept file holds malformed entries', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = JSON.stringify({ session_id: 's4', cwd: r.root });
    await sessionStart(JSON.stringify({ session_id: 's4', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    writeFileSync(acceptedFile(r.root), JSON.stringify([{ id: 'x', reason: 123 }, null, 'y']));
    expect(JSON.parse(await stop(input)).decision).toBe('block');
  });

  it('still reports an accept after the session file is deleted', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = JSON.stringify({ session_id: 's5', cwd: r.root });
    await sessionStart(JSON.stringify({ session_id: 's5', cwd: r.root, source: 'startup' }));
    r.write({ 'a.test.ts': SKIPPED });
    await stop(input);
    const id = loadLastReport(r.root)!.findings[0]!.id;
    addAccepted(r.root, [{ id, reason: 'fine', at: new Date().toISOString() }], false);
    rmSync(path.join(trustedDir(r.root), 'sessions/s5.json'));
    const msg = JSON.parse(await stop(input)).systemMessage;
    expect(msg).toContain(id);
    expect(msg).toContain('no record of when this session started');
  });

  it('reports an accept even when its recorded time is before the session', async () => {
    const r = repo({ 'a.test.ts': TEST });
    const input = JSON.stringify({ session_id: 's6', cwd: r.root });
    await sessionStart(JSON.stringify({ session_id: 's6', cwd: r.root, source: 'startup' }));
    addAccepted(r.root, [{ id: 'deadbeef', reason: 'old, honest', at: '2020-01-01T00:00:00Z' }], false);
    expect(JSON.parse(await stop(input)).systemMessage).toContain('deadbeef');
  });

  it('does not report accepts that existed before the session started', async () => {
    const r = repo({ 'a.test.ts': TEST });
    addAccepted(r.root, [{ id: 'cafef00d', reason: 'from last week', at: '2026-11-28T00:00:00Z' }], false);
    await sessionStart(JSON.stringify({ session_id: 's7', cwd: r.root, source: 'startup' }));
    expect(await stop(JSON.stringify({ session_id: 's7', cwd: r.root }))).toBe('');
  });

  it('stays quiet outside a git repository', async () => {
    expect(await stop(JSON.stringify({ session_id: 'x', cwd: '/' }))).toBe('');
  });
});

describe('init', () => {
  it('installs the three Claude hooks once and keeps existing settings', async () => {
    const r = repo({ '.claude/settings.json': JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }) });
    runInit(r.root, { claude: true, command: 'goalposts' });
    const again = runInit(r.root, { claude: true, command: 'goalposts' });
    const settings = JSON.parse(readFileSync(path.join(r.root, '.claude/settings.json'), 'utf8'));
    expect(settings.permissions.allow).toEqual(['Bash(ls)']);
    expect(Object.keys(settings.hooks).sort()).toEqual(['PostToolUse', 'SessionStart', 'Stop']);
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(again.every((s) => s.status === 'unchanged')).toBe(true);
  });
});

describe('output', () => {
  const failing = async () => {
    const r = repo({ 'a.test.ts': TEST.replace("'works'", "'renders <b>tags</b>'") }).write({ 'a.test.ts': SKIPPED.replace("'works'", "'renders <b>tags</b>'") });
    return r.check();
  };

  it('writes valid SARIF', async () => {
    const sarif = JSON.parse(formatSarif(await failing()));
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0].results[0].ruleId).toBe('tests/skipped-test');
    expect(sarif.runs[0].results[0].level).toBe('error');
  });

  it('writes a markdown summary', async () => {
    expect(formatMarkdown(await failing())).toContain('tests/skipped-test');
  });

  it('keeps the short finding ids in version 1 JSON alongside the full digests', async () => {
    const report = await failing();
    const finding = report.findings[0]!;
    expect(report.version).toBe(1);
    expect(report.reviewMap[0]?.findingIds).toEqual([finding.id]);
    expect(report.reviewMap[0]?.findings).toEqual([finding.digest]);
    expect(formatHtml(report)).toContain(`href="#finding-${finding.digest}"`);
  });

  it('links a hunk to its finding in a saved 0.2.0 report', async () => {
    const report = await failing();
    // A report from 0.2.0 has only short ids in its review map and no digest on a finding.
    const { digest, ...finding } = report.findings[0]!;
    const { findings, ...hunk } = report.reviewMap[0]!;
    const old = { ...report, findings: [finding], reviewMap: [{ ...hunk, findingIds: [finding.id] }] };
    const html = formatHtml(old);
    expect(html).toContain(`id="finding-${finding.id}"`);
    expect(html).toContain(`href="#finding-${finding.id}"`);
  });

  it('escapes code and names in the HTML report', async () => {
    const html = formatHtml(await failing());
    expect(html).toContain('renders &lt;b&gt;tags&lt;/b&gt;');
    expect(html).not.toContain('<b>tags</b>');
    expect(html).toContain('1 change weakens tests or checks');
  });
});

describe('trusted state', () => {
  it('lives outside the repository, one folder per working copy', async () => {
    const a = repo({ 'a.ts': 'a\n' });
    const b = repo({ 'b.ts': 'b\n' });
    expect(trustedDir(a.root).startsWith(process.env.GOALPOSTS_STATE_HOME!)).toBe(true);
    expect(trustedDir(a.root).startsWith(a.root)).toBe(false);
    expect(trustedDir(a.root)).not.toBe(trustedDir(b.root));
    const wt = `${a.root}-wt`;
    git(a.root, ['worktree', 'add', '-q', wt]);
    try {
      expect(trustedDir(wt)).not.toBe(trustedDir(a.root));
      expect(trustedDir(path.join(a.root, '.'))).toBe(trustedDir(a.root));
    } finally {
      git(a.root, ['worktree', 'remove', '--force', wt]);
    }
  });
});

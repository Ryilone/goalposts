import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { buildChangeSet, singleFileChange } from '../changeset.js';
import { loadConfig, Matchers } from '../config.js';
import { blocking, runChecks } from '../engine.js';
import { blobId, GitError, hashFile, readBlob, repoRoot, resolveTree, snapshotWorktree } from '../git.js';
import { formatForAgent } from '../output/text.js';
import { configRules } from '../rules/config.js';
import { ciRules } from '../rules/ci.js';
import { guardRules } from '../rules/guard.js';
import { suppressRules } from '../rules/suppress.js';
import { testRules } from '../rules/tests.js';
import { clip } from '../rules/types.js';
import { acceptedFile, appendHistory, loadAccepted, loadSession, loadTask, saveLastReport, saveSession, type Session } from '../store.js';
import type { ChangeSet } from '../types.js';

interface HookInput {
  session_id?: string;
  cwd?: string;
  source?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: { file_path?: string };
}

export async function readStdin(timeoutMs = 3000): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => resolve(data), timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      resolve(data);
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function parseInput(raw: string): HookInput {
  try {
    return JSON.parse(raw) as HookInput;
  } catch {
    return {};
  }
}

function rootFor(input: HookInput): string | null {
  const cwd = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    return repoRoot(cwd);
  } catch {
    return null;
  }
}

const SESSION_NOTE =
  'goalposts is checking this session. When you finish, it compares your changes with the code as it is now. ' +
  'If tests or checks were weakened (tests deleted, skipped or loosened, lint or type rules turned off, CI steps removed), it will send you back. ' +
  'Fix the code, not the checks. If a check really has to change, explain why to the user.';

export async function sessionStart(raw: string): Promise<string> {
  const input = parseInput(raw);
  const root = rootFor(input);
  if (!root) return '';
  const id = input.session_id || 'default';
  const existing = loadSession(root, id);
  // Keep the original starting point when a session is resumed or compacted.
  if (!existing || input.source === 'clear') {
    saveSession(root, { id, baseTree: snapshotWorktree(root), startedAt: new Date().toISOString(), agent: 'claude-code', blocks: 0, acceptedSeen: loadAccepted(root).map((e) => e.id) });
  }
  return SESSION_NOTE;
}

function sessionFor(root: string, input: HookInput): Session {
  const id = input.session_id || 'default';
  const s = loadSession(root, id);
  if (s) return s;
  // Hooks installed mid-session, or the session file is gone: fall back to the last commit. With no
  // record of which accepts existed at the start, every local accept is reported, and so is the rebuild.
  const fallback: Session = { id, baseTree: resolveTree(root, 'HEAD'), startedAt: new Date().toISOString(), agent: 'claude-code', blocks: 0, acceptedSeen: [], rebuilt: true };
  saveSession(root, fallback);
  return fallback;
}

/**
 * Findings accepted on this machine that were not there when the session started and that the user
 * has not been told about. The accept command wants a terminal, but an agent with a shell can get
 * around that, so every new accept is shown to the user, who knows whether they made it. The time
 * written in an entry is never used to hide it, since whoever writes the entry chooses it.
 */
function newAccepts(root: string, session: Session): string | null {
  const local = loadAccepted(root);
  const seen = new Set(session.acceptedSeen ?? []);
  const fresh = local.filter((e) => !seen.has(e.id));
  session.acceptedSeen = [...seen, ...fresh.map((e) => e.id)];
  if (!fresh.length) return null;
  const list = fresh.slice(0, 5).map((e) => `${e.id}${e.rule ? ` ${e.rule}` : ''}${e.file ? ` in ${e.file}` : ''} ("${clip(e.reason, 60)}")`).join('; ');
  const more = fresh.length > 5 ? ` and ${fresh.length - 5} more` : '';
  return `goalposts: ${fresh.length === 1 ? 'a finding was' : `${fresh.length} findings were`} accepted during this session: ${list}${more}. If you did not accept ${fresh.length === 1 ? 'it' : 'them'}, remove ${fresh.length === 1 ? 'it' : 'them'} from ${acceptedFile(root)}.`;
}

export async function stop(raw: string): Promise<string> {
  const input = parseInput(raw);
  const root = rootFor(input);
  if (!root) return '';
  const session = sessionFor(root, input);
  const notes: string[] = [];
  if (session.rebuilt) {
    notes.push('goalposts: there was no record of when this session started, so it was checked against the last commit. Changes committed during the session were not checked.');
    session.rebuilt = false;
  }
  const accepts = newAccepts(root, session);
  if (accepts) notes.push(accepts);
  const reply = (out: { decision?: 'block'; reason?: string } = {}): string => {
    saveSession(root, session);
    const msg = notes.join('\n');
    if (!out.decision && !msg) return '';
    return JSON.stringify({ ...out, ...(msg ? { systemMessage: msg } : {}) });
  };

  const head = snapshotWorktree(root);
  if (head === session.baseTree) return reply();
  const cs = buildChangeSet({ root, baseTree: session.baseTree, headTree: head, baseLabel: `session start (${session.startedAt.slice(0, 16).replace('T', ' ')})`, headLabel: 'working tree' });
  if (!cs.files.length) return reply();
  const { report, config } = await runChecks(cs, { task: loadTask(root), accepted: loadAccepted(root, cs.readBase) });
  saveLastReport(root, report);
  const blockers = blocking(report, config);
  const canBlock = blockers.length > 0 && session.blocks < config.maxBlocksPerSession;
  appendHistory(root, report, 'claude-stop', { session: session.id, blocked: canBlock });
  if (canBlock) {
    session.blocks += 1;
    return reply({ decision: 'block', reason: formatForAgent(blockers, report, { attempt: session.blocks, max: config.maxBlocksPerSession }) });
  }
  if (blockers.length) {
    notes.push(`goalposts: ${blockers.length} weakened check${blockers.length === 1 ? '' : 's'} still in this session after ${session.blocks} attempt${session.blocks === 1 ? '' : 's'}. Run \`goalposts report --session\` to review.`);
    return reply();
  }
  session.blocks = 0;
  const warnings = report.counts.warning;
  if (warnings) notes.push(`goalposts: ${warnings} warning${warnings === 1 ? '' : 's'} in this session's changes. Run \`goalposts report --session\` to review.`);
  return reply();
}

export async function postEdit(raw: string): Promise<string> {
  const input = parseInput(raw);
  const root = rootFor(input);
  const filePath = input.tool_input?.file_path;
  if (!root || !filePath) return '';
  const abs = path.resolve(input.cwd || root, filePath);
  const rel = relativeToRoot(root, abs);
  if (rel === null) return '';
  const session = sessionFor(root, input);
  const baseTree = session.baseTree;
  const baseBlob = blobId(root, baseTree, rel);
  const headBlob = existsSync(abs) ? hashFile(root, abs) : null;
  const before = baseBlob ? readBlob(root, baseTree, rel).text : null;
  const after = headBlob ? readText(abs) : null;
  const change = singleFileChange(root, rel, baseBlob, headBlob, before, after);
  if (!change) return '';
  const readBase = (p: string) => readBlob(root, baseTree, p).text;
  const cs: ChangeSet = { root, baseLabel: 'session start', headLabel: 'working tree', baseTree, headTree: '', files: [change], readBase, readHead: (p) => (p === rel ? change.after : null) };
  const { config } = loadConfig(readBase, () => null);
  const m = new Matchers(config);
  if (m.isIgnored(rel)) return '';
  const { report } = await runChecks(cs, { config, groups: [testRules, configRules, ciRules, guardRules, suppressRules], accepted: loadAccepted(root, readBase) });
  const live = report.findings.filter((f) => !f.accepted && f.severity !== 'info');
  if (!live.length) return '';
  const text = formatForAgent(live, report).replace('in this session', `in ${rel}`);
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } });
}

/**
 * Path of abs inside the repo, or null when it is outside. Git reports the root with symlinks
 * resolved (/private/var on macOS) while the agent may send the unresolved path (/var), so both
 * sides are resolved; a deleted file is resolved through its nearest existing parent.
 */
function relativeToRoot(root: string, abs: string): string | null {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      const parent = path.dirname(p);
      return parent === p ? p : path.join(real(parent), path.basename(p));
    }
  };
  const rel = path.relative(real(root), real(abs)).split(path.sep).join('/');
  return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
}

function readText(abs: string): string | null {
  try {
    const buf = readFileSync(abs);
    if (buf.length > 2 * 1024 * 1024 || buf.subarray(0, 8000).includes(0)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

export async function runHook(name: string): Promise<number> {
  const raw = await readStdin();
  try {
    let out = '';
    if (name === 'claude-session-start') out = await sessionStart(raw);
    else if (name === 'claude-stop') out = await stop(raw);
    else if (name === 'claude-post-edit') out = await postEdit(raw);
    else {
      process.stderr.write(`goalposts: unknown hook ${name}\n`);
      return 2;
    }
    if (out) process.stdout.write(`${out}\n`);
    return 0;
  } catch (err) {
    // A broken hook must never trap the agent: let it continue, but make sure the user knows
    // this session was not checked, since a crash could also be provoked on purpose.
    const msg = err instanceof GitError || err instanceof Error ? err.message : String(err);
    process.stderr.write(`goalposts hook ${name} failed: ${msg}\n`);
    if (name === 'claude-stop') process.stdout.write(`${JSON.stringify({ systemMessage: `goalposts could not check this session (${clip(msg, 120)}). Run \`goalposts check --session\` before trusting its changes.` })}\n`);
    return 0;
  }
}

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gitDir } from './git.js';
import { SHARED_ACCEPT_FILE } from './config.js';
import type { Report, Severity } from './types.js';

/**
 * Local state lives inside .git/goalposts so it is never part of a diff, never committed,
 * and an agent editing the working tree cannot quietly change it.
 */
export function stateDir(root: string): string {
  const dir = path.join(gitDir(root), 'goalposts');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// ---------------------------------------------------------------- sessions

export interface Session {
  id: string;
  baseTree: string;
  startedAt: string;
  agent: string;
  blocks: number;
  /** Ids accepted on this machine when the session started, plus those the user has been told about since. */
  acceptedSeen?: string[];
  /** The session record was missing and was rebuilt from HEAD; the user has not been told yet. */
  rebuilt?: boolean;
}

const safeId = (id: string) => id.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100);

export function saveSession(root: string, s: Session) {
  writeJson(path.join(stateDir(root), 'sessions', `${safeId(s.id)}.json`), s);
}

export function loadSession(root: string, id: string): Session | null {
  const file = path.join(stateDir(root), 'sessions', `${safeId(id)}.json`);
  return existsSync(file) ? readJson<Session | null>(file, null) : null;
}

export function latestSession(root: string): Session | null {
  const dir = path.join(stateDir(root), 'sessions');
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ f, t: statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { f } of files) {
    const s = readJson<Session | null>(path.join(dir, f), null);
    if (s) return s;
  }
  return null;
}

// ---------------------------------------------------------------- task scope

export interface Task {
  description: string;
  scope: string[];
  at: string;
}

export function loadTask(root: string): Task | null {
  return readJson<Task | null>(path.join(stateDir(root), 'task.json'), null);
}

export function saveTask(root: string, task: Task | null) {
  const file = path.join(stateDir(root), 'task.json');
  if (task === null) {
    if (existsSync(file)) writeFileSync(file, 'null\n');
    return;
  }
  writeJson(file, task);
}

// ---------------------------------------------------------------- accepted findings

export interface AcceptedEntry {
  id: string;
  reason: string;
  at: string;
  rule?: string;
  file?: string;
  message?: string;
}

/** Keeps only well-formed entries, so a hand-edited file can't crash a hook. */
function asEntries(v: unknown): AcceptedEntry[] {
  if (!Array.isArray(v)) return [];
  const out: AcceptedEntry[] = [];
  const str = (x: unknown) => (typeof x === 'string' ? x : undefined);
  for (const e of v as Record<string, unknown>[]) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || typeof e.reason !== 'string') continue;
    out.push({ id: e.id, reason: e.reason, at: str(e.at) ?? '', rule: str(e.rule), file: str(e.file), message: str(e.message) });
  }
  return out;
}

/**
 * Findings a person accepted: those on this machine, plus the shared file as it was at the BASE
 * of the change. Like the config, the shared file is never read from the change being checked,
 * so an agent cannot accept its own findings by editing it. Without readBase, only local ones.
 */
export function loadAccepted(root: string, readBase?: (p: string) => string | null): AcceptedEntry[] {
  const local = asEntries(readJson<unknown>(path.join(stateDir(root), 'accepted.json'), []));
  const text = readBase?.(SHARED_ACCEPT_FILE) ?? null;
  let shared: AcceptedEntry[] = [];
  if (text !== null) {
    try {
      shared = asEntries(JSON.parse(text));
    } catch {
      // an unreadable shared file accepts nothing
    }
  }
  return [...local, ...shared];
}

/** Records accepts on this machine and, with shared, in the committed file too. */
export function addAccepted(root: string, entries: AcceptedEntry[], shared: boolean) {
  const files = [path.join(stateDir(root), 'accepted.json')];
  if (shared) files.push(path.join(root, SHARED_ACCEPT_FILE));
  for (const file of files) {
    const byId = new Map(asEntries(readJson<unknown>(file, [])).map((e) => [e.id, e]));
    for (const e of entries) byId.set(e.id, e);
    writeJson(file, [...byId.values()]);
  }
}

// ---------------------------------------------------------------- history

export interface HistoryEntry {
  at: string;
  mode: string;
  base: string;
  head: string;
  session?: string;
  files: number;
  counts: Record<Severity, number>;
  rules: Record<string, number>;
  verdict: Report['verdict'];
  blocked?: boolean;
}

export function appendHistory(root: string, report: Report, mode: string, extra: { session?: string; blocked?: boolean } = {}) {
  const rules: Record<string, number> = {};
  for (const f of report.findings) if (!f.accepted) rules[f.rule] = (rules[f.rule] ?? 0) + 1;
  const entry: HistoryEntry = {
    at: report.createdAt,
    mode,
    base: report.base,
    head: report.head,
    files: report.files.length,
    counts: report.counts,
    rules,
    verdict: report.verdict,
    ...extra,
  };
  appendFileSync(path.join(stateDir(root), 'history.jsonl'), `${JSON.stringify(entry)}\n`);
}

export function readHistory(root: string, sinceMs = 0): HistoryEntry[] {
  const file = path.join(stateDir(root), 'history.jsonl');
  if (!existsSync(file)) return [];
  const out: HistoryEntry[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as HistoryEntry;
      if (Date.parse(e.at) >= sinceMs) out.push(e);
    } catch {
      // skip a damaged line
    }
  }
  return out;
}

// ---------------------------------------------------------------- last report

export function saveLastReport(root: string, report: Report) {
  writeJson(path.join(stateDir(root), 'last-report.json'), report);
}

export function loadLastReport(root: string): Report | null {
  return readJson<Report | null>(path.join(stateDir(root), 'last-report.json'), null);
}

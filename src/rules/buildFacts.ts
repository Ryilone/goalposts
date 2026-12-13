import type { FileChange } from '../types.js';
import { type Draft, unreadableDraft } from './types.js';

/**
 * Settings read from build scripts (Gradle, sbt), compared across every build script in the change
 * at once, so a setting moved from one module or script to another isn't reported as removed in one
 * place and added in the other.
 */

type Rule = Draft['rule'];

/** A setting that weakens a check (`ignoreFailures = true`) or keeps one strict (`-Werror`). */
export interface Fact {
  /** The same setting in another module or a moved script has the same key. */
  key: string;
  rule: Rule;
  severity?: Draft['severity'];
  line: number;
  /** For a weakening setting: what adding it does. For a strict one: what removing it does. */
  message: string;
  hint: string;
}

/** A number that bounds a check: a coverage minimum, a number of allowed issues or retries. */
export interface Limit {
  key: string;
  /** What the number is, for messages: "the JaCoCo minimum for LINE COVEREDRATIO". */
  what: string;
  value: number;
  line: number;
  /** 'min': lowering it weakens the check. 'max': raising it does. */
  dir: 'min' | 'max';
  /** The value when nothing sets it. */
  dflt?: number;
  rule: Rule;
  severity?: Draft['severity'];
  hint: string;
}

export interface Facts {
  weak: Fact[];
  strong: Fact[];
  limits: Limit[];
  /** The reader stopped at its bounded fact budget and could not verify the whole file. */
  incomplete?: boolean;
}

export const noFacts = (): Facts => ({ weak: [], strong: [], limits: [] });

/** Keep a maliciously large build script from multiplying fact memory in a hook. */
export const MAX_FACTS_PER_FILE = 4096;

/** Add one fact while preserving a bounded per-file input budget. */
export function pushFact<T>(facts: Facts, target: T[], value: T): void {
  const total = facts.weak.length + facts.strong.length + facts.limits.length;
  if (total < MAX_FACTS_PER_FILE) target.push(value);
  else facts.incomplete = true;
}

export interface Side {
  f: FileChange;
  before: Facts | null;
  after: Facts | null;
}

function grouped<T extends { key: string }>(xs: readonly T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of xs) {
    const group = out.get(x.key);
    if (group) group.push(x);
    else out.set(x.key, [x]);
  }
  return out;
}

const fmt = (n: number) => String(Math.round(n * 10000) / 10000);

/** Findings for settings that weaken a check, comparing all the files' before and after together. */
export function compareFacts(sides: Side[]): Draft[] {
  const out: Draft[] = [];
  const all = <T>(pick: (s: Side) => T[] | undefined): T[] => sides.flatMap((s) => pick(s) ?? []);

  // A bounded reader cannot establish that a large file is safe. Report the uncertainty instead
  // of silently comparing only the prefix that fit in memory.
  for (const s of sides) {
    if (!s.before?.incomplete && !s.after?.incomplete) continue;
    out.push(unreadableDraft('config/unreadable', s.f.path, s.f.status === 'added'));
  }

  // Weakening settings: more of them than before. A deleted script's settings count as before, so
  // moving one to a new script isn't new.
  /** Files and keys already reported: setting a strict switch to false is one change, not also its `true` removed. */
  const reported = new Set<string>();
  const weakBefore = all((s) => s.before?.weak);
  const weakAfter = all((s) => s.after?.weak);
  const weakBeforeByKey = grouped(weakBefore);
  const weakAfterByKey = grouped(weakAfter);
  const weakBeforeCounts = new Map([...weakBeforeByKey].map(([key, xs]) => [key, xs.length]));
  const sideWeakBefore = sides.map((s) => grouped(s.before?.weak ?? []));
  const sideWeakAfter = sides.map((s) => grouped(s.after?.weak ?? []));
  for (const [key, afterForKey] of weakAfterByKey) {
    if (afterForKey.length <= (weakBeforeCounts.get(key) ?? 0)) continue;
    for (let i = 0; i < sides.length; i++) {
      const s = sides[i]!;
      const mine = sideWeakAfter[i]!.get(key) ?? [];
      const beforeMine = sideWeakBefore[i]!.get(key) ?? [];
      if (mine.length <= beforeMine.length) continue;
      const x = mine[0]!;
      out.push({ rule: x.rule, severity: x.severity, file: s.f.path, line: x.line, message: x.message, hint: x.hint, key: `weak:${key}` });
      reported.add(`${s.f.path}|${key}`);
    }
  }

  // Strict settings: fewer than before. A deleted script's don't count, so removing a module isn't loosening.
  const strongBefore = all((s) => (s.f.status === 'deleted' ? undefined : s.before?.strong));
  const strongAfter = all((s) => s.after?.strong);
  const strongBeforeByKey = grouped(strongBefore);
  const strongAfterByKey = grouped(strongAfter);
  const sideStrongBefore = sides.map((s) => grouped(s.f.status === 'deleted' ? [] : s.before?.strong ?? []));
  const sideStrongAfter = sides.map((s) => grouped(s.after?.strong ?? []));
  for (const [key, beforeForKey] of strongBeforeByKey) {
    if ((strongAfterByKey.get(key)?.length ?? 0) >= beforeForKey.length) continue;
    for (let i = 0; i < sides.length; i++) {
      const s = sides[i]!;
      if (s.f.status === 'deleted' || !s.before || reported.has(`${s.f.path}|${key}`)) continue;
      const mine = sideStrongBefore[i]!.get(key) ?? [];
      const afterMine = sideStrongAfter[i]!.get(key) ?? [];
      if (mine.length <= afterMine.length) continue;
      const x = mine[0]!;
      out.push({ rule: x.rule, severity: x.severity, file: s.f.path, side: 'old', line: x.line, message: x.message, hint: x.hint, key: `strong:${key}` });
    }
  }

  // Limits
  const worst = (l: readonly Limit[], dir: Limit['dir']) => {
    let value = dir === 'min' ? Infinity : -Infinity;
    for (const x of l) value = dir === 'min' ? Math.min(value, x.value) : Math.max(value, x.value);
    return value;
  };
  const weaker = (a: number, b: number, dir: Limit['dir']) => (dir === 'min' ? a < b : a > b);
  const sideLimitBefore = sides.map((s) => grouped(s.before?.limits ?? []));
  const sideLimitAfter = sides.map((s) => grouped(s.after?.limits ?? []));
  const allLimits = [...sideLimitBefore.flatMap((m) => [...m.values()].flat()), ...sideLimitAfter.flatMap((m) => [...m.values()].flat())];
  const keys = new Set(allLimits.map((x) => x.key));
  for (const key of keys) {
    const flagged = new Set<string>();
    const lost: Limit[] = [];
    const lostFrom: Side[] = [];
    const gainers: Side[] = [];
    for (let i = 0; i < sides.length; i++) {
      const s = sides[i]!;
      const b = sideLimitBefore[i]!.get(key) ?? [];
      const a = sideLimitAfter[i]!.get(key) ?? [];
      const sample = (a[0] ?? b[0])!;
      const dir = sample.dir;
      if (b.length && a.length) {
        const wb = worst(b, dir);
        const wa = worst(a, dir);
        if (weaker(wa, wb, dir)) {
          const at = a.find((x) => x.value === wa)!;
          out.push(limitDraft(s.f.path, at, wb, wa));
          flagged.add(s.f.path);
        }
      } else if (b.length && !a.length) {
        lost.push(...b);
        lostFrom.push(s);
        // Going back to the default: only a max with a default can say how much weaker that is.
        if (dir === 'max' && sample.dflt !== undefined && s.f.status !== 'deleted' && weaker(sample.dflt, worst(b, dir), dir)) {
          out.push(limitDraft(s.f.path, { ...sample, line: 1 }, worst(b, dir), sample.dflt));
          flagged.add(s.f.path);
        }
      } else if (a.length && !b.length) {
        if (s.before && s.f.status !== 'added' && dir === 'max' && sample.dflt !== undefined) {
          // A modified script that now sets a max it left at the default.
          const wa = worst(a, dir);
          if (weaker(wa, sample.dflt, dir)) {
            out.push(limitDraft(s.f.path, a.find((x) => x.value === wa)!, sample.dflt, wa));
            flagged.add(s.f.path);
          }
        } else gainers.push(s);
      }
    }
    const sample = allLimits.find((x) => x.key === key)!;
    const dir = sample.dir;
    if (lost.length) {
      const was = worst(lost, dir);
      const gained = gainers.flatMap((s) => {
        const i = sides.indexOf(s);
        return (sideLimitAfter[i]!.get(key) ?? []).map((x) => ({ s, x }));
      });
      if (gained.length) {
        // Moved: compare with where it went.
        const now = worst(gained.map((g) => g.x), dir);
        const at = gained.find((g) => g.x.value === now)!;
        if (weaker(now, was, dir) && !flagged.has(at.s.f.path)) out.push(limitDraft(at.s.f.path, at.x, was, now));
      } else if (dir === 'min') {
        // Removed from a script that is still there.
        for (const s of lostFrom) {
          if (s.f.status === 'deleted' || flagged.has(s.f.path)) continue;
          const b = sideLimitBefore[sides.indexOf(s)]!.get(key)![0]!;
          out.push({ rule: b.rule, severity: b.severity, file: s.f.path, side: 'old', line: b.line, message: `Removed ${b.what} (was ${fmt(b.value)}) from ${s.f.path}.`, evidence: { before: fmt(b.value), after: '(unset)' }, hint: b.hint, key: `limit:${key}` });
        }
      }
    } else if (dir === 'max' && sample.dflt !== undefined) {
      // A new script that raises a max above its default.
      for (const s of gainers) {
        const a = sideLimitAfter[sides.indexOf(s)]!.get(key) ?? [];
        const wa = worst(a, dir);
        if (weaker(wa, sample.dflt, dir) && !flagged.has(s.f.path)) out.push(limitDraft(s.f.path, a.find((x) => x.value === wa)!, sample.dflt, wa));
      }
    }
  }
  return out;
}

function limitDraft(file: string, at: Limit, was: number, now: number): Draft {
  const verb = at.dir === 'min' ? 'Lowered' : 'Raised';
  return {
    rule: at.rule,
    severity: at.severity,
    file,
    line: at.line,
    message: `${verb} ${at.what} from ${fmt(was)} to ${fmt(now)} in ${file}.`,
    evidence: { before: fmt(was), after: fmt(now) },
    hint: at.hint,
    key: `limit:${at.key}`,
  };
}

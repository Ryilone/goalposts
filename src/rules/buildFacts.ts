import type { FileChange } from '../types.js';
import { maxOf, minOf, type Draft } from './types.js';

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
}

export const noFacts = (): Facts => ({ weak: [], strong: [], limits: [] });

export interface Side {
  f: FileChange;
  before: Facts | null;
  after: Facts | null;
}

const count = <T extends { key: string }>(xs: T[], key: string) => xs.filter((x) => x.key === key).length;

const fmt = (n: number) => String(Math.round(n * 10000) / 10000);

/** Findings for settings that weaken a check, comparing all the files' before and after together. */
export function compareFacts(sides: Side[]): Draft[] {
  const out: Draft[] = [];
  const all = <T>(pick: (s: Side) => T[] | undefined): T[] => sides.flatMap((s) => pick(s) ?? []);

  // Weakening settings: more of them than before. A deleted script's settings count as before, so
  // moving one to a new script isn't new.
  /** Files and keys already reported: setting a strict switch to false is one change, not also its `true` removed. */
  const reported = new Set<string>();
  const weakBefore = all((s) => s.before?.weak);
  const weakAfter = all((s) => s.after?.weak);
  for (const key of new Set(weakAfter.map((x) => x.key))) {
    if (count(weakAfter, key) <= count(weakBefore, key)) continue;
    for (const s of sides) {
      const mine = (s.after?.weak ?? []).filter((x) => x.key === key);
      if (mine.length <= count(s.before?.weak ?? [], key)) continue;
      const x = mine[0]!;
      out.push({ rule: x.rule, severity: x.severity, file: s.f.path, line: x.line, message: x.message, hint: x.hint, key: `weak:${key}` });
      reported.add(`${s.f.path}|${key}`);
    }
  }

  // Strict settings: fewer than before. A deleted script's don't count, so removing a module isn't loosening.
  const strongBefore = all((s) => (s.f.status === 'deleted' ? undefined : s.before?.strong));
  const strongAfter = all((s) => s.after?.strong);
  for (const key of new Set(strongBefore.map((x) => x.key))) {
    if (count(strongAfter, key) >= count(strongBefore, key)) continue;
    for (const s of sides) {
      if (s.f.status === 'deleted' || !s.before || reported.has(`${s.f.path}|${key}`)) continue;
      const mine = s.before.strong.filter((x) => x.key === key);
      if (mine.length <= count(s.after?.strong ?? [], key)) continue;
      const x = mine[0]!;
      out.push({ rule: x.rule, severity: x.severity, file: s.f.path, side: 'old', line: x.line, message: x.message, hint: x.hint, key: `strong:${key}` });
    }
  }

  // Limits
  const worst = (l: Limit[], dir: Limit['dir']) => (dir === 'min' ? minOf(l.map((x) => x.value)) : maxOf(l.map((x) => x.value)));
  const weaker = (a: number, b: number, dir: Limit['dir']) => (dir === 'min' ? a < b : a > b);
  const keys = new Set([...all((s) => s.before?.limits), ...all((s) => s.after?.limits)].map((x) => x.key));
  for (const key of keys) {
    const flagged = new Set<string>();
    const lost: Limit[] = [];
    const lostFrom: Side[] = [];
    const gainers: Side[] = [];
    for (const s of sides) {
      const b = (s.before?.limits ?? []).filter((x) => x.key === key);
      const a = (s.after?.limits ?? []).filter((x) => x.key === key);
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
    const sample = all((s) => [...(s.before?.limits ?? []), ...(s.after?.limits ?? [])]).find((x) => x.key === key)!;
    const dir = sample.dir;
    if (lost.length) {
      const was = worst(lost, dir);
      const gained = gainers.flatMap((s) => (s.after?.limits ?? []).filter((x) => x.key === key).map((x) => ({ s, x })));
      if (gained.length) {
        // Moved: compare with where it went.
        const now = worst(gained.map((g) => g.x), dir);
        const at = gained.find((g) => g.x.value === now)!;
        if (weaker(now, was, dir) && !flagged.has(at.s.f.path)) out.push(limitDraft(at.s.f.path, at.x, was, now));
      } else if (dir === 'min') {
        // Removed from a script that is still there.
        for (const s of lostFrom) {
          if (s.f.status === 'deleted' || flagged.has(s.f.path)) continue;
          const b = s.before!.limits.find((x) => x.key === key)!;
          out.push({ rule: b.rule, severity: b.severity, file: s.f.path, side: 'old', line: b.line, message: `Removed ${b.what} (was ${fmt(b.value)}) from ${s.f.path}.`, evidence: { before: fmt(b.value), after: '(unset)' }, hint: b.hint, key: `limit:${key}` });
        }
      }
    } else if (dir === 'max' && sample.dflt !== undefined) {
      // A new script that raises a max above its default.
      for (const s of gainers) {
        const a = (s.after?.limits ?? []).filter((x) => x.key === key);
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

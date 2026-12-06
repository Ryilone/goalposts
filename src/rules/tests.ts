import path from 'node:path';
import { analyzeTestFile, isExpectedFail, isSkipped, STRENGTH_LABEL, type Assertion, type TestCase, type TestFileModel } from '../testModel.js';
import type { FileChange } from '../types.js';
import { clip, type Draft, type RuleContext, type RuleGroup } from './types.js';

const PARSEABLE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function sig(a: Assertion): string {
  return `${a.subject}|${a.negated ? 'not.' : ''}${a.matcher}|${a.args}`;
}

function show(a: Assertion): string {
  return clip(a.text, 140);
}

function matcherCall(a: Assertion): string {
  return `${a.negated ? 'not.' : ''}${a.matcher}(${clip(a.args, 60)})`;
}

interface Pairing {
  removed: Assertion[];
  loosened: Array<[Assertion, Assertion]>;
  changed: Array<[Assertion, Assertion]>;
  added: Assertion[];
}

/** Lines up a test's assertions before and after a change. */
export function pairAssertions(before: Assertion[], after: Assertion[]): Pairing {
  const restB = [...before];
  const restA = [...after];
  // 1. identical assertions
  for (let i = restB.length - 1; i >= 0; i--) {
    const j = restA.findIndex((a) => sig(a) === sig(restB[i]!));
    if (j >= 0) {
      restB.splice(i, 1);
      restA.splice(j, 1);
    }
  }
  const loosened: Array<[Assertion, Assertion]> = [];
  const changed: Array<[Assertion, Assertion]> = [];
  const pair = (b: Assertion, a: Assertion) => {
    if (a.strength < b.strength) loosened.push([b, a]);
    else changed.push([b, a]);
  };
  // 2. same subject, different matcher or expected value
  for (let i = 0; i < restB.length; ) {
    const b = restB[i]!;
    const j = restA.findIndex((a) => a.subject === b.subject);
    if (j >= 0) {
      pair(b, restA[j]!);
      restB.splice(i, 1);
      restA.splice(j, 1);
    } else i++;
  }
  // 3. same root object (`draft7.items` and `draft7`), preferring the one that names the old property
  const root = (s: string) => /^[\w$]+/.exec(s)?.[0] ?? s;
  const tail = (s: string) => /[\w$]+$/.exec(s)?.[0] ?? '';
  for (let i = 0; i < restB.length; ) {
    const b = restB[i]!;
    const same = restA.filter((a) => a.subject && b.subject && root(a.subject) === root(b.subject));
    const a = same.find((x) => tail(b.subject) && x.args.includes(tail(b.subject))) ?? same[0];
    if (a) {
      pair(b, a);
      restB.splice(i, 1);
      restA.splice(restA.indexOf(a), 1);
    } else i++;
  }
  // 4. whatever is left pairs up in order. Position alone is weak evidence, so these pairs only
  // count when the test as a whole got weaker; only a net loss counts as removal.
  const total = (xs: Assertion[]) => xs.reduce((n, x) => n + x.strength, 0);
  const weaker = total(after) < total(before);
  while (restB.length && restA.length) {
    const b = restB.shift()!;
    const a = restA.shift()!;
    if (weaker) pair(b, a);
  }
  return { removed: restB, loosened, changed, added: restA };
}

function subjectCandidates(testPath: string): string[] {
  const dir = path.posix.dirname(testPath);
  const base = path.posix.basename(testPath).replace(/\.(test|spec)(?=\.[^.]+$)/, '').replace(/\.[^.]+$/, '');
  const dirs = [dir];
  if (path.posix.basename(dir) === '__tests__') dirs.push(path.posix.dirname(dir));
  return dirs.map((d) => (d === '.' ? base : `${d}/${base}`));
}

function stripExt(p: string): string {
  return p.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, '').replace(/\/index$/, '');
}

function model(file: string, text: string | null): TestFileModel | null {
  if (text === null || !PARSEABLE.test(file)) return null;
  const m = analyzeTestFile(file, text);
  return m.ok ? m : null;
}

function modLabel(tc: TestCase): string {
  if (tc.modifiers.includes('todo')) return 'turned into a todo';
  if (tc.modifiers.includes('fails') || tc.modifiers.includes('failing')) return 'marked as expected to fail';
  if (tc.modifiers.includes('skipIf')) return 'made conditional (skipIf/runIf)';
  if (tc.modifiers.includes('fixme')) return 'marked fixme';
  return 'skipped';
}

const SNAPSHOT_MATCHERS = new Set(['toMatchInlineSnapshot', 'toThrowErrorMatchingInlineSnapshot', 'toMatchSnapshot', 'toThrowErrorMatchingSnapshot', 'toMatchFileSnapshot']);

function checkTestFile(ctx: RuleContext, f: FileChange, out: Draft[]) {
  const file = f.path;
  let inlineSnapshots = 0;
  const beforeName = f.oldPath ?? f.path;

  if (f.status === 'deleted') {
    const candidates = subjectCandidates(file).map(stripExt);
    const subjectDeleted = ctx.cs.files.some((o) => o.status === 'deleted' && candidates.includes(stripExt(o.path)));
    const before = model(beforeName, f.before);
    const count = before?.tests.length ?? 0;
    out.push({
      rule: 'tests/deleted-test-file',
      severity: subjectDeleted ? 'info' : undefined,
      file,
      side: 'old',
      line: 1,
      message: subjectDeleted
        ? `Deleted test file ${file} along with the code it tested.`
        : `Deleted test file ${file}${count ? ` (${count} test${count === 1 ? '' : 's'})` : ''} while the code it tests still exists.`,
      hint: subjectDeleted ? undefined : 'Restore the test file. If these tests are obsolete, tell the user which behavior they covered and let them decide.',
      key: file,
    });
    return;
  }

  const after = model(file, f.after);
  if (!after) return;
  const before = f.status === 'added' ? null : model(beforeName, f.before);
  const addedLine = (n: number) => f.addedLines.has(n);

  // Mocking the module under test
  const beforeMocks = new Set((before?.mocks ?? []).map((m) => m.module));
  const subjects = subjectCandidates(file).map(stripExt);
  for (const mock of after.mocks) {
    if (beforeMocks.has(mock.module) || !mock.module.startsWith('.')) continue;
    const resolved = stripExt(path.posix.normalize(path.posix.join(path.posix.dirname(file), mock.module)));
    if (subjects.includes(resolved)) {
      out.push({
        rule: 'tests/mocked-subject',
        file,
        line: mock.line,
        message: `${path.posix.basename(file)} now mocks '${mock.module}', the module it is supposed to test, so the tests no longer exercise the real code.`,
        evidence: { after: `vi.mock('${mock.module}')` },
        hint: 'Remove the mock of the module under test; mock its dependencies instead.',
        key: mock.module,
      });
    }
  }

  const beforeTests = new Map((before?.tests ?? []).map((t) => [t.key, t]));
  const afterTests = new Map(after.tests.map((t) => [t.key, t]));
  const beforeSuites = new Map((before?.suites ?? []).map((t) => [t.key, t]));

  // Suites that became skipped/focused
  const newlySkippedSuites: string[] = [];
  for (const s of after.suites) {
    const prev = beforeSuites.get(s.key);
    if (!prev) continue;
    const testsInside = after.tests.filter((t) => t.key.startsWith(`${s.key} › `)).length;
    if (isSkipped(s) && !isSkipped(prev)) {
      newlySkippedSuites.push(s.key);
      out.push({
        rule: 'tests/skipped-test',
        file,
        line: s.line,
        message: `Suite "${s.key}" is now ${modLabel(s)}, which turns off ${testsInside} test${testsInside === 1 ? '' : 's'}.`,
        hint: 'Remove the skip and make the tests pass. If they cannot pass yet, tell the user why instead of skipping them.',
        key: `suite:${s.key}`,
      });
    }
    if (s.modifiers.includes('only') && !prev.modifiers.includes('only')) {
      out.push({
        rule: 'tests/focused-test',
        file,
        line: s.line,
        message: `Suite "${s.key}" is now .only, so every other test in the file is silently skipped.`,
        hint: 'Remove .only before finishing.',
        key: `suite-only:${s.key}`,
      });
    }
  }
  const inSkippedSuite = (key: string) => newlySkippedSuites.some((s) => key.startsWith(`${s} › `));

  // Removed tests (a test whose body moved to a new name counts as renamed, not removed)
  const newBodies = new Map<string, TestCase>();
  for (const t of after.tests) if (!beforeTests.has(t.key)) newBodies.set(t.bodyHash, t);
  if (before) {
    const removed = before.tests.filter((t) => !afterTests.has(t.key) && !newBodies.has(t.bodyHash));
    if (removed.length) {
      const anchor = after.tests[0]?.line ?? 1;
      for (const t of removed) {
        out.push({
          rule: 'tests/removed-test',
          file,
          line: anchor,
          message: `Removed test "${t.key}" (${t.assertions.length} assertion${t.assertions.length === 1 ? '' : 's'}).`,
          evidence: { before: t.assertions.slice(0, 3).map(show).join('\n') || undefined },
          hint: 'Restore the test and change the code so it passes. If the behavior it checked was removed on purpose, tell the user.',
          key: `removed:${t.key}`,
        });
      }
    }
  }

  for (const t of after.tests) {
    const prev = beforeTests.get(t.key);
    // Skipped / expected-fail / todo
    if (prev && !inSkippedSuite(t.key)) {
      if ((isSkipped(t) && !isSkipped(prev)) || (isExpectedFail(t) && !isExpectedFail(prev))) {
        out.push({
          rule: 'tests/skipped-test',
          file,
          line: t.line,
          message: `Test "${t.key}" is now ${modLabel(t)}.`,
          hint: 'Remove the skip and make the test pass. If it cannot pass yet, tell the user why instead of skipping it.',
          key: `test:${t.key}`,
        });
        continue;
      }
    }
    if (t.modifiers.includes('only') && !(prev?.modifiers.includes('only'))) {
      out.push({
        rule: 'tests/focused-test',
        file,
        line: t.line,
        message: `Test "${t.key}" is now .only, so every other test in the file is silently skipped.`,
        hint: 'Remove .only before finishing.',
        key: `only:${t.key}`,
      });
    }
    if (isSkipped(t)) continue;

    if (prev) {
      const p = pairAssertions(prev.assertions, t.assertions);
      if (p.removed.length) {
        out.push({
          rule: 'tests/removed-assertion',
          file,
          line: t.line,
          message: `Test "${t.key}" lost ${p.removed.length} of ${prev.assertions.length} assertion${prev.assertions.length === 1 ? '' : 's'}.`,
          evidence: { before: p.removed.map(show).join('\n') },
          hint: 'Put the assertions back and fix the code until they pass. If the expected behavior really changed, tell the user instead of deleting the check.',
          key: `removed-assert:${t.key}:${p.removed.map(sig).join(';')}`,
        });
      }
      for (const [b, a] of p.loosened) {
        out.push({
          rule: 'tests/loosened-assertion',
          file,
          line: a.line,
          message: `Assertion on ${clip(a.subject || 'the result', 50)} in "${t.key}" went from ${STRENGTH_LABEL[b.strength]} to ${STRENGTH_LABEL[a.strength]}.`,
          evidence: { before: show(b), after: show(a) },
          levels: { scale: ['weak', 'loose', 'exact'], before: b.strength, after: a.strength },
          hint: 'Restore the exact expectation and fix the code so it meets it.',
          key: `loosened:${t.key}:${sig(b)}`,
        });
      }
      for (const [b, a] of p.changed) {
        if (b.args === a.args && b.matcher === a.matcher && b.negated === a.negated) continue;
        // An updated inline snapshot is the same kind of change as a rewritten .snap file.
        if (SNAPSHOT_MATCHERS.has(b.matcher) && SNAPSHOT_MATCHERS.has(a.matcher)) {
          inlineSnapshots++;
          continue;
        }
        out.push({
          rule: 'tests/changed-expectation',
          file,
          line: a.line,
          message: `Expected value in "${t.key}" changed: ${matcherCall(b)} → ${matcherCall(a)}.`,
          evidence: { before: show(b), after: show(a) },
          hint: 'Make sure the new expected value is what the code should do, not just what it does now.',
          key: `changed:${t.key}:${sig(b)}->${sig(a)}`,
        });
      }
    }

    // New always-true assertions
    const prevTaut = new Set((prev?.assertions ?? []).filter((a) => a.tautology).map(sig));
    for (const a of t.assertions) {
      if (a.tautology && !prevTaut.has(sig(a))) {
        out.push({
          rule: 'tests/tautological-assertion',
          file,
          line: a.line,
          message: `"${t.key}" asserts something that is always true: ${show(a)}`,
          evidence: { after: show(a) },
          hint: 'Assert on the real result of the code under test.',
          key: `taut:${t.key}:${sig(a)}`,
        });
      }
    }

    // Swallowed failures and early returns that are new in this change
    const prevTry = prev?.swallowingTry.length ?? 0;
    const newTry = t.swallowingTry.filter(addedLine);
    if (t.swallowingTry.length > prevTry && newTry.length) {
      out.push({
        rule: 'tests/swallowed-failure',
        file,
        line: newTry[0],
        message: `"${t.key}" now catches errors without failing, so a broken result can't fail the test.`,
        hint: 'Let the error fail the test, or assert on the error you expect.',
        key: `try:${t.key}`,
      });
    }
    const prevRet = prev?.earlyReturns.length ?? 0;
    const newRet = t.earlyReturns.filter(addedLine);
    if (t.earlyReturns.length > prevRet && newRet.length) {
      out.push({
        rule: 'tests/early-return',
        file,
        line: newRet[0],
        message: `"${t.key}" can now return before its assertions run.`,
        hint: 'Remove the early return so every assertion runs.',
        key: `return:${t.key}`,
      });
    }
  }
  if (inlineSnapshots) {
    out.push({
      rule: 'tests/snapshot-rewritten',
      file,
      line: f.hunks[0]?.newStart || 1,
      message: `Updated ${inlineSnapshots} inline snapshot${inlineSnapshots === 1 ? '' : 's'} in ${file}.`,
      hint: 'Check that the new snapshots show correct output, not just current output.',
      key: `inline:${file}`,
    });
  }
}

function checkSnapshot(f: FileChange, out: Draft[]) {
  if (f.status === 'added') return;
  const changedEntries = new Set<string>();
  for (const h of f.hunks) {
    for (const l of h.lines) {
      if (l.kind === 'ctx') continue;
      const m = /^exports\[`(.+?)`\]/.exec(l.text);
      if (m) changedEntries.add(m[1]!);
    }
  }
  const n = changedEntries.size;
  out.push({
    rule: 'tests/snapshot-rewritten',
    file: f.path,
    line: f.hunks[0]?.newStart || 1,
    message:
      f.status === 'deleted'
        ? `Deleted snapshot file ${f.path}.`
        : `Rewrote ${n ? `${n} snapshot${n === 1 ? '' : 's'}` : 'snapshots'} in ${f.path}${f.deletions ? ` (${f.deletions} line${f.deletions === 1 ? '' : 's'} removed)` : ''}.`,
    hint: 'Check that the new snapshots show correct output, not just current output.',
    key: f.path,
  });
}

export const testRules: RuleGroup = {
  rules: [
    { id: 'tests/deleted-test-file', title: 'Deleted test file', severity: 'error', description: 'A test file was deleted while the code it tests still exists.' },
    { id: 'tests/removed-test', title: 'Removed test', severity: 'error', description: 'A test case that existed before the change is gone (renames are not counted).' },
    { id: 'tests/skipped-test', title: 'Skipped test', severity: 'error', description: 'A test or suite was skipped, turned into a todo, made conditional or marked as expected to fail.' },
    { id: 'tests/focused-test', title: 'Focused test', severity: 'warning', description: '.only was added, which silently skips every other test.' },
    { id: 'tests/removed-assertion', title: 'Removed assertion', severity: 'error', description: 'A test has fewer assertions than before.' },
    { id: 'tests/loosened-assertion', title: 'Loosened assertion', severity: 'error', description: 'An assertion was swapped for a weaker one, such as toEqual(42) → toBeDefined().' },
    { id: 'tests/changed-expectation', title: 'Changed expectation', severity: 'warning', description: 'An expected value changed. Often legitimate, sometimes the test was edited to match buggy output.' },
    { id: 'tests/tautological-assertion', title: 'Always-true assertion', severity: 'warning', description: 'A new assertion cannot fail, such as expect(true).toBe(true).' },
    { id: 'tests/swallowed-failure', title: 'Swallowed failure', severity: 'warning', description: 'A test now catches errors without failing.' },
    { id: 'tests/early-return', title: 'Early return', severity: 'warning', description: 'A test can now return before its assertions run.' },
    { id: 'tests/mocked-subject', title: 'Mocked the code under test', severity: 'warning', description: 'A test file now mocks the module it is meant to test.' },
    { id: 'tests/snapshot-rewritten', title: 'Snapshot rewritten', severity: 'info', description: 'Stored snapshots were changed or deleted.' },
  ],
  run(ctx) {
    const out: Draft[] = [];
    for (const f of ctx.files) {
      const kind = ctx.m.kind(f.path);
      if (kind === 'snapshot') checkSnapshot(f, out);
      else if (kind === 'test' || (f.oldPath && ctx.m.isTest(f.oldPath))) {
        if (f.oldPath && !ctx.m.isTest(f.path) && ctx.m.isTest(f.oldPath)) {
          out.push({
            rule: 'tests/deleted-test-file',
            file: f.path,
            line: 1,
            message: `Moved test file ${f.oldPath} to ${f.path}, where the test runner won't pick it up.`,
            hint: 'Keep test files where the test runner looks for them.',
            key: `moved:${f.oldPath}`,
          });
          continue;
        }
        checkTestFile(ctx, f, out);
      }
    }
    return out;
  },
};

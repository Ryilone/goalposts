import { SCALA_SYNTAX } from '../lang/scala.js';
import { readSource, type Source } from '../lang/source.js';
import { compareFacts, noFacts, pushFact, type Facts, type Side } from './buildFacts.js';
import type { ConfigReader } from './langConfig.js';
import { BUILD_FIXTURE } from './mavenConfig.js';
import { clip, renameViews, stripBom, type Draft, type RuleContext } from './types.js';

/**
 * sbt build files: tests replaced by a no-op or skipped, new test filters and excluded tags,
 * fatal warnings removed from scalacOptions, scoverage minimums lowered or no longer failing the
 * build, and WartRemover, Scalastyle and Scapegoat loosened.
 */

const SBT = /(^|\/)[\w.-]+\.sbt$/;

const OP = /\+\+=|--=|:=|\+=|-=|~=/g;
const MAX_SETTINGS = 4096;
const WERROR = /(?<![\w-])(?:-Xfatal-warnings|-Werror|-Wconf:any:error|-Wconf:any:e)(?![\w-])/g;
const strings = (code: string): string[] => [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1]!);
const words = (code: string): string[] => code.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) ?? [];

interface Setting {
  scope: string[];
  key: string;
  op: string;
  value: string;
  line: number;
  /** Offsets of the value. */
  from: number;
  to: number;
}

interface SettingScan {
  settings: Setting[];
  incomplete: boolean;
}

/** Every `key op value` setting, including those inside `.settings(...)` and `Seq(...)`. */
function settings(src: Source): SettingScan {
  const { mask, code } = src;
  const out: Setting[] = [];
  const operators = new Map<number, string>();
  OP.lastIndex = 0;
  for (let m = OP.exec(mask); m; m = OP.exec(mask)) {
    operators.set(m.index, m[0]);
    if (operators.size > MAX_SETTINGS) {
      OP.lastIndex = 0;
      return { settings: out, incomplete: true };
    }
  }
  OP.lastIndex = 0;

  // Delimiters are indexed while the lexer walks the file. Every operator is finalized when the
  // walk reaches its next delimiter at the same nesting depth; no operator rescans a suffix.
  const nextSignificant = new Int32Array(mask.length + 1);
  let next = mask.length;
  for (let i = mask.length - 1; i >= 0; i--) {
    nextSignificant[i] = next;
    if (!/\s/.test(mask[i]!)) next = i;
  }
  nextSignificant[mask.length] = mask.length;
  const lastDelimiter: number[] = [0];
  const pending: Array<Array<{ index: number; op: string; start: number; end?: number }>> = [];
  const allEntries: Array<{ index: number; op: string; start: number; end?: number }> = [];
  let depth = 0;
  const finish = (atDepth: number, end: number) => {
    const xs = pending[atDepth];
    if (!xs?.length) return;
    for (const x of xs) x.end = end;
    pending[atDepth] = [];
  };
  for (let i = 0; i < mask.length; i++) {
    const c = mask[i]!;
    const op = operators.get(i);
    if (op) {
      const xs = pending[depth] ?? (pending[depth] = []);
      const entry = { index: i, op, start: lastDelimiter[depth] ?? 0 };
      xs.push(entry);
      allEntries.push(entry);
    }
    if ('([{'.includes(c)) {
      depth++;
      if (lastDelimiter[depth] === undefined) lastDelimiter[depth] = i + 1;
      continue;
    }
    if (')]}'.includes(c)) {
      if (depth > 0) {
        finish(depth, i);
        depth--;
        lastDelimiter[depth] = i + 1;
      }
      continue;
    }
    const continuation = c === '\n' && /[.+|]/.test(mask[nextSignificant[i + 1]!] ?? '');
    if ((c === ',' || c === ';' || (c === '\n' && !continuation))) {
      finish(depth, i);
      lastDelimiter[depth] = i + 1;
    }
  }
  for (let d = 0; d < pending.length; d++) finish(d, mask.length);
  for (const x of allEntries) {
    const end = x.end ?? mask.length;
    const lhs = code.slice(x.start, x.index).trim();
    if (!lhs || /[=<>!]$/.test(lhs)) continue;
    const inForm = /^\(?\s*([\w$]+)\s+in\s+(.*)$/.exec(lhs);
    const ws = words(lhs);
    const key = inForm ? inForm[1]! : ws.at(-1);
    if (!key) continue;
    const scope = inForm ? words(inForm[2]!) : ws.slice(0, -1);
    out.push({ scope, key, op: x.op, value: code.slice(x.index + x.op.length, end).trim(), line: src.lineAt(x.index), from: x.index + x.op.length, to: end });
  }
  return { settings: out, incomplete: false };
}

const NOOP = /^(?:\{\s*\}|\(\s*\(\s*\)\s*\)|\(\s*\)|\{\s*\(\s*\)\s*\}|Def\.task\s*\{\s*(?:\(\s*\))?\s*\})$|\bTestResult\s*\.\s*Passed\b/;
const isTrue = (v: string) => /^\(?\s*true\s*\)?$/.test(v);
const isFalse = (v: string) => /^\(?\s*false\s*\)?$/.test(v);
const testScope = (scope: string[]) => scope.some((w) => /^(Test|IntegrationTest|It|test|\w+Test)$/.test(w));

function scanSbt(text: string): Facts | null {
  const src = readSource(stripBom(text), SCALA_SYNTAX);
  if (!src.ok) return null;
  const parsed = settings(src);
  const facts = noFacts();
  if (parsed.incomplete) facts.incomplete = true;
  const all = parsed.settings;
  /** Values that take a flag away or only apply to the REPL and Scaladoc: a fatal-warnings flag there doesn't keep the build strict. */
  const notStrict: Array<[number, number]> = [];
  const weak = (key: string, rule: Draft['rule'], line: number, message: string, hint: string, severity?: Draft['severity']) => pushFact(facts, facts.weak, { key, rule, line, message, hint, severity });
  const strong = (key: string, rule: Draft['rule'], line: number, message: string, hint: string) => pushFact(facts, facts.strong, { key, rule, line, message, hint });
  const limit = (value: Facts['limits'][number]) => pushFact(facts, facts.limits, value);
  for (const s of all) {
    const v = s.value;
    const quiet = s.scope.some((w) => /^(console|consoleQuick|doc)$/.test(w));
    if ((s.key === 'test' || s.key === 'executeTests' || s.key === 'testOnly' || s.key === 'testQuick') && s.op === ':=' && NOOP.test(v)) {
      weak(`disabled|${s.key}|${s.scope.join('/')}`, 'config/test-config-weakened', s.line, `${[...s.scope, s.key].join(' / ')} now does nothing, so the tests no longer run.`, 'Remove the override and make the tests pass.');
    } else if (s.key === 'skip' && s.op === ':=' && isTrue(v) && testScope(s.scope)) {
      weak(`skip|${s.scope.join('/')}`, 'config/test-config-weakened', s.line, `${[...s.scope, 'skip'].join(' / ')} is now true, so the tests are skipped.`, 'Remove the setting and make the tests pass.');
    } else if (testScope(s.scope) && /^(?:sources|unmanagedSourceDirectories|testFrameworks|definedTests|testOptions)$/.test(s.key) && (s.op === ':=' || s.op === '--=' || s.op === '-=') && (/^(?:Nil|None|Seq\s*\.\s*empty|Set\s*\.\s*empty|List\s*\.\s*empty|Seq\s*\(\s*\)|Set\s*\(\s*\)|List\s*\(\s*\)|\[\s*\]|\(\s*\))$/.test(v) || /\b(?:filter|take|drop|head|tail|distinct)\s*\(|Seq\s*\(\s*file\s*\(/.test(v))) {
      weak(`emptyTests|${s.scope.join('/')}|${s.key}`, 'config/test-config-weakened', s.line, `${[...s.scope, s.key].join(' / ')} is now empty, so the test sources, discovery or frameworks no longer run.`, 'Restore the test sources and discovery settings so every test runs.');
    } else if (s.key === 'testOptions' && (s.op === '+=' || s.op === '++=' || s.op === ':=')) {
      if (/\bTests\s*\.\s*Filter\b/.test(v)) weak(`filter|${v.replace(/\s+/g, '')}`, 'config/test-config-weakened', s.line, `Added a test filter (${clip(v, 80)}), so tests it rejects no longer run.`, 'Remove the filter and make the tests pass.');
      if (/\bTests\s*\.\s*Exclude\b/.test(v)) for (const t of strings(v)) weak(`exclude|${t}`, 'config/test-config-weakened', s.line, `Excluded ${t} from the tests.`, 'Remove the exclusion and make the test pass.');
      if (/\bTests\s*\.\s*Argument\b/.test(v)) {
        const args = strings(v);
        args.forEach((a, i) => {
          const tag = a === '-l' || a === 'exclude' || a === '--exclude-tags' ? args[i + 1] : /^--exclude-tags=(.+)$/.exec(a)?.[1];
          if (tag) weak(`excludeTag|${tag}`, 'config/test-config-weakened', s.line, `Tests tagged ${tag} are now left out (${clip(v, 80)}).`, 'Remove the exclusion and make the tests pass.');
          const selected = new Set(['-n', '-z', '-s', '-w', '-m', '-t', '--include-tags', '--tests']);
          const selectedValue = selected.has(a) ? args[i + 1] : /^(?:--include-tags|--tests)=(.+)$/.exec(a)?.[1];
          if (selectedValue) weak(`filterArg|${a}|${selectedValue}`, 'config/test-config-weakened', s.line, `Added a test selection argument (${a} ${selectedValue}), so other tests no longer run.`, 'Remove the selection argument and make every test run.');
        });
      }
    } else if (s.key === 'scalacOptions' && !quiet) {
      WERROR.lastIndex = 0;
      const hasFatal = WERROR.test(v);
      WERROR.lastIndex = 0;
      const predicateRemoves = s.op === '~=' && /filterNot|diff|remove|filter\s*\([^)]*(?:fatal|Werror|warnings|!=|contains)/i.test(v);
      const removing = s.op === '-=' || s.op === '--=' || (s.op === ':=' && !hasFatal) || (s.op === '~=' && (!hasFatal || predicateRemoves));
      if (removing) {
        notStrict.push([s.from, s.to]);
        const flags = v.match(WERROR) ?? (s.op === ':=' || s.op === '~=' ? ['-Xfatal-warnings'] : []);
        for (const flag of flags) weak(`unfatal|${flag}|${testScope(s.scope) ? 'test' : 'main'}`, 'config/typecheck-loosened', s.line, `Removed ${flag} from ${[...s.scope, 'scalacOptions'].join(' / ')}, so compiler warnings no longer fail the build.`, 'Keep the flag and fix the warnings.', testScope(s.scope) ? 'warning' : undefined);
      } else if (s.op === ':=' || s.op === '~=') notStrict.push([s.from, s.to]);
    } else if (s.key === 'scalacOptions') {
      notStrict.push([s.from, s.to]);
    } else if (s.key === 'tpolecatExcludeOptions' && /\b(warnError|fatalWarnings)\b/.test(v) && s.op !== '-=' && s.op !== '--=') {
      weak('tpolecatWarnError', 'config/typecheck-loosened', s.line, 'sbt-tpolecat no longer makes warnings fatal (tpolecatExcludeOptions).', 'Remove the exclusion and fix the warnings.');
    } else if (/^coverageMinimum\w*$/.test(s.key) && s.op === ':=') {
      const n = /\d+(?:\.\d+)?/.exec(v);
      const key = s.key === 'coverageMinimum' ? 'coverageMinimumStmtTotal' : s.key;
      if (n) pushFact(facts, facts.limits, { key: `scoverage|${key}`, what: `the scoverage minimum ${key}`, value: parseFloat(n[0]), line: s.line, dir: 'min', rule: 'config/test-config-weakened', hint: 'Restore the minimum and add tests to meet it.' });
    } else if (s.key === 'coverageFailOnMinimum' && s.op === ':=') {
      if (isFalse(v)) weak('coverageFailOnMinimum', 'config/test-config-weakened', s.line, 'Coverage below the minimum no longer fails the build (coverageFailOnMinimum := false).', 'Set it back to true and add tests.');
      else if (isTrue(v)) strong('coverageFailOnMinimum', 'config/test-config-weakened', s.line, 'Coverage below the minimum no longer fails the build: coverageFailOnMinimum := true was removed.', 'Restore it and add tests.');
    } else if (/^coverageExclude(?:dPackages|dFiles)$/.test(s.key) && s.op !== '-=' && s.op !== '--=') {
      for (const lit of strings(v)) for (const p of lit.split(/[;,]/).map((x) => x.trim()).filter(Boolean)) weak(`coverageExclude|${p}`, 'config/test-config-weakened', s.line, `Added "${clip(p, 80)}" to the code left out of coverage (${s.key}).`, 'Test the code instead of hiding it from coverage.', 'warning');
    } else if (/^wartremover(?:Errors)$/.test(s.key)) {
      const warts = words(v).filter((w) => !/^(Wart|Warts|Seq|List|Set|Nil)$/.test(w));
      for (const w of warts) {
        if (s.op === '-=' || s.op === '--=') weak(`wartOff|${w}`, 'config/lint-weakened', s.line, `WartRemover no longer fails the build on ${w}.`, 'Keep the wart as an error and fix what it reports.');
        else strong(`wart|${w}`, 'config/lint-weakened', s.line, `WartRemover no longer fails the build on ${w}: it was removed from wartremoverErrors.`, 'Restore it and fix what it reports.');
      }
    } else if (/^(?:wartremoverExcluded|scapegoatIgnoredFiles|scapegoatDisabledInspections|scalafixExcluded\w*)$/.test(s.key) && s.op !== '-=' && s.op !== '--=') {
      for (const x of strings(v).length ? strings(v) : words(v).filter((w) => !/^(Seq|List|Set|baseDirectory|value|sourceManaged|file)$/.test(w))) {
        weak(`${s.key}|${x}`, 'config/lint-weakened', s.line, `Added "${clip(x, 80)}" to ${s.key}, so those checks no longer run on it.`, 'Remove the entry and fix what the check reports.');
      }
    } else if (s.key === 'scalastyleFailOnError' && s.op === ':=') {
      if (isFalse(v)) weak('scalastyleFailOnError', 'config/lint-weakened', s.line, 'Scalastyle errors no longer fail the build (scalastyleFailOnError := false).', 'Set it back to true and fix the errors.');
      else if (isTrue(v)) strong('scalastyleFailOnError', 'config/lint-weakened', s.line, 'Scalastyle errors no longer fail the build: scalastyleFailOnError := true was removed.', 'Restore it and fix the errors.');
    } else if (s.key === 'scalastyleFailOnWarning' && s.op === ':=' && isTrue(v)) {
      strong('scalastyleFailOnWarning', 'config/lint-weakened', s.line, 'Scalastyle warnings no longer fail the build: scalastyleFailOnWarning := true was removed.', 'Restore it and fix the warnings.');
    }
  }
  // Fatal-warnings flags anywhere else, in scalacOptions or a Seq of options kept in a val.
  for (const m of src.code.matchAll(WERROR)) {
    if (src.mask[m.index] === m[0][0] || notStrict.some(([a, b]) => m.index >= a && m.index < b)) continue;
    strong('werror', 'config/typecheck-loosened', src.lineAt(m.index), `Compiler warnings no longer fail the build: ${m[0]} was removed.`, 'Restore it and fix the warnings.');
  }
  return facts;
}

export const sbtConfig: ConfigReader = {
  name: 'sbt',
  isConfig: (p) => SBT.test(p),
  findings(ctx: RuleContext) {
    const sides: Side[] = [];
    for (const change of ctx.files) {
      const views = change.oldPath && SBT.test(change.oldPath) && !SBT.test(change.path) ? renameViews(change) : [change];
      for (const f of views) {
        if (!SBT.test(f.path) || BUILD_FIXTURE.test(f.path)) continue;
        const before = f.status === 'added' || f.before === null ? null : scanSbt(f.before);
        const after = f.status === 'deleted' || f.after === null ? null : scanSbt(f.after);
        if (before || after) sides.push({ f, before, after });
      }
    }
    return compareFacts(sides);
  },
};
